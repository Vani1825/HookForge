/**
 * Prometheus HTTP instrumentation middleware.
 *
 * Records:
 *   - hookforge_http_requests_total      (counter)
 *   - hookforge_http_request_duration_seconds  (histogram)
 *
 * Route normalisation rules (keeps cardinality bounded):
 *   - UUIDs           → :id
 *   - numeric IDs     → :id
 *   - api-key-looking strings (hex ≥ 32 chars) → :key
 *
 * This middleware is intentionally lightweight: it hooks 'finish' on the
 * response, so it does not add any synchronous overhead to request handling.
 *
 * Security: no tenant IDs, API keys, or secrets ever appear in label values.
 */

import {
  httpRequestsTotal,
  httpRequestDurationSeconds,
} from '../metrics/prometheus.js';

/** Routes that should not be tracked (Prometheus scrape endpoint itself) */
const EXCLUDED_PATHS = new Set(['/actuator/prometheus', '/metrics/prometheus']);

/**
 * Normalise a raw URL path into a stable, low-cardinality route template.
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
function normaliseRoute(req) {
  // Prefer Express-matched route pattern when available
  const routePath =
    req.route?.path ||
    (typeof req.baseUrl === 'string' && typeof req.path === 'string'
      ? req.baseUrl + req.path
      : req.path || req.url || 'unknown');

  return routePath
    // Replace UUIDs
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      ':id'
    )
    // Replace long hex strings (API keys)
    .replace(/[0-9a-f]{32,}/gi, ':key')
    // Replace purely numeric segments
    .replace(/\/\d+/g, '/:id')
    // Collapse multiple slashes
    .replace(/\/+/g, '/')
    // Strip query string if accidentally included
    .split('?')[0];
}

/**
 * Express middleware that instruments each request for Prometheus.
 *
 * Usage: app.use(prometheusMiddleware);
 *
 * @type {import('express').RequestHandler}
 */
export function prometheusMiddleware(req, res, next) {
  // Skip the scrape endpoint itself to avoid circular metrics
  const rawPath = (req.path || req.url || '').split('?')[0];
  if (EXCLUDED_PATHS.has(rawPath)) {
    return next();
  }

  const startHrTime = process.hrtime();

  res.on('finish', () => {
    const [seconds, nanoseconds] = process.hrtime(startHrTime);
    const durationSeconds = seconds + nanoseconds / 1e9;

    const route = normaliseRoute(req);
    const method = req.method || 'UNKNOWN';
    const statusCode = String(res.statusCode || 0);

    const labels = { method, route, status_code: statusCode };

    httpRequestsTotal.inc(labels);
    httpRequestDurationSeconds.observe(labels, durationSeconds);
  });

  next();
}

export default prometheusMiddleware;
