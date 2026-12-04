/**
 * Inbound API Rate Limiting Middleware.
 * Provides IP-based pre-auth protection, per-tenant rate limiting, and health check rate limiting.
 */

import crypto from 'crypto';
import net from 'net';
import config from '../config/index.js';
import logger from '../utils/logger.js';
import { defaultRateLimitStore } from '../services/rateLimit/rateLimitStore.js';
import { TENANT_ID_ATTRIBUTE } from './auth.js';
import { recordRateLimitRejection } from '../metrics/deliveryMetrics.js';

/**
 * Hash an account identifier (e.g. email) before using it as a rate-limit key
 * so raw emails are never persisted in rate-limit caches or logs.
 * @param {string} identifier
 * @returns {string}
 */
export function hashRateLimitKey(identifier) {
  return crypto
    .createHash('sha256')
    .update(String(identifier).trim().toLowerCase())
    .digest('hex');
}

/**
 * Safely extract client IP address from Express request.
 *
 * Security considerations:
 * - Express `req.ip` is used, which evaluates X-Forwarded-For according to the 'trust proxy' setting.
 * - When `trust proxy` is false (default), Express ignores X-Forwarded-For and reads from socket.remoteAddress.
 * - IPv4-mapped IPv6 addresses (::ffff:192.168.1.1) are normalized to standard IPv4.
 * - Validates IP address format using net.isIP().
 * - Returns 'unknown' if IP is missing, empty, or malformed, preventing crashes.
 *
 * @param {import('express').Request} req
 * @returns {string} Normalized client IP or 'unknown'
 */
export function getClientIp(req) {
  if (!req) return 'unknown';

  let rawIp = req.ip || req.socket?.remoteAddress;
  if (!rawIp || typeof rawIp !== 'string') {
    return 'unknown';
  }

  let ip = rawIp.trim();

  // Normalize IPv4-mapped IPv6 address (::ffff:x.x.x.x -> x.x.x.x)
  if (ip.startsWith('::ffff:')) {
    ip = ip.substring(7);
  }

  // Validate that it is a valid IPv4 or IPv6 address
  if (net.isIP(ip) === 0) {
    return 'unknown';
  }

  return ip;
}

/**
 * Record a failed authentication attempt for a given IP (and optionally normalized account).
 * Works identically for valid and unknown emails to avoid revealing account existence.
 *
 * @param {string} ip - Client IP
 * @param {import('../services/rateLimit/rateLimitStore.js').RateLimitStore} [store]
 * @param {string|null} [accountIdentifier] - Optional email/username identifier
 */
export async function recordAuthFailure(ip, store = defaultRateLimitStore, accountIdentifier = null) {
  const { limit, windowMs } = config.rateLimit.authFail;
  const ipResult = await store.consume('auth_fail', ip, limit, windowMs);

  if (accountIdentifier && typeof accountIdentifier === 'string' && accountIdentifier.trim()) {
    const accountCfg = config.rateLimit.authAccountFail || config.rateLimit.authFail;
    const accountHash = hashRateLimitKey(accountIdentifier);
    await store.consume('auth_account_fail', accountHash, accountCfg.limit, accountCfg.windowMs);
  }

  return ipResult;
}

/**
 * Check whether an authentication endpoint request is throttled by failed-attempt counters
 * (by IP and, when supplied in body, hashed email identifier) without consuming a permit.
 */
export function authRateLimiter({ store = defaultRateLimitStore, checkAccountBody = false } = {}) {
  return async (req, res, next) => {
    const clientIp = getClientIp(req);
    const { limit, windowMs } = config.rateLimit.authFail;

    const status = await store.get('auth_fail', clientIp, limit, windowMs);
    if (!status.allowed) {
      recordRateLimitRejection('auth_fail');
      logger.warn('Rate limit exceeded: too many failed authentication attempts', {
        ip: clientIp,
        path: req.path,
        method: req.method,
        retryAfter: status.retryAfterSeconds,
      });

      if (typeof res.setHeader === 'function') {
        res.setHeader('Retry-After', String(status.retryAfterSeconds));
      }

      return res.status(429).json({
        error: {
          type: 'rate_limit_exceeded',
          message: 'Too many failed authentication attempts. Please try again later.',
        },
      });
    }

    if (checkAccountBody && typeof req.body?.email === 'string' && req.body.email.trim()) {
      const accountCfg = config.rateLimit.authAccountFail || config.rateLimit.authFail;
      const accountHash = hashRateLimitKey(req.body.email);
      const accountStatus = await store.get(
        'auth_account_fail',
        accountHash,
        accountCfg.limit,
        accountCfg.windowMs
      );
      if (!accountStatus.allowed) {
        recordRateLimitRejection('auth_fail');
        logger.warn('Rate limit exceeded: too many failed attempts for target identifier', {
          ip: clientIp,
          path: req.path,
          method: req.method,
          retryAfter: accountStatus.retryAfterSeconds,
        });

        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', String(accountStatus.retryAfterSeconds));
        }

        return res.status(429).json({
          error: {
            type: 'rate_limit_exceeded',
            message: 'Too many failed authentication attempts. Please try again later.',
          },
        });
      }
    }

    next();
  };
}

