/**
 * OutcomeHandler - Handles delivery outcomes and state transitions.
 * Coordinates retry policy, circuit breaker updates, and persistence.
 */

import { deliveryState } from '../../domain/deliveryState.js';
import { deliveryOutcome } from '../../domain/deliveryOutcome.js';
import { transaction } from '../../config/database.js';
import deliveryRepository from '../../repositories/jdbc/deliveryRepository.js';
import * as endpointRepoNs from '../../repositories/jdbc/endpointRepository.js';
import exponentialJitterRetryPolicy from '../resilience/exponentialJitterRetryPolicy.js';
import { resolveRetryPolicy } from '../resilience/retryPolicyFactory.js';
import thresholdCircuitBreaker from '../resilience/thresholdCircuitBreaker.js';
import clock from '../../utils/clock.js';
import logger from '../../utils/logger.js';
import config from '../../config/index.js';

/**
 * Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into delay milliseconds.
 * @param {Object|null|undefined} responseHeaders
 * @param {number} nowMs
 * @returns {number|null}
 */
export function parseRetryAfterMs(responseHeaders, nowMs = Date.now()) {
  if (!responseHeaders || typeof responseHeaders !== 'object') {
    return null;
  }

  let rawValue = null;
  for (const [k, v] of Object.entries(responseHeaders)) {
    if (String(k).toLowerCase() === 'retry-after') {
      rawValue = Array.isArray(v) ? v[0] : v;
      break;
    }
  }

  if (rawValue === null || rawValue === undefined) {
    return null;
  }

  const trimmed = String(rawValue).trim();
  if (!trimmed) {
    return null;
  }

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : null;
  }

  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    return Math.max(0, parsedDateMs - nowMs);
  }

  return null;
}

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
  const outcomeStr = outcome?.toString() || outcome;

  const attemptRecord = {
    deliveryId: delivery.id,
    attemptNo: attemptCount,
    startedAt: attempt.startedAt,
    statusCode: attempt.statusCode,
    latencyMs: attempt.latencyMs,
    error: attempt.error,
    responseBody: attempt.responseBody ?? attempt.response_body ?? null,
    responseHeaders: attempt.responseHeaders ?? attempt.response_headers ?? null,
    requestHeaders: attempt.requestHeaders ?? attempt.request_headers ?? null,
  };

  const persistFencedOutcome = async (applyTransitionFn, { deactivateEndpoint = false } = {}) => {
    const runTx = typeof transaction === 'function' ? transaction : (fn) => fn(null);
    return await runTx(async (txClient) => {
      const updated = await applyTransitionFn(txClient);
      if (!updated) {
        return null;
      }

      if (txClient) {
        await deliveryRepository.recordAttempt(attemptRecord, txClient);
      } else {
        await deliveryRepository.recordAttempt(attemptRecord);
      }

      if (deactivateEndpoint && typeof endpointRepoNs.deactivate === 'function') {
        if (txClient) {
          await endpointRepoNs.deactivate(endpoint.id, txClient);
        } else {
          await endpointRepoNs.deactivate(endpoint.id);
        }
      }

      return updated;
    });
  };

  const withTxClientOption = (opts, txClient) => (txClient ? { ...opts, client: txClient } : opts);

  // Handle based on outcome: atomically update state + validate lease BEFORE recording attempt
  if (outcome === deliveryOutcome.SUCCESS || outcomeStr === 'SUCCESS') {
    const updated = await persistFencedOutcome((txClient) =>
      deliveryRepository.markTerminal(
        delivery.id,
        deliveryState.SUCCEEDED,
        withTxClientOption(
          {
            incrementAttempt: true,
            requireInFlight: true,
            expectedAttemptCount: delivery.attemptCount,
          },
          txClient
        )
      )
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
    // Mark DEAD + deactivate endpoint + invalidate cache ONLY when lease fencing succeeds
    const updated = await persistFencedOutcome(
      (txClient) =>
        deliveryRepository.markTerminal(
          delivery.id,
          deliveryState.DEAD,
          withTxClientOption(
            {
              incrementAttempt: true,
              requireInFlight: true,
              expectedAttemptCount: delivery.attemptCount,
            },
            txClient
          )
        ),
      { deactivateEndpoint: true }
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

    logger.warn('Delivery marked DEAD and endpoint deactivated (HTTP 410 endpoint gone)', {
      deliveryId: delivery.id,
      endpointId: endpoint.id,
      attemptCount,
    });

    return updated;
  }

  // Retryable outcomes: RETRY, RATE_LIMITED, RETRY_LIMITED
  const policyDelay = await policy.nextDelay(attemptCount, outcome);
  let delay = policyDelay;

  if (
    delay !== null &&
    (outcome === deliveryOutcome.RATE_LIMITED || outcomeStr === 'RATE_LIMITED')
  ) {
    const retryAfterMs = parseRetryAfterMs(
      attempt?.responseHeaders ?? attempt?.response_headers,
      now
    );
    if (retryAfterMs !== null) {
      const configuredMaxDelayMs =
        endpoint?.retryMaxDelayMs ?? config?.retry?.maxDelayMs ?? 3600000;
      const capMs = Math.max(delay, configuredMaxDelayMs);
      delay = Math.max(delay, Math.min(retryAfterMs, capMs));
    }
  }

  if (delay === null) {
    const updated = await persistFencedOutcome((txClient) =>
      deliveryRepository.markTerminal(
        delivery.id,
        deliveryState.DEAD,
        withTxClientOption(
          {
            incrementAttempt: true,
            requireInFlight: true,
            expectedAttemptCount: delivery.attemptCount,
          },
          txClient
        )
      )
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
  const updated = await persistFencedOutcome((txClient) =>
    deliveryRepository.releaseLease(
      delivery.id,
      deliveryState.RETRYING,
      nextAttemptAt,
      attempt.error || 'Retryable failure',
      withTxClientOption(
        {
          incrementAttempt: true,
          requireInFlight: true,
          expectedAttemptCount: delivery.attemptCount,
        },
        txClient
      )
    )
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
