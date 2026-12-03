/**
 * TokenBucketRateLimiter - Distributed per-endpoint token bucket rate limiter.
 *
 * Coordinates permits globally across all backend replicas using an atomic
 * single-key Redis Lua token-bucket script (`tb:{endpointId}` with auto-TTL),
 * preserving fixed-point fractional accumulation (sub-integer rates like 0.5 RPS
 * and burst capacity `max(1, permitsPerSecond)`).
 *
 * Outage / degraded fallback:
 * - Falls back to a bounded LRU local token-bucket map (`MAX_LOCAL_BUCKETS`) so
 *   idle endpoints never leak heap memory.
 * - During Redis outages in production (`NODE_ENV=production && REDIS_ENABLED=true`),
 *   scales local fallback quota by `1 / deliveryOutageDivisor` (default 2) so replicas
 *   do not multiply delivery bursts against customer webhook endpoints.
 */

import clock from '../../utils/clock.js';
import config from '../../config/index.js';
import {
  getRedisClient,
  isRedisCommandReady,
  recordRedisFailure,
  recordRedisSuccess,
  sanitizeRedisErrorMessage,
} from '../../config/redis.js';
import { recordRateLimitRejection } from '../../metrics/deliveryMetrics.js';
import logger from '../../utils/logger.js';

const TOKEN_SCALE = 1_000_000_000n; // 1 token = 1e9 nano-tokens
const RATE_MICRO_SCALE = 1_000_000; // permitsPerSecond scaled to micro-permits/sec
export const MAX_LOCAL_BUCKETS = 10000;

const LOCAL_SCALE_NUM = 1_000_000_000;

// Cluster-safe single-key atomic token bucket in Redis (Hash fields: tokens, lastRefillMs)
const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local rateMicros = tonumber(ARGV[2])
local capacity = tonumber(ARGV[3])
local tokenScale = tonumber(ARGV[4])
local ttlMs = tonumber(ARGV[5])

local data = redis.call('HMGET', key, 'tokens', 'lastRefillMs')
local rawTokens = data[1]
local rawLastMs = data[2]

if not rawTokens or not rawLastMs then
  local remaining = capacity - tokenScale
  redis.call('HSET', key, 'tokens', tostring(remaining), 'lastRefillMs', tostring(nowMs))
  redis.call('PEXPIRE', key, ttlMs)
  return 1
end

local tokens = tonumber(rawTokens)
local lastRefillMs = tonumber(rawLastMs)

if nowMs > lastRefillMs then
  local elapsedMs = nowMs - lastRefillMs
  local maxUsefulElapsedMs = math.ceil(capacity / rateMicros) + 1000
  if elapsedMs >= maxUsefulElapsedMs then
    tokens = capacity
  else
    local added = math.floor(elapsedMs * rateMicros)
    tokens = math.min(capacity, tokens + added)
  end
  lastRefillMs = nowMs
elseif tokens > capacity then
  tokens = capacity
end

if tokens >= tokenScale then
  tokens = tokens - tokenScale
  redis.call('HSET', key, 'tokens', tostring(tokens), 'lastRefillMs', tostring(lastRefillMs))
  redis.call('PEXPIRE', key, ttlMs)
  return 1
end