/**
 * Per-IP (and optional target email) request rate limiter for auth lifecycle endpoints
 * (login, register, password reset request/confirm).
 * Consumes a permit regardless of whether input is valid or whether email exists.
 *
 * @param {Object} [options]
 * @param {import('../services/rateLimit/rateLimitStore.js').RateLimitStore} [options.store]
 * @param {string} [options.namespace='auth_endpoint']
 * @param {number} [options.limit]
 * @param {number} [options.windowMs]
 * @param {boolean} [options.limitByEmail=false]
 */
export function authEndpointRateLimiter({
  store = defaultRateLimitStore,
  namespace = 'auth_endpoint',
  limit,
  windowMs,
  limitByEmail = false,
} = {}) {
  return async (req, res, next) => {
    const clientIp = getClientIp(req);
    const defaultCfg = config.rateLimit.authEndpoint || { limit: 20, windowMs: 60000 };
    const effectiveLimit = limit ?? defaultCfg.limit;
    const effectiveWindowMs = windowMs ?? defaultCfg.windowMs;

    const ipResult = await store.consume(namespace, clientIp, effectiveLimit, effectiveWindowMs);
    if (!ipResult.allowed) {
      recordRateLimitRejection('auth_endpoint');
      logger.warn('Rate limit exceeded on authentication endpoint', {
        ip: clientIp,
        namespace,
        path: req.path,
        method: req.method,
        retryAfter: ipResult.retryAfterSeconds,
      });

      if (typeof res.setHeader === 'function') {
        res.setHeader('Retry-After', String(ipResult.retryAfterSeconds));
      }

      return res.status(429).json({
        error: {
          type: 'rate_limit_exceeded',
          message: 'Too many authentication requests. Please try again later.',
        },
      });
    }

    if (limitByEmail && typeof req.body?.email === 'string' && req.body.email.trim()) {
      const accountHash = hashRateLimitKey(req.body.email);
      const emailResult = await store.consume(
        `${namespace}_email`,
        accountHash,
        effectiveLimit,
        effectiveWindowMs
      );
      if (!emailResult.allowed) {
        recordRateLimitRejection('auth_endpoint');
        logger.warn('Per-account rate limit exceeded on authentication endpoint', {
          ip: clientIp,
          namespace,
          path: req.path,
          method: req.method,
          retryAfter: emailResult.retryAfterSeconds,
        });

        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', String(emailResult.retryAfterSeconds));
        }

        return res.status(429).json({
          error: {
            type: 'rate_limit_exceeded',
            message: 'Too many authentication requests. Please try again later.',
          },
        });
      }
    }

    next();
  };
}

/**
 * Per-tenant rate limiter applied after successful authentication.
 * Uses the authenticated tenant ID attached to req by apiKeyAuth.
 * Never trusts client-supplied tenant IDs.
 *
 * @param {Object} [options]
 * @param {import('../services/rateLimit/rateLimitStore.js').RateLimitStore} [options.store]
 */
export function tenantRateLimiter({ store = defaultRateLimitStore } = {}) {
  return async (req, res, next) => {
    const tenantId = req.tenantId || req[TENANT_ID_ATTRIBUTE];
    if (!tenantId) {
      // If unauthenticated, let auth middleware handle 401
      return next();
    }

    const { limit, windowMs } = config.rateLimit.tenant;
    const result = await store.consume('tenant', tenantId, limit, windowMs);

    if (!result.allowed) {
      recordRateLimitRejection('tenant');
      logger.warn('Rate limit exceeded for tenant', {
        tenantId,
        path: req.path,
        method: req.method,
        retryAfter: result.retryAfterSeconds,
      });

      if (typeof res.setHeader === 'function') {
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
      }

      return res.status(429).json({
        error: {
          type: 'rate_limit_exceeded',
          message: 'Too many requests for tenant. Please try again later.',
        },
      });
    }

    next();
  };
}

/**
 * Health endpoint rate limiter.
 * Limits health-check requests per IP to protect the PostgreSQL connection pool.
 *
 * @param {Object} [options]
 * @param {import('../services/rateLimit/rateLimitStore.js').RateLimitStore} [options.store]
 */
export function healthRateLimiter({ store = defaultRateLimitStore } = {}) {
  return async (req, res, next) => {
    const clientIp = getClientIp(req);
    const { limit, windowMs } = config.rateLimit.health;
    const result = await store.consume('health', clientIp, limit, windowMs);

    if (!result.allowed) {
      recordRateLimitRejection('health');
      logger.warn('Rate limit exceeded for health endpoint', {
        ip: clientIp,
        path: req.path,
        method: req.method,
        retryAfter: result.retryAfterSeconds,
      });

      if (typeof res.setHeader === 'function') {
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
      }

      return res.status(429).json({
        error: {
          type: 'rate_limit_exceeded',
          message: 'Too many health check requests. Please try again later.',
        },
      });
    }

    next();
  };
}

export default {
  getClientIp,
  hashRateLimitKey,
  recordAuthFailure,
  authRateLimiter,
  authEndpointRateLimiter,
  tenantRateLimiter,
  healthRateLimiter,
};
