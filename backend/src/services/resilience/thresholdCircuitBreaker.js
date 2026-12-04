/**
 * ThresholdCircuitBreaker - Circuit breaker with failure threshold and timeout.
 * States: CLOSED (normal), OPEN (blocked), HALF_OPEN (probing).
 */

import { circuitState } from '../../domain/circuitState.js';
import { deliveryOutcome } from '../../domain/deliveryOutcome.js';
import config from '../../config/index.js';
import { registerCircuitUpdateContext } from './circuitContextStore.js';

const FAILURE_THRESHOLD = config?.circuit?.failureThreshold ?? 5;
const OPEN_DURATION_MS = config?.circuit?.openDurationMs ?? 60000; // 1 minute
const PROBE_LEASE_MS = config?.dispatcher?.leaseMarginMs ?? 30000;

// Local in-memory probe lease tracking: endpointId -> { expiresAt }
const activeProbes = new Map();

/**
 * Release any local in-memory HALF_OPEN probe lock held for an endpoint.
 * Safe to call multiple times or when no probe is active.
 * @param {string} endpointId
 */
export function releaseProbe(endpointId) {
  if (endpointId) {
    activeProbes.delete(endpointId);
  }
}

/**
 * Clear all tracked probe locks (primarily for test isolation).
 */
export function clear() {
  activeProbes.clear();
}

/**
 * Should attempt delivery based on circuit state.
 * Enforces single concurrent recovery probe when OPEN expires or in HALF_OPEN.
 * @param {string} endpointId - Endpoint UUID
 * @param {Object} endpoint - Endpoint object with circuit state
 * @param {number} now - Current timestamp in milliseconds
 * @returns {Promise<boolean>} True if delivery should be attempted
 */
export async function shouldAttempt(endpointId, endpoint, now) {
  const probeTime = Number.isFinite(now) ? now : Date.now();
  const activeProbe = activeProbes.get(endpointId);
  if (activeProbe && activeProbe.expiresAt <= probeTime) {
    activeProbes.delete(endpointId);
  }

  const currentCircuitState = endpoint?.circuitState?.toString() || endpoint?.circuitState;
  const circuitUntil = endpoint?.circuitUntil;
  const circuitUntilMs = circuitUntil ? new Date(circuitUntil).getTime() : null;

  if (currentCircuitState === 'CLOSED') {
    return true;
  }

  if (currentCircuitState === 'OPEN') {
    // Check if circuit open window has expired to transition to HALF_OPEN probe
    if (!circuitUntilMs || probeTime >= circuitUntilMs) {
      if (activeProbes.has(endpointId)) {
        return false; // Another local probe is already active
      }
      activeProbes.set(endpointId, { expiresAt: probeTime + PROBE_LEASE_MS });
      return true;
    }
    return false; // Still open
  }

  if (currentCircuitState === 'HALF_OPEN') {
    // Future circuit_until indicates an unexpired HALF_OPEN probe lease held elsewhere
    if (circuitUntilMs && probeTime < circuitUntilMs) {
      return false;
    }
    if (activeProbes.has(endpointId)) {
      return false;
    }
    activeProbes.set(endpointId, { expiresAt: probeTime + PROBE_LEASE_MS });
    return true;
  }

  return false;
}

/**
 * Record delivery result and update circuit state.
 * Always releases any local probe lock held for this endpoint.
 * @param {string} endpointId - Endpoint UUID
 * @param {Object} outcome - Delivery outcome
 * @param {Object} endpoint - Current endpoint state
 * @param {number} now - Current timestamp in milliseconds
 * @returns {Promise<Object|null>} Circuit state update or null if no change
 */
export async function recordResult(endpointId, outcome, endpoint, now) {
  // Always release any active local probe lock once execution concludes
  activeProbes.delete(endpointId);

  const eventTime = Number.isFinite(now) ? now : Date.now();
  const currentFailures = endpoint?.consecutiveFailures || 0;
  const currentCircuitState = endpoint?.circuitState?.toString() || endpoint?.circuitState;
  const expectedCircuitUntil = endpoint?.circuitUntil ?? null;
  const outcomeStr = outcome?.toString() || outcome;
  const isFailure = outcome && typeof outcome.countsAsEndpointFailure === 'function'
    ? outcome.countsAsEndpointFailure()
    : outcomeStr === 'RETRY';

  if (outcome === deliveryOutcome.SUCCESS || outcomeStr === 'SUCCESS') {
    // Success: reset to CLOSED, failures = 0
    const update = {
      circuitState: circuitState.CLOSED,
      circuitUntil: null,
      consecutiveFailures: 0,
    };
    registerCircuitUpdateContext(update, {
      previousState: currentCircuitState || null,
      expectedCircuitUntil,
      isFailure: false,
      failureThreshold: FAILURE_THRESHOLD,
      openDurationMs: OPEN_DURATION_MS,
      now: eventTime,
    });
    return update;
  }

  if (isFailure) {
    // Failure: increment failures
    const newFailures = currentFailures + 1;
    // If HALF_OPEN or failures >= threshold -> OPEN
    const update =
      currentCircuitState === 'HALF_OPEN' || newFailures >= FAILURE_THRESHOLD
        ? {
            circuitState: circuitState.OPEN,
            circuitUntil: new Date(eventTime + OPEN_DURATION_MS).toISOString(),
            consecutiveFailures: newFailures,
          }
        : {
            circuitState: circuitState.CLOSED,
            circuitUntil: null,
            consecutiveFailures: newFailures,
          };

    registerCircuitUpdateContext(update, {
      previousState: currentCircuitState || null,
      expectedCircuitUntil,
      isFailure: true,
      failureThreshold: FAILURE_THRESHOLD,
      openDurationMs: OPEN_DURATION_MS,
      now: eventTime,
    });
    return update;
  }

  // Non-failure outcome (RATE_LIMITED, RETRY_LIMITED, ENDPOINT_GONE): no circuit change
  return null;
}

export default {
  shouldAttempt,
  recordResult,
  releaseProbe,
  clear,
};
