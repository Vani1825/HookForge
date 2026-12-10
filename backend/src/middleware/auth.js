/**
 * ApiKeyAuthFilter - API key authentication middleware.
 * Validates Bearer token and sets tenant ID on request.
 *
 * Based on reference's ApiKeyAuthFilter:
 * - Extracts Authorization: Bearer <api-key> header
 * - Computes SHA-256 hash of API key
 * - Queries tenant repository by hash
 * - Sets req.tenantId attribute
 * - Returns 401 if invalid or missing
 * - Skips /health and /actuator paths
 */

import crypto from 'crypto';
import tenantRepository from '../repositories/jdbc/tenantRepository.js';
import apiKeyRepository from '../repositories/jdbc/apiKeyRepository.js';
import logger from '../utils/logger.js';
import config from '../config/index.js';
import { getClientIp, recordAuthFailure } from './rateLimiter.js';
import { defaultRateLimitStore } from '../services/rateLimit/rateLimitStore.js';

/**
 * Request attribute key for tenant ID (matches reference's TenantAttributes.TENANT_ID)
 */
export const TENANT_ID_ATTRIBUTE = 'tenantId';

/**
 * Browser session cookie name. Duplicated from sessionAuth.js (which imports this module)
 * to avoid a circular ES module import.
 */
const SESSION_COOKIE_NAME = 'hookforge_session';

/**
 * Paths that bypass authentication
 * /health is exact match only
 * /actuator and /actuator/* are allowed (strictly delimited by slash to prevent prefix confusion)
 */
const BYPASS_PATHS = ['/health'];

/**
 * Check whether a path matches an actuator endpoint (/actuator or /actuator/*)
 * @param {string} pathStr
 * @returns {boolean}
 */
function isActuatorPath(pathStr) {
  if (!pathStr || typeof pathStr !== 'string') return false;
  const cleanPath = pathStr.split('?')[0];
  return cleanPath === '/actuator' || cleanPath.startsWith('/actuator/');
}

/**
 * Compute SHA-256 hash of API key (hex string)
 * @param {string} apiKey - The raw API key
 * @returns {string} Hex-encoded SHA-256 hash
 */
function hashApiKey(apiKey) {
  return crypto.createHash('sha256').update(apiKey).digest('hex');
}

/**
 * Express middleware for API key authentication
 */
