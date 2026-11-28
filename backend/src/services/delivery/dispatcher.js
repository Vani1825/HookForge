/**
 * Dispatcher - Worker loop for processing webhook deliveries.
 * Polls for due deliveries, checks resilience guards, executes webhooks, and handles outcomes.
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

export const LEASE_DURATION_MS = config?.dispatcher?.leaseMarginMs ?? 30000;
export const POLL_INTERVAL_MS = config?.dispatcher?.pollIntervalMs ?? 1000;
export const LEASE_REAPER_INTERVAL_MS = config?.dispatcher?.reaperIntervalMs ?? 60000;
export const WORKER_CONCURRENCY = config?.dispatcher?.workerConcurrency ?? 50;

let isRunning = false;
let isPolling = false;
let pollTimer = null;
let reaperTimer = null;
let lastHeartbeat = null;
let currentlyProcessing = 0;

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
        circuitState: endpoint.circuitState.toString(),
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
  } catch (error) {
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
 * Poll for and process due deliveries.
 * Uses queue-driven candidate discovery to discover only endpoints with due deliveries.
 * Avoids blind tenant/endpoint iteration and avoids opening database transactions when idle.
 */
export async function poll() {
  if (isPolling) {
    logger.debug('Previous poll loop still active, skipping overlapping tick');
    return;
  }
  isPolling = true;
  lastHeartbeat = new Date().toISOString();
  const promises = [];
  try {
    // Promote due scheduled deliveries to PENDING
    try {
      if (typeof deliveryRepository.promoteDueScheduled === 'function') {
        await deliveryRepository.promoteDueScheduled(WORKER_CONCURRENCY);
      }
    } catch (schedErr) {
      logger.error('Error promoting scheduled deliveries', { error: schedErr.message });
    }

    const candidateEndpoints = await findDueEndpoints(WORKER_CONCURRENCY);

    if (!candidateEndpoints || candidateEndpoints.length === 0) {
      currentlyProcessing = 0;
      return;
    }

    for (const endpoint of candidateEndpoints) {
      const delivery = await deliveryRepository.claim(endpoint.id, LEASE_DURATION_MS);

      if (delivery) {
        promises.push(
          processDelivery(delivery, endpoint).catch((error) => {
            logger.error('Delivery processing error', {
              deliveryId: delivery.id,
              error: error.message,
            });
          })
        );

        if (promises.length >= WORKER_CONCURRENCY) {
          break;
        }
      }
    }

    currentlyProcessing = promises.length;
    await Promise.all(promises);
  } catch (error) {
    logger.error('Error in poll loop', { error: error.message });
  } finally {
    isPolling = false;
    currentlyProcessing = 0;
  }
}

/**
 * Start the dispatcher.
 */
export function start() {
  if (isRunning) {
    logger.warn('Dispatcher already running');
    return;
  }

  isRunning = true;
  lastHeartbeat = new Date().toISOString();
  logger.info('Starting dispatcher');

  // Start poll loop
  pollTimer = setInterval(poll, POLL_INTERVAL_MS);

  // Start lease reaper loop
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
  poll();
}

/**
 * Stop the dispatcher.
 */
export function stop() {
  if (!isRunning) {
    logger.warn('Dispatcher not running');
    return;
  }

  isRunning = false;
  isPolling = false;
  currentlyProcessing = 0;
  logger.info('Stopping dispatcher');

  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
}

/**
 * Get current worker telemetry and status.
 * @returns {Object} Genuine worker health telemetry
 */
export function getWorkerStatus() {
  return {
    isRunning,
    lastHeartbeat,
    activeWorkers: isRunning ? WORKER_CONCURRENCY : 0,
    currentlyProcessing,
  };
}

export default {
  start,
  stop,
  poll,
  processDelivery,
  getWorkerStatus,
  POLL_INTERVAL_MS,
  LEASE_REAPER_INTERVAL_MS,
  LEASE_DURATION_MS,
  WORKER_CONCURRENCY,
};
