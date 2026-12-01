/**
 * Dispatcher - Continuous slot-based worker pool for webhook deliveries.
 * Eliminates Head-of-Line blocking, replenishes free worker slots continuously,
 * enforces bounded concurrency, and provides graceful shutdown.
 */

import deliveryRepository from '../../repositories/jdbc/deliveryRepository.js';
import { findDueEndpoints } from '../../repositories/jdbc/endpointRepository.js';
import attemptExecutor from './attemptExecutor.js';
import { handleOutcome } from './outcomeHandler.js';
import { shouldAttempt } from '../resilience/thresholdCircuitBreaker.js';
import { tryAcquire } from '../resilience/tokenBucketRateLimiter.js';
import { recoverExpiredLeases } from '../resilience/leaseReaper.js';
import { deliveryState } from '../../domain/deliveryState.js';
import config from '../../config/index.js';
import clock from '../../utils/clock.js';
import logger from '../../utils/logger.js';
import { recordDeliveryOutcome, recordDeliveryAttempt } from '../../metrics/deliveryMetrics.js';

export const LEASE_DURATION_MS = config?.dispatcher?.leaseMarginMs ?? 30000;
export const POLL_INTERVAL_MS = config?.dispatcher?.pollIntervalMs ?? 1000;
export const LEASE_REAPER_INTERVAL_MS = config?.dispatcher?.reaperIntervalMs ?? 60000;
export const WORKER_CONCURRENCY = config?.dispatcher?.workerConcurrency ?? 50;
export const STALE_WORKER_THRESHOLD_MS = config?.dispatcher?.staleThresholdMs ?? 30000;

let isRunning = false;
let isPolling = false;
let pollTimer = null;
let reaperTimer = null;
let replenishTimer = null;
let lastHeartbeat = null;
let startedAt = null;
let successfulJobs = 0;
let failedJobs = 0;
let totalProcessed = 0;
let currentConcurrency = WORKER_CONCURRENCY;

// Active worker tracking map: deliveryId -> { delivery, endpoint, startTime, promise }
const activeWorkers = new Map();

/**
 * Get current concurrency limit.
 * @returns {number}
 */
export function getConcurrency() {
  return currentConcurrency;
}

/**
 * Set worker pool concurrency limit.
 * @param {number} newLimit - Positive integer
 */
export function setConcurrency(newLimit) {
  if (!Number.isInteger(newLimit) || newLimit <= 0) {
    throw new Error('Worker concurrency must be a positive integer');
  }
  const oldLimit = currentConcurrency;
  currentConcurrency = newLimit;
  logger.info('Dispatcher worker concurrency updated', { oldLimit, newLimit });

  // If capacity increased, trigger slot replenishment
  if (isRunning && currentConcurrency > oldLimit && activeWorkers.size < currentConcurrency) {
    scheduleReplenish();
  }
}

/**
 * Reset worker pool state (primarily for test isolation).
 */
export function resetWorkerPool() {
  isRunning = false;
  isPolling = false;
  startedAt = null;
  lastHeartbeat = null;
  successfulJobs = 0;
  failedJobs = 0;
  totalProcessed = 0;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
  if (replenishTimer) {
    clearImmediate(replenishTimer);
    replenishTimer = null;
  }
  activeWorkers.clear();
  currentConcurrency = WORKER_CONCURRENCY;
}

/**
 * Get current in-flight delivery count.
 * @returns {number}
 */
export function getCurrentlyProcessing() {
  return activeWorkers.size;
}

/**
 * Get active worker records (read-only snapshot for diagnostics).
 * @returns {Array<Object>}
 */
export function getActiveWorkers() {
  return Array.from(activeWorkers.values()).map(({ delivery, endpoint, startTime }) => ({
    deliveryId: delivery.id,
    endpointId: endpoint?.id,
    elapsedMs: Date.now() - startTime,
  }));
}

/**
 * Process a single delivery.
 * @param {Object} delivery - Delivery to process
 * @param {Object} endpoint - Endpoint for the delivery
 * @returns {Promise<void>}
 */
