/**
 * Metrics routes - REST API for system telemetry and operational metrics.
 * GET /metrics - Overview metrics with time-series and status distribution
 * GET /metrics/overview - Alias for /metrics
 * GET /metrics/timeseries - Time-series throughput metrics
 * GET /metrics/distribution - Delivery status distribution
 * GET /metrics/endpoints - Per-endpoint breakdown
 * GET /metrics/workers - Real-time worker pool health
 * GET /metrics/queue - Tenant-isolated delivery queue metrics
 * GET /metrics/prometheus - Prometheus scrape endpoint (alias for /actuator/prometheus)
 */

import express from 'express';
import { query, validationResult } from 'express-validator';
import { apiKeyAuth, TENANT_ID_ATTRIBUTE } from '../middleware/auth.js';
import { requirePermission, PERMISSIONS, enforceTenantIsolation } from '../middleware/rbac.js';
import metricsService from '../services/metrics/metricsService.js';
import analyticsService from '../services/analytics/analyticsService.js';
import { register, updateWorkerGauges, updateQueueGauges } from '../metrics/prometheus.js';
import logger from '../utils/logger.js';

const router = express.Router();

function resolveAuthenticatedTenantId(req, res) {
  const tenantId = req[TENANT_ID_ATTRIBUTE] || req.tenantId || req.tenant?.id;
  if (!tenantId || typeof tenantId !== 'string') {
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Authenticated tenant context is required',
    });
    return null;
  }
  return tenantId;
}

/**
 * Validation rules for date-range metrics queries.
 * Supports explicit ISO 8601 timestamps (created_after/created_before and aliases)
 * as well as range presets (24h, 7d, 30d).
 */
const metricsQueryValidators = [
  query('created_after')
    .optional()
    .isISO8601()
    .withMessage('created_after must be a valid ISO 8601 date'),
  query('created_before')
    .optional()
    .isISO8601()
    .withMessage('created_before must be a valid ISO 8601 date')
    .custom((value, { req }) => {
      const afterStr = req.query.created_after || req.query.startDate || req.query.from;
      if (afterStr) {
        const after = new Date(afterStr).getTime();
        const before = new Date(value).getTime();
        if (!isNaN(after) && !isNaN(before) && after > before) {
          throw new Error('created_after cannot be later than created_before');
        }
      }
      return true;
    }),
  query('startDate')
    .optional()
    .isISO8601()
    .withMessage('startDate must be a valid ISO 8601 date'),
  query('endDate')
    .optional()
    .isISO8601()
    .withMessage('endDate must be a valid ISO 8601 date'),
  query('from')
    .optional()
    .isISO8601()
    .withMessage('from must be a valid ISO 8601 date'),
  query('to')
    .optional()
    .isISO8601()
    .withMessage('to must be a valid ISO 8601 date'),
  query('range')
    .optional()
    .isIn(['24h', '7d', '30d'])
    .withMessage('range must be one of: 24h, 7d, 30d'),
];

/**
 * Helper to extract and normalize date boundary filters from query parameters.
 */
function extractDateFilters(req) {
  let created_after = req.query.created_after || req.query.startDate || req.query.from;
  let created_before = req.query.created_before || req.query.endDate || req.query.to;
  const range = req.query.range;

  if (!created_after && range) {
    const now = new Date();
    if (range === '24h') {
      created_after = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    } else if (range === '7d') {
      created_after = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    } else if (range === '30d') {
      created_after = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    }
    if (!created_before) {
      created_before = now.toISOString();
    }
  }

  return {
    created_after,
    created_before,
    range,
  };
}

/**
 * GET /metrics & GET /metrics/overview
 * System overview metrics for the authenticated tenant with consistent date boundaries.
 */
async function handleOverview(req, res, next) {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        error: 'Validation Error',
        message: errors.array().map((e) => e.msg).join(', '),
        errors: errors.array(),
      });
    }

    const tenantId = resolveAuthenticatedTenantId(req, res);
    if (!tenantId) return;
    const filters = extractDateFilters(req);

    const [overview, timeSeries, statusDistribution] = await Promise.all([
      metricsService.getOverview(tenantId, filters),
      metricsService.getTimeSeries(tenantId, filters).catch(() => []),
      metricsService.getStatusDistribution(tenantId, filters).catch(() => []),
    ]);

    res.status(200).json({
      ...overview,
      timeSeries,
      statusDistribution,
    });
  } catch (error) {
    next(error);
  }
}