export async function apiKeyAuth(req, res, next) {
  // If already authenticated by parent middleware, proceed
  if (req[TENANT_ID_ATTRIBUTE] || req.tenantId) {
    return next();
  }

  // Skip authentication for bypass paths
  const currentPath = req.path || '';
  const originalPath = req.originalUrl || '';

  // Exact match for /health
  if (
    BYPASS_PATHS.includes(currentPath) ||
    BYPASS_PATHS.some((p) => originalPath === p || originalPath.startsWith(`${p}?`))
  ) {
    return next();
  }

  // Match for /actuator or /actuator/* (allows /actuator, /actuator/prometheus, /actuator/health, etc.)
  if (isActuatorPath(currentPath) || isActuatorPath(originalPath)) {
    return next();
  }

  const clientIp = getClientIp(req);

  // Pre-auth IP rate limiter: protect against brute-force and DB connection exhaustion
  const authLimitStatus = await defaultRateLimitStore.get(
    'auth_fail',
    clientIp,
    config.rateLimit.authFail.limit,
    config.rateLimit.authFail.windowMs
  );
  if (!authLimitStatus.allowed) {
    logger.warn('Rate limit exceeded: too many failed authentication attempts', {
      ip: clientIp,
      path: req.path,
    });
    if (typeof res.setHeader === 'function') {
      res.setHeader('Retry-After', String(authLimitStatus.retryAfterSeconds));
    }
    return res.status(429).json({
      error: {
        type: 'rate_limit_exceeded',
        message: 'Too many failed authentication attempts. Please try again later.',
      },
    });
  }

  const rawAuthHeader = Array.isArray(req.headers.authorization)
    ? req.headers.authorization[0]
    : req.headers.authorization;
  const rawXApiKey = Array.isArray(req.headers['x-api-key'])
    ? req.headers['x-api-key'][0]
    : req.headers['x-api-key'];

  let apiKey = null;

  const setAuthHeaderAndRespond401 = async (message) => {
    await recordAuthFailure(clientIp);
    if (typeof res.setHeader === 'function') {
      res.setHeader('WWW-Authenticate', 'Bearer realm="HookForge"');
    }
    return res.status(401).json({
      error: 'Unauthorized',
      message,
    });
  };

  if (rawAuthHeader) {
    const trimmedHeader = rawAuthHeader.trim();
    if (trimmedHeader.toLowerCase() === 'bearer') {
      logger.warn('Empty API key in Authorization header', {
        path: req.path,
        method: req.method,
      });
      return await setAuthHeaderAndRespond401('Empty API key');
    }

    // Check for Bearer scheme (case-insensitive) and extract API key
    if (!rawAuthHeader.toLowerCase().startsWith('bearer ')) {
      logger.warn('Invalid Authorization scheme', {
        path: req.path,
        method: req.method,
      });
      return await setAuthHeaderAndRespond401('Authorization header must use Bearer scheme');
    }

    apiKey = rawAuthHeader.substring(7).trim(); // Remove "Bearer " prefix and trim

    if (!apiKey) {
      logger.warn('Empty API key in Authorization header', {
        path: req.path,
        method: req.method,
      });
      return await setAuthHeaderAndRespond401('Empty API key');
    }
  } else if (rawXApiKey) {
    apiKey = String(rawXApiKey).trim();
    if (!apiKey) {
      logger.warn('Empty API key in X-Api-Key header', {
        path: req.path,
        method: req.method,
      });
      return await setAuthHeaderAndRespond401('Empty API key');
    }
  } else {
    // A browser session credential (cookie or X-Session-Token) that reached this point was
    // presented but rejected by optionalSessionAuth (unknown, expired or revoked token).
    // That is a failed authentication attempt and must count toward brute-force limits.
    const presentedSessionToken = Boolean(
      (req.cookies && req.cookies[SESSION_COOKIE_NAME]) || req.headers['x-session-token']
    );
    if (presentedSessionToken) {
      logger.warn('Invalid or expired session credential', {
        path: req.path,
        method: req.method,
      });
      return await setAuthHeaderAndRespond401('Session has expired or is invalid');
    }

    // No credential of any kind was presented. This is not a guessing attempt, so it must
    // NOT consume the per-IP failed-auth budget: otherwise unauthenticated dashboard polls
    // (e.g. a browser that dropped a cross-site cookie) lock every client sharing the
    // same proxy IP out of /auth/login with HTTP 429.
    logger.warn('Missing Authorization header', {
      path: req.path,
      method: req.method,
    });

    if (typeof res.setHeader === 'function') {
      res.setHeader('WWW-Authenticate', 'Bearer realm="HookForge"');
    }

    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Missing Authorization header',
    });
  }

  // Compute hash and look up tenant
  const apiKeyHash = hashApiKey(apiKey);

  try {
    // Managed keys must be checked before the legacy tenant-key fallback so a
    // revoked key cannot remain valid through its historical tenant hash.
    const managedKey = await apiKeyRepository.findByKeyHash(apiKeyHash);
    if (managedKey?.revoked) {
      return await setAuthHeaderAndRespond401('Invalid API key');
    }

    const tenant = managedKey
      ? { id: managedKey.tenantId, name: managedKey.tenantName }
      : await tenantRepository.findByApiKeyHash(apiKeyHash);

    if (!tenant) {
      logger.warn('Invalid API key - tenant not found', {
        path: req.path,
        method: req.method,
      });
      return await setAuthHeaderAndRespond401('Invalid API key');
    }

    // Set tenant ID on request for downstream handlers
    req[TENANT_ID_ATTRIBUTE] = tenant.id;
    req.tenantId = tenant.id;
    logger.debug('Authentication successful', {
      tenantId: tenant.id,
      path: req.path,
    });
    next();
  } catch (error) {
    logger.error('Authentication error', {
      error: error.message,
      path: req.path,
    });
    return res.status(500).json({
      error: 'Internal Server Error',
      message: 'Authentication failed',
    });
  }
}

export default {
  apiKeyAuth,
  TENANT_ID_ATTRIBUTE,
};