export async function processDelivery(delivery, endpoint) {
  const now = clock.system.now();

  try {
    // Check circuit breaker
    const canAttempt = await shouldAttempt(endpoint.id, endpoint, now);
    if (!canAttempt) {
      logger.debug('Circuit breaker blocked delivery', {
        deliveryId: delivery.id,
        endpointId: endpoint.id,
        circuitState: endpoint.circuitState ? endpoint.circuitState.toString() : 'OPEN',
      });
      // Release lease for later retry
      await deliveryRepository.releaseLease(
        delivery.id,
        deliveryState.RETRYING,
        new Date(now + 60000).toISOString(),
        'Circuit breaker open',
        {
          requireInFlight: true,
          expectedAttemptCount: delivery.attemptCount,
        }
      );
      return;
    }

    // Check rate limiter
    const rateLimitAllowed = await tryAcquire(endpoint.id, endpoint.rateLimitRps);
    if (!rateLimitAllowed) {
      logger.debug('Rate limiter blocked delivery', {
        deliveryId: delivery.id,
        endpointId: endpoint.id,
        rateLimitRps: endpoint.rateLimitRps,
      });
      // Release lease for later retry
      await deliveryRepository.releaseLease(
        delivery.id,
        deliveryState.RETRYING,
        new Date(now + 1000).toISOString(),
        'Rate limited',
        {
          requireInFlight: true,
          expectedAttemptCount: delivery.attemptCount,
        }
      );
      return;
    }

    // Execute webhook delivery
    const attempt = await attemptExecutor.execute(delivery, endpoint);

    // Handle outcome
    await handleOutcome(delivery, attempt.outcome, attempt, endpoint);

    totalProcessed++;
    const outcomeStr = attempt?.outcome?.value || attempt?.outcome || 'unknown';
    if (outcomeStr === 'SUCCESS') {
      successfulJobs++;
      // ── Prometheus: record successful delivery attempt ─────────────────────
      recordDeliveryAttempt({
        statusCode: attempt.statusCode,
        outcome: 'SUCCESS',
        latencyMs: attempt.latencyMs ?? 0,
      });
      recordDeliveryOutcome('SUCCESS');
    } else {
      failedJobs++;
      // ── Prometheus: record failed / retrying delivery attempt ──────────────
      recordDeliveryAttempt({
        statusCode: attempt.statusCode,
        outcome: outcomeStr,
        latencyMs: attempt.latencyMs ?? 0,
      });
      // Only record terminal DEAD outcome (not mid-retry RETRY state)
      if (outcomeStr === 'DEAD' || outcomeStr === 'ENDPOINT_GONE') {
        recordDeliveryOutcome('DEAD');
      }
    }
  } catch (error) {
    totalProcessed++;
    failedJobs++;
    // ── Prometheus: record hard-error attempt (no HTTP response) ──────────────
    recordDeliveryAttempt({ statusCode: null, outcome: 'error', latencyMs: 0 });
    logger.error('Error processing delivery', {
      deliveryId: delivery.id,
      endpointId: endpoint.id,
      error: error.message,
      stack: error.stack,
    });

    // Release lease on error
    await deliveryRepository.releaseLease(
      delivery.id,
      deliveryState.RETRYING,
      new Date(now + 5000).toISOString(),
      error.message,
      {
        requireInFlight: true,
        expectedAttemptCount: delivery.attemptCount,
      }
    );
  }
}

/**
 * Schedule a worker slot replenishment check.
 * Coalesces multiple immediate completions into a single check on the next tick.
 */
function scheduleReplenish() {
  if (replenishTimer || !isRunning || isPolling) return;
  replenishTimer = setImmediate(async () => {
    replenishTimer = null;
    if (isRunning && !isPolling && activeWorkers.size < currentConcurrency) {
      try {
        await poll();
      } catch (err) {
        logger.error('Error replenishing worker slots', { error: err.message });
      }
    }
  });
}

/**
 * Launch an individual delivery inside a tracked worker slot.
 * As soon as this worker finishes (success or failure), its slot is released
 * and continuous replenishment is triggered immediately.
 * @param {Object} delivery - Claimed delivery
 * @param {Object} endpoint - Target endpoint
 * @returns {Promise<void>}
 */
function executeWorkerTask(delivery, endpoint) {
  const taskPromise = (async () => {
    try {
      await processDelivery(delivery, endpoint);
    } catch (error) {
      logger.error('Delivery processing error', {
        deliveryId: delivery.id,
        endpointId: endpoint?.id,
        error: error.message,
      });
    } finally {
      activeWorkers.delete(delivery.id);
      // Immediately replenish available slot if dispatcher is running
      if (isRunning && activeWorkers.size < currentConcurrency) {
        scheduleReplenish();
      }
    }
  })();

  activeWorkers.set(delivery.id, {
    delivery,
    endpoint,
    startTime: Date.now(),
    promise: taskPromise,
  });

  return taskPromise;
}

