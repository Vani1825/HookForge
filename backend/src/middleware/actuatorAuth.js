/**
 * Actuator Access Control Middleware.
 *
 * Protects operational endpoints (/actuator, /actuator/prometheus) while allowing
 * lightweight liveness probes on /actuator/health.
 *
 * Security model:
 * - If ACTUATOR_TOKEN (or PROMETHEUS_SCRAPE_TOKEN) is configured, requires a matching
 *   Bearer token (or X-Actuator-Token) compared in constant time.
 * - In production without ACTUATOR_TOKEN (unless ACTUATOR_ALLOW_PUBLIC=true),
 *   only direct private/loopback Docker-network scrapes without proxy forwarding headers
 *   are permitted; external or proxied requests receive HTTP 403.
 */

import crypto from 'crypto';
import net from 'net';
import config from '../config/index.js';
import logger from '../utils/logger.js';
import { defaultRateLimitStore } from '../services/rateLimit/rateLimitStore.js';

function normalizeIp(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return '';
  let ip = rawIp.trim();
  if (ip.startsWith('::ffff:')) {
    ip = ip.substring(7);
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  return ip;
}

/**
 * Check whether an IP address is loopback or RFC1918/ULA private network.
 * Explicitly excludes link-local / cloud metadata ranges (169.254.0.0/16, fe80::/10).
 */
export function isPrivateOrLoopbackIp(rawIp) {
  const ip = normalizeIp(rawIp);
  const ipVersion = net.isIP(ip);
  if (ipVersion === 0) return false;

  if (ipVersion === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a, b] = parts;
    // 127.0.0.0/8 (loopback)
    if (a === 127) return true;
    // 10.0.0.0/8 (RFC 1918)
    if (a === 10) return true;
    // 172.16.0.0/12 (RFC 1918 / Docker bridge networks)
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.168.0.0/16 (RFC 1918)
    if (a === 192 && b === 168) return true;
    return false;
  }

  const lower = ip.toLowerCase();
  if (lower === '::1') return true;
  // IPv6 Unique Local Address (fc00::/7 -> fc.. or fd..)
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  return false;
}

function timingSafeTokenEqual(provided, expected) {
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function extractActuatorToken(req) {
  const rawAuth = Array.isArray(req.headers?.authorization)
    ? req.headers.authorization[0]
    : req.headers?.authorization;
  if (typeof rawAuth === 'string' && rawAuth.toLowerCase().startsWith('bearer ')) {
    return rawAuth.slice(7).trim();
  }
  const rawHeaderToken = Array.isArray(req.headers?.['x-actuator-token'])
    ? req.headers['x-actuator-token'][0]
    : req.headers?.['x-actuator-token'];
  if (typeof rawHeaderToken === 'string' && rawHeaderToken.trim()) {
    return rawHeaderToken.trim();
  }
  return null;
}

/**
 * Middleware enforcing actuator access control and scrape rate limiting.
 */
export function actuatorAuth({
  getConfig = () => config,
  store = defaultRateLimitStore,
  scrapeLimit = 120,
  scrapeWindowMs = 60000,
} = {}) {
  return async (req, res, next) => {
    const cleanPath = (req.path || '').split('?')[0];
    // Keep minimal liveness probe open for container and load-balancer health checks
    if (cleanPath === '/health') {
      return next();
    }

    const cfg = getConfig();
    const configuredToken = cfg?.actuator?.token;
    const isProduction = cfg?.nodeEnv === 'production';
    const allowPublic = Boolean(cfg?.actuator?.allowPublic);

    if (configuredToken) {
      const providedToken = extractActuatorToken(req);
      if (!providedToken || !timingSafeTokenEqual(providedToken, configuredToken)) {
        logger.warn('Unauthorized actuator access attempt', {
          path: req.path,
          ip: req.ip,
        });
        if (typeof res.setHeader === 'function') {
          res.setHeader('WWW-Authenticate', 'Bearer realm="HookForge Actuator"');
        }
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Valid actuator credentials required',
        });
      }
    } else if (isProduction && !allowPublic) {
      const clientIp = req.ip || req.socket?.remoteAddress || '';
      const socketIp = req.socket?.remoteAddress || clientIp;
      const hasForwardingHeader = Boolean(
        req.headers?.['x-forwarded-for'] || req.headers?.forwarded
      );

      if (
        hasForwardingHeader ||
        !isPrivateOrLoopbackIp(clientIp) ||
        !isPrivateOrLoopbackIp(socketIp)
      ) {
        logger.warn('Blocked external actuator access in production', {
          path: req.path,
          ip: normalizeIp(clientIp),
          hasForwardingHeader,
        });
        return res.status(403).json({
          error: 'Forbidden',
          message: 'Actuator endpoints are restricted to internal network access',
        });
      }
    }

    // Apply generous scrape rate limit to prevent database amplification via /actuator/prometheus
    if (typeof store?.consume === 'function') {
      const rateKey = normalizeIp(req.ip || req.socket?.remoteAddress || 'unknown') || 'unknown';
      const rl = await store.consume('actuator', rateKey, scrapeLimit, scrapeWindowMs);
      if (rl && rl.allowed === false) {
        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', String(rl.retryAfterSeconds));
        }
        return res.status(429).json({
          error: {
            type: 'rate_limit_exceeded',
            message: 'Too many actuator scrape requests. Please slow down.',
          },
        });
      }
    }

    return next();
  };
}

export default {
  actuatorAuth,
  isPrivateOrLoopbackIp,
};
