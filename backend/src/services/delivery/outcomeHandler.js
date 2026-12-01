/**
 * OutcomeHandler - Handles delivery outcomes and state transitions.
 * Coordinates retry policy, circuit breaker updates, and persistence.
 */

import { deliveryState } from '../../domain/deliveryState.js';
import { deliveryOutcome } from '../../domain/deliveryOutcome.js';
import deliveryRepository from '../../repositories/jdbc/deliveryRepository.js';
import * as endpointRepoNs from '../../repositories/jdbc/endpointRepository.js';
import exponentialJitterRetryPolicy from '../resilience/exponentialJitterRetryPolicy.js';
import { resolveRetryPolicy } from '../resilience/retryPolicyFactory.js';
import thresholdCircuitBreaker from '../resilience/thresholdCircuitBreaker.js';
import clock from '../../utils/clock.js';
import logger from '../../utils/logger.js';

/**
 * Update circuit state via recordResult and saveCircuit, or release DB probe lock
 * if a HALF_OPEN probe yields no state change (e.g. RATE_LIMITED / ENDPOINT_GONE).
 */
async function persistCircuitOutcome(endpoint, outcome, now) {
  const circuitUpdate = await thresholdCircuitBreaker.recordResult(
    endpoint.id,
    outcome,
    endpoint,
    now
  );
  if (circuitUpdate) {
    await endpointRepoNs.saveCircuit(endpoint.id, circuitUpdate);
  } else if (
    (endpoint?.circuitState?.toString() || endpoint?.circuitState) === 'HALF_OPEN' &&
    typeof endpointRepoNs.releaseCircuitProbe === 'function'
  ) {
    await endpointRepoNs.releaseCircuitProbe(
      endpoint.id,
      endpoint.circuitUntil ?? null,
      new Date(now).toISOString()
    );
  }
}

/**
 * Handle delivery outcome and update state.
 * @param {Object} delivery - Delivery object
 * @param {Object} outcome - Delivery outcome
 * @param {Object} attempt - Delivery attempt details
 * @param {Object} endpoint - Endpoint object (for circuit breaker)
 * @param {Object} retryPolicy - Retry policy instance (optional)
 * @param {Object} timeSource - Clock instance (optional)
 * @returns {Promise<Object>} Updated delivery
 */
export async function handleOutcome(
  delivery,
  outcome,
  attempt,
  endpoint,
  retryPolicy = null,
  timeSource = clock.system
) {
  const policy =
    retryPolicy && retryPolicy !== exponentialJitterRetryPolicy
      ? retryPolicy
      : endpoint
        ? resolveRetryPolicy(endpoint)
        : retryPolicy || exponentialJitterRetryPolicy;

  const now = timeSource.now();
  const attemptCount = delivery.attemptCount + 1;

  // Record the attempt
  await deliveryRepository.recordAttempt({
    deliveryId: delivery.id,
    attemptNo: attemptCount,
    startedAt: attempt.startedAt,
    statusCode: attempt.statusCode,
    latencyMs: attempt.latencyMs,
    error: attempt.error,
    responseBody: attempt.responseBody ?? attempt.response_body ?? null,
    responseHeaders: attempt.responseHeaders ?? attempt.response_headers ?? null,
    requestHeaders: attempt.requestHeaders ?? attempt.request_headers ?? null,
  });

  const outcomeStr = outcome?.toString() || outcome;

  // Handle based on outcome: atomically update state, attempt count, and validate lease
  if (outcome === deliveryOutcome.SUCCESS || outcomeStr === 'SUCCESS') {
    // Mark as SUCCEEDED with atomic attempt increment, stale worker protection, and attempt-level fencing
    const updated = await deliveryRepository.markTerminal(
      delivery.id,
      deliveryState.SUCCEEDED,
      {
        incrementAttempt: true,
        requireInFlight: true,
        expectedAttemptCount: delivery.attemptCount,
      }
    );

    if (!updated) {
      logger.warn('Stale worker attempt rejected: delivery is no longer IN_FLIGHT or lease expired', {
        deliveryId: delivery.id,
        endpointId: endpoint.id,
        attemptCount,
      });
      return null;
    }
    
    // Update circuit breaker on success
    await persistCircuitOutcome(endpoint, outcome, now);

    logger.info('Delivery succeeded', {
      deliveryId: delivery.id,
      endpointId: endpoint.id,
      attemptCount,
    });

    return updated;
  }

  if (outcome === deliveryOutcome.ENDPOINT_GONE || outcomeStr === 'ENDPOINT_GONE') {
    // Mark as DEAD (permanent failure) with atomic attempt increment, stale worker protection, and attempt-level fencing
    const updated = await deliveryRepository.markTerminal(
      delivery.id,
      deliveryState.DEAD,
      {
        incrementAttempt: true,
        requireInFlight: true,
        expectedAttemptCount: delivery.attemptCount,
      }
    );

    if (!updated) {
      logger.warn('Stale worker attempt rejected: delivery is no longer IN_FLIGHT or lease expired', {
        deliveryId: delivery.id,
        endpointId: endpoint.id,
        attemptCount,
      });
      return null;
    }
    
    // Update circuit breaker
    await persistCircuitOutcome(endpoint, outcome, now);

    logger.warn('Delivery marked DEAD (endpoint gone)', {
      deliveryId: delivery.id,
      endpointId: endpoint.id,
      attemptCount,
    });

    return updated;
  }

  // Retryable outcomes: RETRY, RATE_LIMITED, RETRY_LIMITED
  const delay = await policy.nextDelay(attemptCount, outcome);

  if (delay === null) {
    // No more retries - mark as DEAD with atomic attempt increment, stale worker protection, and attempt-level fencing
    const updated = await deliveryRepository.markTerminal(
      delivery.id,
      deliveryState.DEAD,
      {
        incrementAttempt: true,
        requireInFlight: true,
        expectedAttemptCount: delivery.attemptCount,
      }
    );

    if (!updated) {
      logger.warn('Stale worker attempt rejected: delivery is no longer IN_FLIGHT or lease expired', {
        deliveryId: delivery.id,
        endpointId: endpoint.id,
        attemptCount,
      });
      return null;
    }
    
    // Update circuit breaker
    await persistCircuitOutcome(endpoint, outcome, now);

    logger.warn('Delivery marked DEAD (retry limit exceeded)', {
      deliveryId: delivery.id,
      endpointId: endpoint.id,
      attemptCount,
      outcome: outcome.toString(),
    });

    return updated;
  }

  // Schedule retry with atomic attempt increment, stale worker protection, and attempt-level fencing
  const nextAttemptAt = new Date(now + delay).toISOString();
  const updated = await deliveryRepository.releaseLease(
    delivery.id,
    deliveryState.RETRYING,
    nextAttemptAt,
    attempt.error || 'Retryable failure',
    {
      incrementAttempt: true,
      requireInFlight: true,
      expectedAttemptCount: delivery.attemptCount,
    }
  );

  if (!updated) {
    logger.warn('Stale worker attempt rejected: delivery is no longer IN_FLIGHT or lease expired', {
      deliveryId: delivery.id,
      endpointId: endpoint.id,
      attemptCount,
    });
    return null;
  }

  // Update circuit breaker
  await persistCircuitOutcome(endpoint, outcome, now);

  logger.info('Delivery scheduled for retry', {
    deliveryId: delivery.id,
    endpointId: endpoint.id,
    attemptCount,
    outcome: outcome.toString(),
    delay,
    nextAttemptAt,
  });

  return updated;
}

export default {
  handleOutcome,
};