router.get(
  '/',
  apiKeyAuth,
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ENDPOINTS_READ),
  metricsQueryValidators,
  handleOverview
);
router.get(
  '/overview',
  apiKeyAuth,
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ENDPOINTS_READ),
  metricsQueryValidators,
  handleOverview
);

/**
 * GET /metrics/timeseries
 * Time-series throughput metrics for the authenticated tenant.
 */
router.get(
  '/timeseries',
  apiKeyAuth,
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ENDPOINTS_READ),
  metricsQueryValidators,
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          error: 'Validation Error',
          message: errors.array().map((e) => e.msg).join(', '),
          errors: errors.array(),
        });
      }

      const tenantId = resolveAuthenticatedTenantId(req, res);
      if (!tenantId) return;
      const filters = extractDateFilters(req);
      const timeSeries = await metricsService.getTimeSeries(tenantId, filters);
      res.status(200).json(timeSeries);
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /metrics/distribution
 * Delivery status distribution for the authenticated tenant.
 */
router.get(
  '/distribution',
  apiKeyAuth,
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ENDPOINTS_READ),
  metricsQueryValidators,
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          error: 'Validation Error',
          message: errors.array().map((e) => e.msg).join(', '),
          errors: errors.array(),
        });
      }

      const tenantId = resolveAuthenticatedTenantId(req, res);
      if (!tenantId) return;
      const filters = extractDateFilters(req);
      const distribution = await metricsService.getStatusDistribution(tenantId, filters);
      res.status(200).json(distribution);
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /metrics/endpoints
 * Per-endpoint reliability breakdown.
 */
router.get(
  '/endpoints',
  apiKeyAuth,
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ENDPOINTS_READ),
  async (req, res, next) => {
    try {
      const tenantId = resolveAuthenticatedTenantId(req, res);
      if (!tenantId) return;
      const endpoints = typeof analyticsService?.getEndpointBreakdown === 'function'
        ? await analyticsService.getEndpointBreakdown(tenantId).catch(() => [])
        : [];
      res.status(200).json(endpoints);
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /metrics/workers
 * Real-time worker pool health, heartbeat, active concurrency, and processing telemetry.
 */
router.get(
  '/workers',
  apiKeyAuth,
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ENDPOINTS_READ),
  (req, res, next) => {
    try {
      const tenantId = resolveAuthenticatedTenantId(req, res);
      if (!tenantId) return;
      const workerHealth = metricsService.getWorkerHealth();
      res.status(200).json(workerHealth);
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /metrics/queue
 * Tenant-isolated delivery queue backlog, waiting time, and processing rate metrics.
 */
router.get(
  '/queue',
  apiKeyAuth,
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ENDPOINTS_READ),
  async (req, res, next) => {
    try {
      const tenantId = resolveAuthenticatedTenantId(req, res);
      if (!tenantId) return;
      const queueMetrics = await metricsService.getQueueMetrics(tenantId);
      res.status(200).json(queueMetrics);
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /metrics/prometheus
 * Prometheus scrape endpoint alias (also available at /actuator/prometheus).
 * Requires API key or session authentication (unlike /actuator/prometheus which relies on
 * network-level access control inside Docker).
 */
router.get(
  '/prometheus',
  apiKeyAuth,
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ENDPOINTS_READ),
  async (req, res) => {
    try {
      const tenantId = resolveAuthenticatedTenantId(req, res);
      if (!tenantId) return;
    // Refresh worker gauges
    try {
      const workerHealth = metricsService.getWorkerHealth();
      updateWorkerGauges(workerHealth);
    } catch (err) {
      logger.debug('Worker gauge update skipped', { error: err.message });
    }

    // Refresh queue gauges (system-wide, not tenant-scoped, for Prometheus)
    try {
      const queueMetrics = await Promise.resolve(metricsService.getQueueMetrics(null)).catch(() => null);
      if (queueMetrics) {
        updateQueueGauges(queueMetrics);
      }
    } catch (err) {
      logger.debug('Queue gauge update skipped', { error: err.message });
    }

    const output = await register.metrics();
    res.set('Content-Type', register.contentType);
    res.end(output);
  } catch (err) {
    logger.error('Prometheus metrics endpoint error', { error: err.message });
    res.status(500).set('Content-Type', 'text/plain').end('# Prometheus scrape error\n');
  }
});

export default router;
