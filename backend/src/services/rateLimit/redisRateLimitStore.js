/**
 * Distributed Redis-backed Sliding-Window Rate Limit Store.
 *
 * Implements atomic distributed rate limiting using Redis sorted sets (ZSET)
 * and Cluster-safe single-key Lua scripts (no cross-slot key mutation).
 * In production when Redis is enabled, fails closed (HTTP 503) rather than silently
 * reverting to per-instance counters that would allow N x quota bypasses.
 * Outside production or when Redis is disabled, falls back cleanly to MemoryRateLimitStore.
 */

import crypto from 'crypto';
import { RateLimitStore, MemoryRateLimitStore } from './rateLimitStore.js';
import {
  getRedisClient,
  isRedisCommandReady,
  recordRedisFailure,
  recordRedisSuccess,
  sanitizeRedisErrorMessage,
} from '../../config/redis.js';
import clock from '../../utils/clock.js';
import logger from '../../utils/logger.js';
import config from '../../config/index.js';
import { ServiceUnavailableError } from '../../middleware/errorHandler.js';

let localMemberSeq = 0;
function nextMemberSuffix() {
  localMemberSeq = (localMemberSeq + 1) % 1_000_000_000;
  return `${process.pid}:${localMemberSeq}:${crypto.randomBytes(4).toString('hex')}`;
}

// Cluster-safe single-key sliding-window consume script (operates exclusively on KEYS[1]).
const CONSUME_LUA_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local memberSuffix = ARGV[4]
local clearBefore = now - windowMs

-- 1. Remove entries outside the sliding window
redis.call('ZREMRANGEBYSCORE', key, 0, clearBefore)

-- 2. Count active entries
local current = redis.call('ZCARD', key)