/**
 * Poll for and process due deliveries up to available worker pool capacity.
 * Continuous slot allocation: only claims enough deliveries to fill open slots.
 * @returns {Promise<Array<Promise<void>>>}
 */
export async function poll() {
  if (isPolling) {
    logger.debug('Previous poll loop still active, skipping overlapping tick');
    return [];
  }

  const availableSlots = currentConcurrency - activeWorkers.size;
  if (availableSlots <= 0) {
    logger.debug('Worker pool saturated, skipping poll tick', {
      active: activeWorkers.size,
      concurrency: currentConcurrency,
    });
    return [];
  }

  isPolling = true;
  lastHeartbeat = new Date().toISOString();
  const roundPromises = [];

  try {
    // Promote due scheduled deliveries to PENDING
    try {
      if (typeof deliveryRepository.promoteDueScheduled === 'function') {
        await deliveryRepository.promoteDueScheduled(availableSlots);
      }
    } catch (schedErr) {
      logger.error('Error promoting scheduled deliveries', { error: schedErr.message });
    }

    // Discover candidate endpoints with due deliveries up to availableSlots
    const candidateEndpoints = await findDueEndpoints(availableSlots);

    if (!candidateEndpoints || candidateEndpoints.length === 0) {
      return [];
    }

    // Atomic batch claiming when supported by repository
    if (typeof deliveryRepository.claimBatch === 'function') {
      const endpointMap = new Map(candidateEndpoints.map((ep) => [ep.id, ep]));
      const candidateIds = candidateEndpoints.map((ep) => ep.id);
      const claimedDeliveries = await deliveryRepository.claimBatch(
        candidateIds,
        LEASE_DURATION_MS,
        { limit: availableSlots }
      );

      for (const delivery of claimedDeliveries) {
        if (activeWorkers.size >= currentConcurrency) {
          break;
        }

        if (activeWorkers.has(delivery.id)) {
          logger.warn('Delivery already active in worker pool, skipping redundant claim', {
            deliveryId: delivery.id,
          });
          continue;
        }

        const endpoint = endpointMap.get(delivery.endpointId);
        if (endpoint) {
          const taskPromise = executeWorkerTask(delivery, endpoint);
          roundPromises.push(taskPromise);
        }
      }
    } else {
      // Fallback for mock environments that only define claim()
      for (const endpoint of candidateEndpoints) {
        if (activeWorkers.size >= currentConcurrency) {
          break;
        }

        const delivery = await deliveryRepository.claim(endpoint.id, LEASE_DURATION_MS);

        if (delivery) {
          if (activeWorkers.has(delivery.id)) {
            logger.warn('Delivery already active in worker pool, skipping redundant claim', {
              deliveryId: delivery.id,
            });
            continue;
          }

          const taskPromise = executeWorkerTask(delivery, endpoint);
          roundPromises.push(taskPromise);
        }
      }
    }
  } catch (error) {
    logger.error('Error in poll loop', { error: error.message });
  } finally {
    isPolling = false;
  }

  // Await the deliveries launched in this tick so direct callers (tests, verify-e2e)
  // receive completion of this batch, while background tasks continuously replenish.
  await Promise.allSettled(roundPromises);
  return roundPromises;
}

/**
 * Start the continuous dispatcher worker loop.
 */
export function start() {
  if (isRunning) {
    logger.warn('Dispatcher already running');
    return;
  }

  isRunning = true;
  startedAt = Date.now();
  lastHeartbeat = new Date().toISOString();
  logger.info('Starting dispatcher continuous worker pool', {
    concurrency: currentConcurrency,
    pollIntervalMs: POLL_INTERVAL_MS,
  });

  // Periodic heartbeat / queue inspection timer
  pollTimer = setInterval(async () => {
    try {
      await poll();
    } catch (err) {
      logger.error('Unhandled error in dispatcher poll tick', { error: err.message });
    }
  }, POLL_INTERVAL_MS);

  // Periodic lease reaper timer
  reaperTimer = setInterval(async () => {
    try {
      const recovered = await recoverExpiredLeases();
      if (recovered > 0) {
        logger.info('Lease reaper recovered deliveries', { count: recovered });
      }
    } catch (error) {
      logger.error('Lease reaper error', { error: error.message });
    }
  }, LEASE_REAPER_INTERVAL_MS);

  // Initial poll
  poll().catch((err) => {
    logger.error('Error in initial dispatcher poll', { error: err.message });
  });
}

