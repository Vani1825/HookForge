/**
 * Actuator routes – operational endpoints for infrastructure monitoring tools.
 *
 * GET /actuator/prometheus
 *   Prometheus metrics scrape endpoint (plain-text Prometheus exposition format).
 *   Updates worker-pool and queue gauges on every scrape so values are always
 *   fresh without background timers.
 *
 * GET /actuator/health
 *   Minimal health probe for Prometheus and load-balancer health checks.
 *
 * Authentication:
 *   /actuator/* already bypasses API-key auth in middleware/auth.js via
 *   isActuatorPath().  The endpoint is intended to be network-restricted
 *   (e.g. accessible only from the Prometheus scraper's Docker network),
 *   not exposed publicly on the internet.
 *
 * Security:
 *   - No tenant IDs, API keys, secrets or personal data are emitted.
 *   - No high-cardinality labels.
 *   - Scrape endpoint is NOT mounted behind JSON body-parsing or tenant
 *     rate-limiting middleware, keeping it lightweight.
 */

import { Router } from 'express';
import {
  register,
  updateWorkerGauges,
  updateQueueGauges,
  updateDependencyGauge,
  removeDependencyGauge,
  updateDbPoolGauges,
  queueMetricsAvailable,
} from '../metrics/prometheus.js';
import metricsService from '../services/metrics/metricsService.js';
import { query, getPoolStats } from '../config/database.js';
import config from '../config/index.js';
import { isRedisHealthy } from '../config/redis.js';
import { actuatorAuth } from '../middleware/actuatorAuth.js';
import logger from '../utils/logger.js';

const router = Router();

router.use(actuatorAuth());

/**
 * GET /actuator/prometheus
 * Prometheus scrape endpoint – returns all registered metrics.
 */
router.get('/prometheus', async (req, res) => {
  try {
    try {
      await query('SELECT 1');
      updateDependencyGauge('postgres', true);
    } catch (err) {
      updateDependencyGauge('postgres', false);
      logger.warn('PostgreSQL metrics health probe failed', { error: err.message });
    }
    try {
      if (!config.redis.enabled) {
        removeDependencyGauge('redis');
      } else {
        const redisHealth = await isRedisHealthy();
        updateDependencyGauge('redis', redisHealth.status === 'up');
      }
    } catch (err) {
      updateDependencyGauge('redis', false);
      logger.warn('Redis metrics health probe failed', { error: err.message });
    }
    // ── Refresh worker-pool & DB pool gauges from live state ─────────────────
    try {
      const workerHealth = metricsService.getWorkerHealth();
      updateWorkerGauges(workerHealth);
    } catch (err) {
      logger.debug('Failed to update worker gauges for Prometheus scrape', {
        error: err.message,
      });
    }
    try {
      updateDbPoolGauges(getPoolStats());
    } catch (err) {
      logger.debug('Failed to update DB pool gauges for Prometheus scrape', {
        error: err.message,
      });
    }

    // ── Refresh queue gauges from Phase 3 metricsService (no duplication) ───
    try {
      const queueMetrics = await Promise.resolve(metricsService.getQueueMetrics(null)).catch(() => null);
      if (queueMetrics) {
        updateQueueGauges(queueMetrics);
        queueMetricsAvailable.set(1);
      } else {
        queueMetricsAvailable.set(0);
      }
    } catch (err) {
      logger.debug('Failed to update queue gauges for Prometheus scrape', {
        error: err.message,
      });
    }

    // ── Emit metrics in Prometheus text format ───────────────────────────────
    const output = await register.metrics();
    res.set('Content-Type', register.contentType);
    res.end(output);
  } catch (err) {
    logger.error('Prometheus scrape endpoint error', { error: err.message });
    res.status(500).set('Content-Type', 'text/plain').end('# Prometheus scrape error\n');
  }
});

/**
 * GET /actuator/health
 * Minimal liveness probe for infrastructure tooling.
 */
router.get('/health', (req, res) => {
  res.json({ status: 'up', timestamp: new Date().toISOString() });
});

/**
 * GET /actuator
 * Actuator index – lists available actuator endpoints.
 */
router.get('/', (req, res) => {
  res.json({
    endpoints: [
      { href: '/actuator/prometheus', rel: 'prometheus' },
      { href: '/actuator/health', rel: 'health' },
    ],
  });
});

export default router;