redis.call('HSET', key, 'tokens', tostring(tokens), 'lastRefillMs', tostring(lastRefillMs))
redis.call('PEXPIRE', key, ttlMs)
return 0
`;

// Bounded LRU fallback map: endpointId -> { tokens, lastRefillNanos, lastAccessMs }
const buckets = new Map();
const trackedRedisBucketKeys = new Set();
let customRedisProvider = null;

function toRedisKey(endpointId) {
  return `tb:{${endpointId}}`;
}

function getBucketRedisClient() {
  if (typeof customRedisProvider === 'function') {
    return customRedisProvider();
  }
  if (customRedisProvider !== null) {
    return customRedisProvider;
  }
  return getRedisClient();
}

export function setTokenBucketRedisClientForTesting(provider) {
  customRedisProvider = provider;
}

function setBoundedLocalBucket(endpointId, entry) {
  if (buckets.has(endpointId)) {
    buckets.delete(endpointId);
  } else if (buckets.size >= MAX_LOCAL_BUCKETS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey !== undefined) {
      buckets.delete(oldestKey);
    }
  }
  buckets.set(endpointId, entry);
}

function tryAcquireLocal(endpointId, permitsPerSecond, nowMs) {
  const nowNanos = BigInt(Math.trunc(nowMs)) * 1_000_000n;
  const scaledRateMicros = BigInt(Math.max(1, Math.round(permitsPerSecond * RATE_MICRO_SCALE)));
  const rateNanoTokens = scaledRateMicros * 1000n;
  const capacity = rateNanoTokens >= TOKEN_SCALE ? rateNanoTokens : TOKEN_SCALE;

  const bucket = buckets.get(endpointId);

  if (!bucket) {
    setBoundedLocalBucket(endpointId, {
      tokens: capacity - TOKEN_SCALE,
      lastRefillNanos: nowNanos,
      lastAccessMs: nowMs,
    });
    return true;
  }

  // Touch LRU position
  buckets.delete(endpointId);
  bucket.lastAccessMs = nowMs;

  if (nowNanos > bucket.lastRefillNanos) {
    const elapsedNanos = nowNanos - bucket.lastRefillNanos;
    const addedNanoTokens = (elapsedNanos * scaledRateMicros) / 1_000_000n;
    bucket.tokens += addedNanoTokens;
    if (bucket.tokens > capacity) {
      bucket.tokens = capacity;
    }
    bucket.lastRefillNanos = nowNanos;
  } else if (bucket.tokens > capacity) {
    bucket.tokens = capacity;
  }

  let allowed = false;
  if (bucket.tokens >= TOKEN_SCALE) {
    bucket.tokens -= TOKEN_SCALE;
    allowed = true;
  }

  buckets.set(endpointId, bucket);
  return allowed;
}

function computeFallbackRate(permitsPerSecond) {
  if (config.nodeEnv === 'production' && config.redis?.enabled) {
    const divisor = Math.max(1, config?.dispatcher?.deliveryOutageDivisor ?? 2);
    return Math.max(0.01, permitsPerSecond / divisor);
  }
  return permitsPerSecond;
}

/**
 * Check if request is allowed based on shared Redis token bucket rate limit
 * (falling back cleanly to bounded local LRU buckets when Redis is unavailable).
 *
 * @param {string} endpointId - Endpoint UUID
 * @param {number} permitsPerSecond - Rate limit in requests per second
 * @param {Object} timeSource - Clock instance (defaults to system)
 * @returns {Promise<boolean>} True if request is allowed
 */
export async function tryAcquire(endpointId, permitsPerSecond, timeSource = clock.system) {
  if (!endpointId || typeof permitsPerSecond !== 'number' || !Number.isFinite(permitsPerSecond) || permitsPerSecond <= 0) {
    return false;
  }

  const nowMs = timeSource?.now?.();
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    return false;
  }

  const client = getBucketRedisClient();
  if (client && typeof client.eval === 'function' && isRedisCommandReady(client)) {
    const rateMicros = Math.max(1, Math.round(permitsPerSecond * RATE_MICRO_SCALE));
    const capacityNum = Math.max(
      LOCAL_SCALE_NUM,
      Math.round(permitsPerSecond * LOCAL_SCALE_NUM)
    );
    const refillWindowMs = Math.ceil((capacityNum / rateMicros) * 4);
    const ttlMs = Math.max(60000, Math.min(3600000, refillWindowMs));
    const redisKey = toRedisKey(endpointId);

    try {
      const allowedNum = await client.eval(
        TOKEN_BUCKET_LUA,
        1,
        redisKey,
        Math.trunc(nowMs),
        rateMicros,
        capacityNum,
        LOCAL_SCALE_NUM,
        ttlMs
      );
      trackedRedisBucketKeys.add(redisKey);
      if (customRedisProvider === null) {
        recordRedisSuccess();
      }
      const allowed = Number(allowedNum) === 1;
      if (!allowed) {
        recordRateLimitRejection('endpoint');
      }
      return allowed;
    } catch (err) {
      if (customRedisProvider === null) {
        recordRedisFailure(err);
      }
      logger.warn('Redis token bucket error; using bounded fallback limiter', {
        endpointId,
        error: sanitizeRedisErrorMessage(err?.message),
      });
    }
  }

  const fallbackRate = computeFallbackRate(permitsPerSecond);
  const allowed = tryAcquireLocal(endpointId, fallbackRate, nowMs);
  if (!allowed) {
    recordRateLimitRejection('endpoint');
  }
  return allowed;
}

/**
 * Clear local buckets and asynchronously flush any tracked Redis test buckets.
 */
export function clear() {
  buckets.clear();
  const keys = Array.from(trackedRedisBucketKeys);
  trackedRedisBucketKeys.clear();
  if (keys.length > 0) {
    const client = getBucketRedisClient();
    if (client && typeof client.del === 'function' && isRedisCommandReady(client)) {
      client.del(...keys).catch(() => {});
    }
  }
}

/**
 * Async variant of clear() for integration tests needing deterministic Redis key cleanup.
 */
export async function clearAsync() {
  buckets.clear();
  const keys = Array.from(trackedRedisBucketKeys);
  trackedRedisBucketKeys.clear();
  if (keys.length > 0) {
    const client = getBucketRedisClient();
    if (client && typeof client.del === 'function' && isRedisCommandReady(client)) {
      await client.del(...keys).catch(() => {});
    }
  }
}

export function getLocalBucketCount() {
  return buckets.size;
}

export default {
  tryAcquire,
  clear,
  clearAsync,
  getLocalBucketCount,
  setTokenBucketRedisClientForTesting,
  MAX_LOCAL_BUCKETS,
};