if current < limit then
  -- 3. Add permit with score = now and caller-supplied globally unique member
  local member = tostring(now) .. ':' .. memberSuffix
  redis.call('ZADD', key, now, member)
  redis.call('PEXPIRE', key, math.max(windowMs * 2, 10000))

  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestScore = (#oldest > 1) and tonumber(oldest[2]) or now
  local resetMs = math.max(1, (oldestScore + windowMs) - now)
  return { 1, current + 1, limit - (current + 1), resetMs }
else
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestScore = (#oldest > 1) and tonumber(oldest[2]) or now
  local resetMs = math.max(1, (oldestScore + windowMs) - now)
  return { 0, current, 0, resetMs }
end
`;

const GET_LUA_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local clearBefore = now - windowMs

redis.call('ZREMRANGEBYSCORE', key, 0, clearBefore)
local current = redis.call('ZCARD', key)

local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local oldestScore = (#oldest > 1) and tonumber(oldest[2]) or now
local resetMs = math.max(1, (oldestScore + windowMs) - now)

if current < limit then
  return { 1, current, limit - current, resetMs }
else
  return { 0, current, 0, resetMs }
end
`;

export { CONSUME_LUA_SCRIPT, GET_LUA_SCRIPT };

export class RedisRateLimitStore extends RateLimitStore {
  /**
   * @param {Object} [options]
   * @param {Object} [options.redisClient] - Redis client or getter function
   * @param {MemoryRateLimitStore} [options.fallbackStore] - In-memory fallback
   * @param {Object} [options.clock] - Clock instance
   * @param {string} [options.prefix] - Key namespace
   */
  constructor(options = {}) {
    super();
    this.clientProvider = options.redisClient !== undefined ? options.redisClient : getRedisClient;
    this.fallbackStore = options.fallbackStore || new MemoryRateLimitStore({ clock: options.clock });
    this.clock = options.clock || clock.system;
    this.prefix = options.prefix || 'ratelimit:';
  }

  #getClient() {
    if (typeof this.clientProvider === 'function') {
      return this.clientProvider();
    }
    return this.clientProvider;
  }

  #toKey(type, key) {
    return `${this.prefix}${type}:${key}`;
  }

  #useLocalFallback(error) {
    if (config.nodeEnv === 'production' && config.redis?.enabled) {
      logger.error('Distributed rate limiting unavailable in production', {
        error: sanitizeRedisErrorMessage(error?.message || 'Redis client unavailable'),
      });
      throw new ServiceUnavailableError('Distributed rate limiting is temporarily unavailable');
    }
    return true;
  }

  /**
   * Consume a permit atomically via single-key Redis Lua script.
   * Falls back to in-memory store if Redis is unavailable outside production.
   */
  async consume(type, key, limit, windowMs) {
    const client = this.#getClient();
    if (!client || !isRedisCommandReady(client)) {
      this.#useLocalFallback(client ? new Error('Redis client is not ready') : null);
      return this.fallbackStore.consume(type, key, limit, windowMs);
    }

    const redisKey = this.#toKey(type, key);
    const now = this.clock.now();
    const memberSuffix = nextMemberSuffix();

    try {
      let result;
      if (typeof client.eval === 'function') {
        result = await client.eval(CONSUME_LUA_SCRIPT, 1, redisKey, now, windowMs, limit, memberSuffix);
      } else {
        this.#useLocalFallback(new Error('Redis client does not support atomic scripts'));
        return this.fallbackStore.consume(type, key, limit, windowMs);
      }

      if (typeof this.clientProvider === 'function') {
        recordRedisSuccess();
      }

      const [allowedNum, current, remaining, resetMs] = result;
      const allowed = Number(allowedNum) === 1;

      return {
        allowed,
        current: Number(current),
        limit,
        remaining: Number(remaining),
        resetMs: Number(resetMs),
        retryAfterSeconds: Math.max(1, Math.ceil(Number(resetMs) / 1000)),
      };
    } catch (err) {
      if (typeof this.clientProvider === 'function') {
        recordRedisFailure(err);
      }
      this.#useLocalFallback(err);
      logger.warn('Redis rate limit consume failed; falling back to in-memory store', {
        type,
        key,
        error: sanitizeRedisErrorMessage(err?.message),
      });
      return this.fallbackStore.consume(type, key, limit, windowMs);
    }
  }

  /**
   * Inspect current rate limit without consuming.
   */
  async get(type, key, limit, windowMs) {
    const client = this.#getClient();
    if (!client || !isRedisCommandReady(client)) {
      this.#useLocalFallback(client ? new Error('Redis client is not ready') : null);
      return this.fallbackStore.get(type, key, limit, windowMs);
    }

    const redisKey = this.#toKey(type, key);
    const now = this.clock.now();

    try {
      let result;
      if (typeof client.eval === 'function') {
        result = await client.eval(GET_LUA_SCRIPT, 1, redisKey, now, windowMs, limit);
      } else {
        this.#useLocalFallback(new Error('Redis client does not support atomic scripts'));
        return this.fallbackStore.get(type, key, limit, windowMs);
      }

      if (typeof this.clientProvider === 'function') {
        recordRedisSuccess();
      }

      const [allowedNum, current, remaining, resetMs] = result;
      const allowed = Number(allowedNum) === 1;

      return {
        allowed,
        current: Number(current),
        limit,
        remaining: Number(remaining),
        resetMs: Number(resetMs),
        retryAfterSeconds: Math.max(1, Math.ceil(Number(resetMs) / 1000)),
      };
    } catch (err) {
      if (typeof this.clientProvider === 'function') {
        recordRedisFailure(err);
      }
      this.#useLocalFallback(err);
      logger.warn('Redis rate limit get failed; falling back to in-memory store', {
        type,
        key,
        error: sanitizeRedisErrorMessage(err?.message),
      });
      return this.fallbackStore.get(type, key, limit, windowMs);
    }
  }

  /**
   * Reset rate limit keys.
   */
  async reset(type, key) {
    const client = this.#getClient();
    await this.fallbackStore.reset(type, key);

    if (!client || !isRedisCommandReady(client)) return;

    try {
      if (type && key) {
        const fullKey = this.#toKey(type, key);
        await client.del(fullKey, `${fullKey}:seq`);
      } else {
        const keyPrefix = client.options?.keyPrefix || '';
        const pattern = type ? `*${this.prefix}${type}:*` : `*${this.prefix}*`;
        let cursor = '0';
        do {
          const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
          cursor = nextCursor;
          if (keys && keys.length > 0) {
            const keysToDel = keyPrefix
              ? keys.map((k) => (k.startsWith(keyPrefix) ? k.slice(keyPrefix.length) : k))
              : keys;
            await client.del(...keysToDel);
          }
        } while (cursor !== '0');
      }
    } catch (err) {
      logger.warn('Redis rate limit reset failed', { type, key, error: err?.message });
    }
  }

  /**
   * Prune local fallback memory store.
   */
  cleanup() {
    this.fallbackStore.cleanup();
  }

  /**
   * Stop any timers.
   */
  destroy() {
    if (typeof this.fallbackStore.destroy === 'function') {
      this.fallbackStore.destroy();
    }
  }
}

export default RedisRateLimitStore;
