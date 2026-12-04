/**
 * Health check endpoint.
 * Provides basic health status and worker telemetry (mirrors Spring Actuator /health).
 */

import { Router } from 'express';
import pool from '../config/database.js';
import logger from '../utils/logger.js';
import { getWorkerStatus } from '../services/delivery/dispatcher.js';
import { isRedisHealthy } from '../config/redis.js';
import { sanitizeErrorMessage } from '../utils/redaction.js';

const router = Router();

/**
 * Derive overall platform health status from individual dependency checks.
 *
 * Semantics:
 * - Primary database and configured Redis are critical dependencies (HTTP 503 on failure).
 * - Intentionally disabled optional components (e.g. redis === 'disabled') stay 'up'.
 * - A degraded/stopped delivery worker is not ready to serve production traffic.
 */
export function deriveOverallHealthStatus({ databaseStatus, workerStatus, redisStatus }) {
  if (databaseStatus !== 'up') {
    return 'down';
  }
  if (
    redisStatus === 'down' ||
    workerStatus === 'down' ||
    workerStatus === 'unavailable' ||
    workerStatus === 'stopped' ||
    workerStatus === 'unhealthy'
  ) {
    return 'down';
  }
  if (workerStatus === 'degraded' || workerStatus === 'stale') {
    return 'degraded';
  }
  return 'up';
}

const DB_HEALTH_PROBE_TIMEOUT_MS = 2500;

async function probeDatabaseWithTimeout() {
  let timer = null;
  try {
    return await Promise.race([
      pool.query('SELECT NOW()'),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`PostgreSQL health probe timed out after ${DB_HEALTH_PROBE_TIMEOUT_MS}ms`));
        }, DB_HEALTH_PROBE_TIMEOUT_MS);
        if (timer?.unref) timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * GET /health
 * Returns health status including database connectivity, Redis, and worker status
 */
router.get('/', async (req, res) => {
  try {
    // Check database connection (bounded fail-fast) and Redis status in parallel
    const [dbResult, redisCheck] = await Promise.all([
      probeDatabaseWithTimeout(),
      isRedisHealthy().catch((err) => ({ status: 'down', error: err?.message })),
    ]);

    const dbStatus = dbResult?.rows?.[0] ? 'up' : 'down';
    const workerTelemetry = typeof getWorkerStatus === 'function' ? getWorkerStatus() : null;

    if (dbStatus !== 'up') {
      return res.status(503).json({
        status: 'down',
        timestamp: new Date().toISOString(),
        checks: {
          database: {
            status: 'down',
            error: 'Primary database check returned no result',
          },
          worker: {
            status: 'down',
            isRunning: false,
            error: 'Primary database unavailable; delivery workers cannot claim leases',
            activeWorkers: 0,
            currentlyProcessing: 0,
            concurrencyLimit: workerTelemetry?.concurrencyLimit ?? null,
            availableSlots: 0,
            lastHeartbeat: workerTelemetry?.lastHeartbeat ?? null,
            uptimeSeconds: 0,
            successfulJobs: workerTelemetry?.successfulJobs ?? 0,
            failedJobs: workerTelemetry?.failedJobs ?? 0,
            isStale: Boolean(workerTelemetry?.isStale),
          },
          redis: redisCheck,
        },
      });
    }

    // Query active in-flight deliveries count from PostgreSQL queue
    let inFlightCount = 0;
    try {
      const inFlightRes = await pool.query(
        "SELECT count(*)::int AS count FROM deliveries WHERE state = 'IN_FLIGHT'"
      );
      inFlightCount = inFlightRes.rows[0]?.count ?? 0;
    } catch {
      // Table may not yet be initialized
    }

    const isWorkerRunning = Boolean(workerTelemetry?.isRunning);
    const staleWorkersCount = workerTelemetry?.staleWorkersCount ?? 0;
    const isWorkerStale = Boolean(workerTelemetry?.isStale || staleWorkersCount > 0);
    const workerHealthStatus =
      isWorkerRunning && dbStatus === 'up' && !isWorkerStale
        ? 'up'
        : isWorkerRunning
          ? 'degraded'
          : 'down';

    const overallStatus = deriveOverallHealthStatus({
      databaseStatus: dbStatus,
      workerStatus: workerHealthStatus,
      redisStatus: redisCheck?.status,
    });

    return res.status(overallStatus === 'up' ? 200 : 503).json({
      status: overallStatus,
      timestamp: new Date().toISOString(),
      checks: {
        database: {
          status: dbStatus,
        },
        worker: {
          status: workerHealthStatus,
          isRunning: isWorkerRunning,
          activeWorkers: isWorkerRunning ? (workerTelemetry?.activeWorkers ?? null) : 0,
          currentlyProcessing: Math.max(inFlightCount, workerTelemetry?.currentlyProcessing ?? 0),
          concurrencyLimit: workerTelemetry?.concurrencyLimit ?? null,
          availableSlots: isWorkerRunning ? (workerTelemetry?.availableSlots ?? null) : 0,
          lastHeartbeat: workerTelemetry?.lastHeartbeat ?? null,
          heartbeatAgeMs: workerTelemetry?.heartbeatAgeMs ?? null,
          startedAt: workerTelemetry?.startedAt ?? null,
          uptimeSeconds: workerTelemetry?.uptimeSeconds ?? 0,
          totalProcessed: workerTelemetry?.totalProcessed ?? 0,
          successfulJobs: workerTelemetry?.successfulJobs ?? 0,
          failedJobs: workerTelemetry?.failedJobs ?? 0,
          isStale: isWorkerStale,
          staleWorkersCount,
        },
        redis: redisCheck,
      },
    });
  } catch (error) {
    logger.error('Health check failed', {
      error: sanitizeErrorMessage(error.message) || 'Health check failed',
    });
    const redisCheck = await isRedisHealthy().catch(() => ({ status: 'down' }));
    return res.status(503).json({
      status: 'down',
      timestamp: new Date().toISOString(),
      checks: {
        database: {
          status: 'down',
          error: 'Primary database check failed',
        },
        worker: {
          status: 'down',
          isRunning: false,
          error: 'Primary database check failed',
          activeWorkers: 0,
          currentlyProcessing: 0,
          lastHeartbeat: null,
        },
        redis: redisCheck,
      },
    });
  }
});

export default router;