/**
 * Stop the dispatcher gracefully.
 * Clears timers, prevents new claims, and optionally awaits in-flight workers.
 * @param {Object} [options]
 * @param {number} [options.timeoutMs=5000] - Grace period for in-flight tasks
 * @returns {Promise<{ stopped: boolean, remainingWorkers: number }>}
 */
export async function stop(options = {}) {
  if (!isRunning) {
    logger.warn('Dispatcher not running');
    return { stopped: false, remainingWorkers: activeWorkers.size };
  }

  isRunning = false;
  isPolling = false;
  logger.info('Stopping dispatcher worker pool', { inFlight: activeWorkers.size });

  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }

  if (replenishTimer) {
    clearImmediate(replenishTimer);
    replenishTimer = null;
  }

  // Gracefully await active in-flight workers
  const timeoutMs = options?.timeoutMs ?? 5000;
  if (activeWorkers.size > 0 && timeoutMs > 0) {
    const activePromises = Array.from(activeWorkers.values()).map((w) => w.promise);
    await Promise.race([
      Promise.allSettled(activePromises),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  return { stopped: true, remainingWorkers: activeWorkers.size };
}

/**
 * Record a successful job completion (for external or test tracking).
 */
export function recordJobSuccess() {
  totalProcessed++;
  successfulJobs++;
}

/**
 * Record a failed job completion (for external or test tracking).
 */
export function recordJobFailure() {
  totalProcessed++;
  failedJobs++;
}

/**
 * Reset worker job counters (primarily for test isolation).
 */
export function resetWorkerStats() {
  successfulJobs = 0;
  failedJobs = 0;
  totalProcessed = 0;
}

/**
 * Detailed worker health and telemetry report.
 * Evaluates heartbeat age, active worker task leases, and processing throughput.
 * @returns {Object} Comprehensive worker health metrics
 */
export function getWorkerHealth() {
  const now = Date.now();
  const heartbeatAgeMs = lastHeartbeat ? Math.max(0, now - new Date(lastHeartbeat).getTime()) : null;
  const isStale = isRunning && heartbeatAgeMs !== null && heartbeatAgeMs > STALE_WORKER_THRESHOLD_MS;

  const staleWorkers = Array.from(activeWorkers.values())
    .filter((w) => now - w.startTime > LEASE_DURATION_MS)
    .map((w) => ({
      deliveryId: w.delivery.id,
      endpointId: w.endpoint?.id,
      elapsedMs: now - w.startTime,
      leaseDurationMs: LEASE_DURATION_MS,
    }));

  let status = 'stopped';
  if (isRunning) {
    status = (isStale || staleWorkers.length > 0) ? 'unhealthy' : 'healthy';
  }

  const uptimeMs = isRunning && startedAt ? Math.max(0, now - startedAt) : 0;

  return {
    status,
    isRunning,
    isStale,
    uptimeSeconds: Math.floor(uptimeMs / 1000),
    uptimeMs,
    startedAt: startedAt ? new Date(startedAt).toISOString() : null,
    lastHeartbeat,
    heartbeatAgeMs,
    concurrencyLimit: currentConcurrency,
    activeWorkers: isRunning ? currentConcurrency : 0,
    currentlyProcessing: activeWorkers.size,
    availableSlots: Math.max(0, currentConcurrency - activeWorkers.size),
    totalProcessed,
    successfulJobs,
    failedJobs,
    staleWorkersCount: staleWorkers.length,
    staleWorkers,
  };
}

/**
 * Get current worker telemetry and status.
 * @returns {Object} Genuine worker health telemetry
 */
export function getWorkerStatus() {
  const health = getWorkerHealth();
  return {
    ...health,
    isRunning: health.isRunning,
    lastHeartbeat: health.lastHeartbeat,
    activeWorkers: health.activeWorkers,
    currentlyProcessing: health.currentlyProcessing,
    availableSlots: health.availableSlots,
    concurrencyLimit: health.concurrencyLimit,
    status: health.status === 'healthy' ? 'up' : health.status === 'stopped' ? 'down' : 'degraded',
  };
}

export default {
  start,
  stop,
  poll,
  processDelivery,
  getWorkerStatus,
  getWorkerHealth,
  recordJobSuccess,
  recordJobFailure,
  resetWorkerStats,
  getConcurrency,
  setConcurrency,
  resetWorkerPool,
  getActiveWorkers,
  getCurrentlyProcessing,
  POLL_INTERVAL_MS,
  LEASE_REAPER_INTERVAL_MS,
  LEASE_DURATION_MS,
  WORKER_CONCURRENCY,
  STALE_WORKER_THRESHOLD_MS,
};
