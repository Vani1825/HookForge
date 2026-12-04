/**
 * Shared in-memory context and probe coordination helpers for ThresholdCircuitBreaker
 * and EndpointRepository so circuit updates carry origin metadata without altering
 * plain-object return shapes expected by existing unit tests.
 */

const circuitUpdateContexts = new WeakMap();

/**
 * Attach non-enumerable transition context for an update object produced by recordResult.
 * @param {Object} update
 * @param {Object} context
 */
export function registerCircuitUpdateContext(update, context) {
  if (update && typeof update === 'object') {
    circuitUpdateContexts.set(update, context);
  }
}

/**
 * Retrieve and remove transition context associated with an update object.
 * @param {Object} update
 * @returns {Object|null}
 */
export function consumeCircuitUpdateContext(update) {
  if (!update || typeof update !== 'object') {
    return null;
  }
  const ctx = circuitUpdateContexts.get(update) || null;
  circuitUpdateContexts.delete(update);
  return ctx;
}

/**
 * Claim a PostgreSQL HALF_OPEN recovery probe atomically when transitioning out of
 * expired OPEN or stale HALF_OPEN state. Returns `{ allowed, endpoint, heldProbe }`.
 */
export async function claimRecoveryProbeIfNeeded(endpoint, now, leaseDurationMs, endpointRepoModule, circuitBreakerModule) {
  const stateStr = endpoint?.circuitState?.toString() || endpoint?.circuitState;
  if (stateStr !== 'OPEN' && stateStr !== 'HALF_OPEN') {
    return { allowed: true, endpoint, heldProbe: false };
  }

  if (typeof endpointRepoModule?.claimCircuitProbe !== 'function') {
    return { allowed: true, endpoint, heldProbe: true };
  }

  const claimedEndpoint = await endpointRepoModule.claimCircuitProbe(
    endpoint.id,
    now,
    leaseDurationMs
  );

  if (!claimedEndpoint) {
    // Another instance already owns the active probe (or re-opened the circuit).
    circuitBreakerModule?.releaseProbe?.(endpoint.id);
    return { allowed: false, endpoint, heldProbe: false };
  }

  return { allowed: true, endpoint: claimedEndpoint, heldProbe: true };
}

/**
 * Release both local and PostgreSQL probe locks safely on cancellation or error.
 */
export async function releaseRecoveryProbeSafely(
  endpoint,
  heldProbe,
  circuitBreakerModule,
  endpointRepoModule,
  logger,
  nowIso = new Date().toISOString()
) {
  if (!heldProbe || !endpoint?.id) {
    return;
  }

  circuitBreakerModule?.releaseProbe?.(endpoint.id);

  if (typeof endpointRepoModule?.releaseCircuitProbe === 'function') {
    try {
      await endpointRepoModule.releaseCircuitProbe(
        endpoint.id,
        endpoint.circuitUntil ?? null,
        nowIso
      );
    } catch (err) {
      logger?.warn?.('Failed to release circuit probe lease cleanly', {
        endpointId: endpoint.id,
        error: err.message,
      });
    }
  }
}
