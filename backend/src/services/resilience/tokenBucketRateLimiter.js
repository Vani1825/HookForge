/**
 * TokenBucketRateLimiter - Per-endpoint in-memory token bucket rate limiter.
 * Single-node limitation (documented - multi-node would need shared limiter).
 */

import clock from '../../utils/clock.js';

const TOKEN_SCALE = 1_000_000_000n; // 1 token = 1e9 nano-tokens
const RATE_MICRO_SCALE = 1_000_000; // permitsPerSecond scaled to micro-permits/sec
const buckets = new Map(); // endpointId -> { tokens, lastRefillNanos }

/**
 * Check if request is allowed based on rate limit.
 * Uses fixed-point nano-token arithmetic so fractional refill progress and
 * sub-integer rates (e.g. 0.5 req/s) accumulate accurately across rapid calls.
 * @param {string} endpointId - Endpoint UUID
 * @param {number} permitsPerSecond - Rate limit in requests per second
 * @param {Object} timeSource - Clock instance (defaults to system)
 * @returns {Promise<boolean>} True if request is allowed
 */
export async function tryAcquire(endpointId, permitsPerSecond, timeSource = clock.system) {
  if (typeof permitsPerSecond !== 'number' || !Number.isFinite(permitsPerSecond) || permitsPerSecond <= 0) {
    return false;
  }

  const nowMs = timeSource?.now?.();
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    return false;
  }

  const nowNanos = BigInt(Math.trunc(nowMs)) * 1_000_000n;
  const scaledRateMicros = BigInt(Math.max(1, Math.round(permitsPerSecond * RATE_MICRO_SCALE)));
  const rateNanoTokens = scaledRateMicros * 1000n; // permitsPerSecond * TOKEN_SCALE
  const capacity = rateNanoTokens >= TOKEN_SCALE ? rateNanoTokens : TOKEN_SCALE;

  const bucket = buckets.get(endpointId);

  if (!bucket) {
    // Initialize with capacity = max(1, permitsPerSecond) tokens and consume 1 immediately
    buckets.set(endpointId, {
      tokens: capacity - TOKEN_SCALE,
      lastRefillNanos: nowNanos,
    });
    return true;
  }

  // Refill tokens based on non-negative elapsed time (ignore backwards clock skew)
  if (nowNanos > bucket.lastRefillNanos) {
    const elapsedNanos = nowNanos - bucket.lastRefillNanos;
    // (elapsedNanos * permitsPerSecond * TOKEN_SCALE) / 1e9 = (elapsedNanos * scaledRateMicros) / 1e6
    const addedNanoTokens = (elapsedNanos * scaledRateMicros) / 1_000_000n;
    bucket.tokens += addedNanoTokens;
    if (bucket.tokens > capacity) {
      bucket.tokens = capacity;
    }
    bucket.lastRefillNanos = nowNanos;
  } else if (bucket.tokens > capacity) {
    bucket.tokens = capacity;
  }

  // Acquire one whole token while retaining any remaining fractional balance
  if (bucket.tokens >= TOKEN_SCALE) {
    bucket.tokens -= TOKEN_SCALE;
    return true;
  }

  return false;
}

/**
 * Clear all buckets (useful for tests)
 */
export function clear() {
  buckets.clear();
}

export default {
  tryAcquire,
  clear,
};
