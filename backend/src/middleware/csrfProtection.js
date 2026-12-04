/**
 * CSRF and Origin Verification Middleware for HookForge.
 *
 * Enforces CSRF protection on cookie-authenticated state-changing requests
 * (POST, PUT, PATCH, DELETE) while preserving compatibility with:
 * - Explicit API key (`X-Api-Key`, `Authorization: Bearer ...`) and session header (`X-Session-Token`, `Authorization: Session ...`) clients
 * - Safe idempotent methods (GET, HEAD, OPTIONS)
 * - Same-origin / whitelisted CORS origins in browser requests
 * - Non-browser server-to-server CLI/test callers without ambient cookies or cross-site headers
 */

import { ForbiddenError } from './errorHandler.js';
import { isOriginAllowed } from './cors.js';
import { SESSION_COOKIE_NAME } from './sessionAuth.js';
import config from '../config/index.js';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const BLOCKED_SIMPLE_CONTENT_TYPES = [
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'text/plain',
];

function extractOrigin(urlValue) {
  if (!urlValue || typeof urlValue !== 'string') return null;
  try {
    return new URL(urlValue).origin;
  } catch {
    return null;
  }
}

function isSameRequestHost(origin, req) {
  const host = typeof req.get === 'function' ? req.get('host') : req.headers?.host;
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function csrfProtection(req, res, next) {
  if (!STATE_CHANGING_METHODS.has((req.method || '').toUpperCase())) {
    return next();
  }

  // Requests using explicit non-ambient credential headers are not vulnerable to ambient cookie CSRF
  const hasExplicitAuthHeader = Boolean(
    req.headers['x-api-key'] ||
      req.headers.authorization ||
      req.headers['x-session-token']
  );
  if (hasExplicitAuthHeader) {
    return next();
  }

  // Only enforce ambient-cookie CSRF checks when a session cookie is actually present
  const hasSessionCookie = Boolean(req.cookies && req.cookies[SESSION_COOKIE_NAME]);
  if (!hasSessionCookie) {
    return next();
  }

  // 1. Block explicit cross-site Fetch Metadata signal
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') {
    return next(new ForbiddenError('CSRF verification failed: cross-site request blocked'));
  }

  // 2. Reject browser form / simple content types on cookie-authenticated mutations
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (BLOCKED_SIMPLE_CONTENT_TYPES.some((blocked) => contentType.startsWith(blocked))) {
    return next(new ForbiddenError('CSRF verification failed: unsupported content type for cookie session'));
  }

  // 3. Verify Origin (or Referer fallback) matches request host or allowed CORS origins
  const isProduction = config.nodeEnv === 'production';
  const rawOrigin = req.headers.origin;
  if (rawOrigin) {
    const allowed =
      isSameRequestHost(rawOrigin, req) ||
      isOriginAllowed(rawOrigin, isProduction, config.cors.allowedOrigins);
    if (!allowed) {
      return next(new ForbiddenError('CSRF verification failed: untrusted request origin'));
    }
    return next();
  }

  const rawReferer = req.headers.referer;
  if (rawReferer) {
    const refererOrigin = extractOrigin(rawReferer);
    const allowed =
      refererOrigin &&
      (isSameRequestHost(refererOrigin, req) ||
        isOriginAllowed(refererOrigin, isProduction, config.cors.allowedOrigins));
    if (!allowed) {
      return next(new ForbiddenError('CSRF verification failed: untrusted request referer'));
    }
  }

  return next();
}

export default { csrfProtection };
