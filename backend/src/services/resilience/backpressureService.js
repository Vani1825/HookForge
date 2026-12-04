/**
 * BackpressureService - Distributed Multi-Instance Queue Depth Admission Control.
 * Protects PostgreSQL and system resources from unbounded ingestion bursts while
 * eliminating cross-tenant global advisory-lock serialization.
 *
 * Architecture:
 * 1. PostgreSQL is the durable, authoritative source of truth for queue depth
 *    (`deliveries` in states 'PENDING' and 'RETRYING').
 * 2. Primary Path (Redis Distributed Atomic Slot Reservation Ledger):
 *    - Cluster-safe single-hash-tag keys per scope:
 *      - System scope: `{hookforge:bp:sys}:*`
 *      - Tenant scope: `{hookforge:bp:t:<tenantId>}:*`
 *    - An atomic Lua script expires timed-out crash-leaked reservations, checks
 *      `baseline + active_reserved + deliveryCount <= capacity`, and records a
 *      short-TTL reservation token (`tokenId|count`) in a sorted set without
 *      acquiring any PostgreSQL global lock.
 *    - Transaction lifecycle hooks (via `registerTransactionHooks`) atomically:
 *      - On COMMIT: promote reserved slots into `baseline` and increment `cseq`.
 *      - On ROLLBACK / Error: release reserved slots immediately with zero leak.
 *      - On Process Crash: reservation TTL expires automatically in `res_exp`.
 *    - Periodic & saturation-triggered single-flight PG reconciliation computes
 *      `newBaseline = dbCount + max(0, cseqNow - cseqBefore)` so concurrent commits
 *      cannot lose counts while worker drains lower queue depth promptly.
 * 3. Degraded Fallback Path (when Redis is disabled or unavailable):
 *    - Per-tenant quota uses per-tenant namespaced PG advisory locks (`(2002, hashtext)`)
 *      wrapped in `SAVEPOINT` for real managed transactions so unrelated tenants do
 *      not block each other and lock errors cannot poison caller transactions (`25P02`).
 *    - System quota avoids global lock contention far below saturation, acquiring
 *      a namespaced boundary lock (`(2001, 0)`) only within the saturation safety margin.
 */

import crypto from 'crypto';
import { query } from '../../config/database.js';
import {
  isManagedTransactionClient,
  registerTransactionHooks,
} from '../../config/transactionHooks.js';
import config from '../../config/index.js';
import {
  getRedisClient,
  isRedisCommandReady,
  recordRedisFailure,
  recordRedisSuccess,
  sanitizeRedisErrorMessage,
} from '../../config/redis.js';
import { QueueCapacityExceededError } from '../../middleware/errorHandler.js';
import {
  recordAdvisoryLockWait,
  recordQueueReservationFailure,
} from '../../metrics/deliveryMetrics.js';
import logger from '../../utils/logger.js';

export const MAX_TENANT_CACHE_SIZE = 10000;
const BASELINE_TTL_MS = 300000; // 5 minutes idle TTL for Redis scope baselines

// Fallback in-memory saturation snapshot cache (used for PG degraded load-shedding)
let systemCache = {
  depth: 0,
  capacity: 50000,
  remaining: 50000,
  reserved: 0,
  timestamp: 0,
  saturated: false,
};

const tenantCache = new Map();
const pendingBaselineSync = new Map();
const trackedRedisScopes = new Set();

let configOverrides = {};

// ── Atomic Redis Lua Scripts (Cluster-safe single-hash-tag keys) ──────────────
// KEYS = [base, base_ts, cseq, res_sum, res_exp]
const RESERVE_LUA_SCRIPT = `
local now = tonumber(ARGV[1])
local deliveryCount = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local resTtlMs = tonumber(ARGV[4])
local tokenMember = ARGV[5]
local syncIntervalMs = tonumber(ARGV[6])
local forceRefresh = tonumber(ARGV[7])
local reserveMode = tonumber(ARGV[8])
local resKeyTtlMs = math.max(resTtlMs * 4, 60000)

-- 1. Reclaim expired crash-leaked reservations
local expired = redis.call('ZRANGEBYSCORE', KEYS[5], '-inf', now)
local resSum = tonumber(redis.call('GET', KEYS[4]) or '0')
if #expired > 0 then
  redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', now)
  local expiredSum = 0
  for _, member in ipairs(expired) do
    local sep = string.find(member, '|', 1, true)
    if sep then
      expiredSum = expiredSum + (tonumber(string.sub(member, sep + 1)) or 0)
    end
  end
  resSum = math.max(0, resSum - expiredSum)
  redis.call('SET', KEYS[4], tostring(resSum), 'PX', resKeyTtlMs)
end

-- 2. Require initialized PostgreSQL baseline
local baseTsRaw = redis.call('GET', KEYS[2])
if not baseTsRaw then
  return { -1, 0, 0, resSum }
end

local base = tonumber(redis.call('GET', KEYS[1]) or '0')
local age = now - tonumber(baseTsRaw)
local effective = base + resSum

if forceRefresh == 1 then
  return { -2, effective, base, resSum }
end

-- 3. Saturation check (load-shed within syncIntervalMs; re-sync from PG once expired)
if effective + deliveryCount > limit then
  if age >= syncIntervalMs then
    return { -2, effective, base, resSum, 0 }
  end
  return { 0, effective, base, resSum, 0 }
end

local needsBgSync = 0
if age >= syncIntervalMs then
  needsBgSync = 1
end

-- 4. Admit immediately when headroom exists (never stall ingest transactions on periodic drift sync)
if reserveMode == 1 and deliveryCount > 0 then
  resSum = resSum + deliveryCount
  redis.call('SET', KEYS[4], tostring(resSum), 'PX', resKeyTtlMs)
  redis.call('ZADD', KEYS[5], now + resTtlMs, tokenMember)
  redis.call('PEXPIRE', KEYS[5], resKeyTtlMs)
  return { 1, effective + deliveryCount, base, resSum, needsBgSync }
end

return { 1, effective, base, resSum, needsBgSync }
`;

// KEYS = [base, base_ts, cseq]
// ARGV = [dbCount, cseqBefore, nowMs, baselineTtlMs]
const RECONCILE_LUA_SCRIPT = `
local dbCount = tonumber(ARGV[1])
local cseqBefore = tonumber(ARGV[2])
local nowStr = ARGV[3]
local ttlMs = tonumber(ARGV[4])

local cseqNow = tonumber(redis.call('GET', KEYS[3]) or '0')
local delta = math.max(0, cseqNow - cseqBefore)
local newBase = dbCount + delta

redis.call('SET', KEYS[1], tostring(newBase), 'PX', ttlMs)
redis.call('SET', KEYS[2], nowStr, 'PX', ttlMs)
return newBase
`;

// KEYS = [base, base_ts, cseq, res_sum, res_exp]
// ARGV = [count, tokenMember, committedFlag, baselineTtlMs, resKeyTtlMs]
const RELEASE_LUA_SCRIPT = `
local count = tonumber(ARGV[1])
local tokenMember = ARGV[2]
local committed = tonumber(ARGV[3])
local baselineTtlMs = tonumber(ARGV[4])
local resKeyTtlMs = tonumber(ARGV[5])

local resSum = tonumber(redis.call('GET', KEYS[4]) or '0')
local removed = redis.call('ZREM', KEYS[5], tokenMember)
if removed == 1 then
  resSum = math.max(0, resSum - count)
  redis.call('SET', KEYS[4], tostring(resSum), 'PX', resKeyTtlMs)
end

if committed == 1 and count > 0 then
  local newBase = redis.call('INCRBY', KEYS[1], count)
  redis.call('PEXPIRE', KEYS[1], baselineTtlMs)
  redis.call('INCRBY', KEYS[3], count)
  redis.call('PEXPIRE', KEYS[3], baselineTtlMs)
  return { resSum, newBase }
end

return { resSum, tonumber(redis.call('GET', KEYS[1]) or '0') }
`;

function setTenantCacheEntry(tenantId, entry) {
  if (tenantCache.has(tenantId)) {
    tenantCache.delete(tenantId);
  } else if (tenantCache.size >= MAX_TENANT_CACHE_SIZE) {
    const oldestKey = tenantCache.keys().next().value;
    if (oldestKey !== undefined) {
      tenantCache.delete(oldestKey);
    }
  }
  tenantCache.set(tenantId, entry);
}

function getTenantCacheEntry(tenantId) {
  const entry = tenantCache.get(tenantId);
  if (!entry) return null;
  tenantCache.delete(tenantId);
  tenantCache.set(tenantId, entry);
  return entry;
}

function getScopeKeys(scope, tenantId = null) {
  const tag = scope === 'system' ? '{hookforge:bp:sys}' : `{hookforge:bp:t:${tenantId}}`;
  trackedRedisScopes.add(tag);
  return [
    `${tag}:base`,
    `${tag}:base_ts`,
    `${tag}:cseq`,
    `${tag}:res_sum`,
    `${tag}:res_exp`,
  ];
}

/**
 * Get active backpressure configuration.
 */
export function getBackpressureConfig() {
  const base = config?.backpressure ?? {};
  const cacheTtlMs = configOverrides.cacheTtlMs ?? base.cacheTtlMs ?? 500;
  const rawReconcile = configOverrides.reconcileIntervalMs ?? base.reconcileIntervalMs ?? 500;
  return {
    enabled: configOverrides.enabled ?? base.enabled ?? true,
    maxPendingSystem: configOverrides.maxPendingSystem ?? base.maxPendingSystem ?? 50000,
    maxPendingTenant: configOverrides.maxPendingTenant ?? base.maxPendingTenant ?? 5000,
    retryAfterSeconds: configOverrides.retryAfterSeconds ?? base.retryAfterSeconds ?? 30,
    cacheTtlMs,
    reservationTtlMs: configOverrides.reservationTtlMs ?? base.reservationTtlMs ?? 10000,
    reconcileIntervalMs: Math.min(cacheTtlMs, rawReconcile),
  };
}

export function isEnabled() {
  return getBackpressureConfig().enabled;
}

export function clearCache() {
  const cfg = getBackpressureConfig();
  systemCache = {
    depth: 0,
    capacity: cfg.maxPendingSystem,
    remaining: cfg.maxPendingSystem,
    reserved: 0,
    timestamp: 0,
    saturated: false,
  };
  tenantCache.clear();
  pendingBaselineSync.clear();

  const client = getRedisClient();
  if (client && isRedisCommandReady(client) && trackedRedisScopes.size > 0) {
    const keysToDelete = [];
    for (const tag of trackedRedisScopes) {
      keysToDelete.push(
        `${tag}:base`,
        `${tag}:base_ts`,
        `${tag}:cseq`,
        `${tag}:res_sum`,
        `${tag}:res_exp`
      );
    }
    trackedRedisScopes.clear();
    client.del(...keysToDelete).catch(() => {});
  }
}

export async function clearCacheAsync() {
  const cfg = getBackpressureConfig();
  systemCache = {
    depth: 0,
    capacity: cfg.maxPendingSystem,
    remaining: cfg.maxPendingSystem,
    reserved: 0,
    timestamp: 0,
    saturated: false,
  };
  tenantCache.clear();
  pendingBaselineSync.clear();

  const client = getRedisClient();
  if (client && isRedisCommandReady(client) && trackedRedisScopes.size > 0) {
    const keysToDelete = [];
    for (const tag of trackedRedisScopes) {
      keysToDelete.push(
        `${tag}:base`,
        `${tag}:base_ts`,
        `${tag}:cseq`,
        `${tag}:res_sum`,
        `${tag}:res_exp`
      );
    }
    trackedRedisScopes.clear();
    await client.del(...keysToDelete).catch(() => {});
  }
}

export function getCacheStats() {
  return {
    systemCache: { ...systemCache },
    tenantCacheSize: tenantCache.size,
    redisReady: isRedisCommandReady(),
  };
}

export function setBackpressureConfig(overrides) {
  configOverrides = { ...configOverrides, ...overrides };
  clearCache();
}

export function resetBackpressureConfig() {
  configOverrides = {};
  clearCache();
}

// ── PostgreSQL Count Helpers & Safe Lock Helper ───────────────────────────────
async function querySystemDepth(queryFn, maxPendingSystem) {
  const limit = maxPendingSystem + 1;
  const sql = `
    SELECT count(*)::int AS count
    FROM (
      SELECT 1 FROM deliveries
      WHERE state IN ('PENDING', 'RETRYING')
      LIMIT $1
    ) sub
  `;
  const result = await queryFn(sql, [limit]);
  const rows = result?.rows ?? [];
  if (rows.length > 0) {
    return rows[0].count !== undefined ? Number(rows[0].count) : maxPendingSystem;
  }
  return 0;
}

async function queryTenantDepth(queryFn, tenantId, maxPendingTenant) {
  const limit = maxPendingTenant + 1;
  const sql = `
    SELECT count(*)::int AS count
    FROM (
      SELECT 1 FROM deliveries d
      JOIN endpoints e ON d.endpoint_id = e.id
      WHERE e.tenant_id = $1
        AND d.state IN ('PENDING', 'RETRYING')
      LIMIT $2
    ) sub
  `;
  const result = await queryFn(sql, [tenantId, limit]);
  const rows = result?.rows ?? [];
  if (rows.length > 0) {
    return rows[0].count !== undefined ? Number(rows[0].count) : maxPendingTenant;
  }
  return 0;
}

async function acquireAdvisoryLockSafely(client, lockSql, params = [], lockScope = 'unknown') {
  if (!client || typeof client.query !== 'function') return;
  const startNs = process.hrtime.bigint();
  try {
    await client.query(lockSql, params);
  } catch (lockErr) {
    logger.debug('Backpressure advisory lock error; proceeding safely', { error: lockErr.message });
  } finally {
    const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
    recordAdvisoryLockWait(lockScope, durationSec);
  }
}

// ── Redis Baseline Sync & Slot Reservation Helpers ────────────────────────────
async function syncScopeBaseline(redisClient, scope, tenantId, limit, client) {
  const syncKey = scope === 'system' ? 'sys' : `t:${tenantId}`;
  const existing = pendingBaselineSync.get(syncKey);
  if (existing) {
    return existing;
  }

  const keys = getScopeKeys(scope, tenantId);
  const queryFn = client && typeof client.query === 'function' ? (t, p) => client.query(t, p) : query;

  const promise = (async () => {
    const cseqBefore = Number((await redisClient.get(keys[2])) || '0');
    const dbCount =
      scope === 'system'
        ? await querySystemDepth(queryFn, limit)
        : await queryTenantDepth(queryFn, tenantId, limit);

    const nowMs = Date.now();
    const newBase = await redisClient.eval(
      RECONCILE_LUA_SCRIPT,
      3,
      keys[0],
      keys[1],
      keys[2],
      dbCount,
      cseqBefore,
      String(nowMs),
      BASELINE_TTL_MS
    );

    return Number(newBase);
  })().finally(() => {
    if (pendingBaselineSync.get(syncKey) === promise) {
      pendingBaselineSync.delete(syncKey);
    }
  });

  pendingBaselineSync.set(syncKey, promise);
  return promise;
}

async function tryRedisReserveScope({
  redisClient,
  scope,
  tenantId = null,
  deliveryCount,
  limit,
  cfg,
  client,
  forceRefresh = false,
  reserve = true,
  tokenMember = null,
}) {
  const keys = getScopeKeys(scope, tenantId);
  const member = tokenMember || `${crypto.randomUUID()}|${deliveryCount}`;
  const reserveMode = reserve ? 1 : 0;
  let shouldForce = forceRefresh ? 1 : 0;

  for (let pass = 0; pass < 2; pass++) {
    const nowMs = Date.now();
    const res = await redisClient.eval(
      RESERVE_LUA_SCRIPT,
      5,
      ...keys,
      nowMs,
      deliveryCount,
      limit,
      cfg.reservationTtlMs,
      member,
      cfg.reconcileIntervalMs,
      shouldForce,
      reserveMode
    );

    const status = Number(res[0]);
    const effective = Number(res[1]);
    const base = Number(res[2]);
    const resSum = Number(res[3]);
    const needsBgSync = Number(res[4] || 0) === 1;

    if (status === 1) {
      if (needsBgSync && isRedisCommandReady(redisClient)) {
        syncScopeBaseline(redisClient, scope, tenantId, limit, null).catch(() => {});
      }
      if (scope === 'system') {
        systemCache = {
          depth: effective,
          capacity: limit,
          remaining: Math.max(0, limit - effective),
          reserved: reserve ? deliveryCount : 0,
          timestamp: nowMs,
          saturated: false,
        };
      } else {
        setTenantCacheEntry(tenantId, {
          depth: effective,
          capacity: limit,
          remaining: Math.max(0, limit - effective),
          reserved: reserve ? deliveryCount : 0,
          timestamp: nowMs,
          saturated: false,
        });
      }
      return { admitted: true, tokenMember: member, keys, effective, base, resSum };
    }

    if (status === 0) {
      if (scope === 'system') {
        systemCache = {
          depth: effective,
          capacity: limit,
          remaining: Math.max(0, limit - effective),
          reserved: 0,
          timestamp: nowMs,
          saturated: effective >= limit,
        };
      } else {
        setTenantCacheEntry(tenantId, {
          depth: effective,
          capacity: limit,
          remaining: Math.max(0, limit - effective),
          reserved: 0,
          timestamp: nowMs,
          saturated: effective >= limit,
        });
      }
      return { admitted: false, tokenMember: null, keys, effective, base, resSum };
    }

    // status === -1 (missing baseline) or -2 (stale baseline / forceRefresh): sync from PG once
    await syncScopeBaseline(redisClient, scope, tenantId, limit, client);
    shouldForce = 0;
  }

  return { admitted: false, tokenMember: null, keys, effective: limit, base: limit, resSum: 0 };
}

async function finalizeRedisReservation(redisClient, keys, tokenMember, count, committed) {
  if (!redisClient || !tokenMember || !keys) return;
  const cfg = getBackpressureConfig();
  const resTtlMs = Math.max(cfg.reservationTtlMs * 4, 60000);
  try {
    if (!isRedisCommandReady(redisClient)) return;
    await redisClient.eval(
      RELEASE_LUA_SCRIPT,
      5,
      ...keys,
      count,
      tokenMember,
      committed ? 1 : 0,
      BASELINE_TTL_MS,
      resTtlMs
    );
  } catch (err) {
    logger.warn('Failed to finalize backpressure reservation in Redis', {
      committed,
      error: sanitizeRedisErrorMessage(err?.message),
    });
  }
}

// ── Public API ────────────────────────────────────────────────────────────────
/**
 * Check if system-wide pending deliveries exceed configured threshold.
 * Uses Redis distributed reservation state when available, otherwise falls back
 * cleanly to bounded PostgreSQL count queries (with boundary locking near limit).
 */
export async function isSystemSaturated(client = null, options = {}) {
  const cfg = getBackpressureConfig();
  if (!cfg.enabled) return false;

  const deliveryCount = options.deliveryCount ?? 1;
  if (deliveryCount <= 0) return false;

  const redisClient = getRedisClient();
  if (redisClient && typeof redisClient.eval === 'function' && isRedisCommandReady(redisClient)) {
    try {
      const probe = await tryRedisReserveScope({
        redisClient,
        scope: 'system',
        deliveryCount,
        limit: cfg.maxPendingSystem,
        cfg,
        client,
        forceRefresh: Boolean(options.forceRefresh),
        reserve: false,
      });
      recordRedisSuccess();
      return !probe.admitted;
    } catch (err) {
      recordRedisFailure(err);
      logger.warn('Redis backpressure system check failed; falling back to PostgreSQL', {
        error: sanitizeRedisErrorMessage(err?.message),
      });
    }
  }

  // PostgreSQL Fallback Path
  const now = Date.now();
  const isFresh = now - systemCache.timestamp < cfg.cacheTtlMs;
  if (!options.forceRefresh && isFresh && systemCache.saturated) {
    return true;
  }

  const queryFn = client ? (text, params) => client.query(text, params) : query;
  if (typeof queryFn !== 'function') return false;

  try {
    // Only acquire namespaced system advisory lock near capacity or for tight caps (<= 250)
    const boundaryMargin = Math.min(
      cfg.maxPendingSystem,
      Math.max(250, Math.floor(cfg.maxPendingSystem * 0.05)) + deliveryCount * 20
    );

    let currentDepth = 0;
    if (cfg.maxPendingSystem <= 250) {
      if (client && typeof client.query === 'function') {
        await acquireAdvisoryLockSafely(client, 'SELECT pg_advisory_xact_lock(2001, 0)', [], 'hf_bp_sys');
      }
      currentDepth = await querySystemDepth(queryFn, cfg.maxPendingSystem);
    } else {
      currentDepth = await querySystemDepth(queryFn, cfg.maxPendingSystem);
      if (currentDepth + boundaryMargin > cfg.maxPendingSystem && client && typeof client.query === 'function') {
        await acquireAdvisoryLockSafely(client, 'SELECT pg_advisory_xact_lock(2001, 0)', [], 'hf_bp_sys');
        currentDepth = await querySystemDepth(queryFn, cfg.maxPendingSystem);
      }
    }

    const remaining = Math.max(0, cfg.maxPendingSystem - currentDepth);
    const saturated = currentDepth + deliveryCount > cfg.maxPendingSystem;

    systemCache = {
      depth: currentDepth,
      capacity: cfg.maxPendingSystem,
      remaining,
      reserved: saturated ? 0 : deliveryCount,
      timestamp: now,
      saturated: currentDepth >= cfg.maxPendingSystem,
    };

    return saturated;
  } catch (error) {
    logger.error('Failed to check system queue depth; failing open to preserve ingestion', {
      error: error.message,
    });
    return false;
  }
}

/**
 * Check if a specific tenant has exceeded its pending delivery threshold.
 */
export async function isTenantSaturated(tenantId, client = null, options = {}) {
  const cfg = getBackpressureConfig();
  if (!cfg.enabled || !tenantId) return false;

  const deliveryCount = options.deliveryCount ?? 1;
  if (deliveryCount <= 0) return false;

  const redisClient = getRedisClient();
  if (redisClient && typeof redisClient.eval === 'function' && isRedisCommandReady(redisClient)) {
    try {
      const probe = await tryRedisReserveScope({
        redisClient,
        scope: 'tenant',
        tenantId,
        deliveryCount,
        limit: cfg.maxPendingTenant,
        cfg,
        client,
        forceRefresh: Boolean(options.forceRefresh),
        reserve: false,
      });
      recordRedisSuccess();
      return !probe.admitted;
    } catch (err) {
      recordRedisFailure(err);
      logger.warn('Redis backpressure tenant check failed; falling back to PostgreSQL', {
        tenantId,
        error: sanitizeRedisErrorMessage(err?.message),
      });
    }
  }

  // PostgreSQL Fallback Path (per-tenant advisory lock; never serializes across tenants)
  const now = Date.now();
  const cached = getTenantCacheEntry(tenantId);
  const isFresh = cached && now - cached.timestamp < cfg.cacheTtlMs;

  if (!options.forceRefresh && isFresh && cached?.saturated) {
    return true;
  }

  const queryFn = client ? (text, params) => client.query(text, params) : query;
  if (typeof queryFn !== 'function') return false;

  if (client && typeof client.query === 'function') {
    await acquireAdvisoryLockSafely(
      client,
      'SELECT pg_advisory_xact_lock(2002, hashtext($1))',
      [tenantId],
      'hf_bp_tenant'
    );
  }

  try {
    const currentDepth = await queryTenantDepth(queryFn, tenantId, cfg.maxPendingTenant);
    const remaining = Math.max(0, cfg.maxPendingTenant - currentDepth);
    const saturated = currentDepth + deliveryCount > cfg.maxPendingTenant;

    setTenantCacheEntry(tenantId, {
      depth: currentDepth,
      capacity: cfg.maxPendingTenant,
      remaining,
      reserved: saturated ? 0 : deliveryCount,
      timestamp: now,
      saturated: currentDepth >= cfg.maxPendingTenant,
    });

    return saturated;
  } catch (error) {
    logger.error('Failed to check tenant queue depth; failing open to preserve ingestion', {
      tenantId,
      error: error.message,
    });
    return false;
  }
}

/**
 * Reserve admission capacity for a transaction (or verify without dangling lease if
 * not running inside a managed transaction). Automatically hooks into `transaction()`
 * commit/rollback lifecycle when `client` is an active managed transaction client.
 *
 * @returns {Promise<{ mode: 'redis'|'postgres'|'disabled'|'noop', commit: Function, rollback: Function }>}
 */
export async function reserveIngestCapacity(tenantId, client = null, options = {}) {
  const noopHandle = {
    mode: 'noop',
    commit: async () => {},
    rollback: async () => {},
  };

  const cfg = getBackpressureConfig();
  if (!cfg.enabled) {
    return { ...noopHandle, mode: 'disabled' };
  }

  const deliveryCount = options.deliveryCount ?? 1;
  if (deliveryCount <= 0) {
    return noopHandle;
  }

  const isManagedTx = isManagedTransactionClient(client);
  const shouldReserve = Boolean(isManagedTx || options.explicitReservation);
  const redisClient = getRedisClient();

  if (redisClient && typeof redisClient.eval === 'function' && isRedisCommandReady(redisClient)) {
    let sysRes = null;
    let tenantRes = null;
    let finalized = false;

    try {
      sysRes = await tryRedisReserveScope({
        redisClient,
        scope: 'system',
        deliveryCount,
        limit: cfg.maxPendingSystem,
        cfg,
        client,
        forceRefresh: Boolean(options.forceRefresh),
        reserve: shouldReserve,
      });

      if (!sysRes.admitted) {
        recordQueueReservationFailure('system', 'capacity_exceeded');
        logger.warn('Event ingestion rejected by system-wide backpressure', {
          maxPendingSystem: cfg.maxPendingSystem,
          retryAfterSeconds: cfg.retryAfterSeconds,
          deliveryCount,
        });
        throw new QueueCapacityExceededError(
          `System delivery queue saturated (threshold: ${cfg.maxPendingSystem} pending); please retry after ${cfg.retryAfterSeconds}s`,
          cfg.retryAfterSeconds,
          'system'
        );
      }

      if (tenantId) {
        tenantRes = await tryRedisReserveScope({
          redisClient,
          scope: 'tenant',
          tenantId,
          deliveryCount,
          limit: cfg.maxPendingTenant,
          cfg,
          client,
          forceRefresh: Boolean(options.forceRefresh),
          reserve: shouldReserve,
        });

        if (!tenantRes.admitted) {
          recordQueueReservationFailure('tenant', 'capacity_exceeded');
          if (shouldReserve && sysRes?.tokenMember) {
            await finalizeRedisReservation(redisClient, sysRes.keys, sysRes.tokenMember, deliveryCount, false);
          }
          logger.warn('Event ingestion rejected by per-tenant backpressure', {
            tenantId,
            maxPendingTenant: cfg.maxPendingTenant,
            retryAfterSeconds: cfg.retryAfterSeconds,
            deliveryCount,
          });
          throw new QueueCapacityExceededError(
            `Tenant pending delivery quota reached (threshold: ${cfg.maxPendingTenant} pending); please retry after ${cfg.retryAfterSeconds}s`,
            cfg.retryAfterSeconds,
            'tenant'
          );
        }
      }

      recordRedisSuccess();

      const commit = async () => {
        if (finalized || !shouldReserve) return;
        finalized = true;
        await Promise.all([
          sysRes?.tokenMember
            ? finalizeRedisReservation(redisClient, sysRes.keys, sysRes.tokenMember, deliveryCount, true)
            : Promise.resolve(),
          tenantRes?.tokenMember
            ? finalizeRedisReservation(redisClient, tenantRes.keys, tenantRes.tokenMember, deliveryCount, true)
            : Promise.resolve(),
        ]);
      };

      const rollback = async () => {
        if (finalized || !shouldReserve) return;
        finalized = true;
        await Promise.all([
          sysRes?.tokenMember
            ? finalizeRedisReservation(redisClient, sysRes.keys, sysRes.tokenMember, deliveryCount, false)
            : Promise.resolve(),
          tenantRes?.tokenMember
            ? finalizeRedisReservation(redisClient, tenantRes.keys, tenantRes.tokenMember, deliveryCount, false)
            : Promise.resolve(),
        ]);
      };

      if (isManagedTx) {
        registerTransactionHooks(client, { onCommit: commit, onRollback: rollback });
      }

      return { mode: 'redis', commit, rollback };
    } catch (err) {
      if (err instanceof QueueCapacityExceededError) {
        throw err;
      }
      if (shouldReserve && !finalized) {
        finalized = true;
        if (sysRes?.tokenMember) {
          await finalizeRedisReservation(redisClient, sysRes.keys, sysRes.tokenMember, deliveryCount, false);
        }
        if (tenantRes?.tokenMember) {
          await finalizeRedisReservation(redisClient, tenantRes.keys, tenantRes.tokenMember, deliveryCount, false);
        }
      }
      recordRedisFailure(err);
      logger.warn('Redis backpressure error; failing over to PostgreSQL checks', {
        tenantId,
        error: sanitizeRedisErrorMessage(err?.message),
      });
    }
  }

  // PostgreSQL Fallback Path
  const checkOpts = { ...options, deliveryCount };
  const systemSaturated = await isSystemSaturated(client, checkOpts);
  if (systemSaturated) {
    recordQueueReservationFailure('system', 'capacity_exceeded');
    logger.warn('Event ingestion rejected by system-wide backpressure', {
      maxPendingSystem: cfg.maxPendingSystem,
      retryAfterSeconds: cfg.retryAfterSeconds,
      deliveryCount,
    });
    throw new QueueCapacityExceededError(
      `System delivery queue saturated (threshold: ${cfg.maxPendingSystem} pending); please retry after ${cfg.retryAfterSeconds}s`,
      cfg.retryAfterSeconds,
      'system'
    );
  }

  const tenantSaturated = await isTenantSaturated(tenantId, client, checkOpts);
  if (tenantSaturated) {
    recordQueueReservationFailure('tenant', 'capacity_exceeded');
    logger.warn('Event ingestion rejected by per-tenant backpressure', {
      tenantId,
      maxPendingTenant: cfg.maxPendingTenant,
      retryAfterSeconds: cfg.retryAfterSeconds,
      deliveryCount,
    });
    throw new QueueCapacityExceededError(
      `Tenant pending delivery quota reached (threshold: ${cfg.maxPendingTenant} pending); please retry after ${cfg.retryAfterSeconds}s`,
      cfg.retryAfterSeconds,
      'tenant'
    );
  }

  return { ...noopHandle, mode: 'postgres' };
}

/**
 * Admission control check for new event ingestion and queue re-entry paths.
 * Throws QueueCapacityExceededError (HTTP 429) if system or tenant capacity is saturated.
 */
export async function checkIngestCapacity(tenantId, client = null, options = {}) {
  await reserveIngestCapacity(tenantId, client, options);
}

/**
 * Record directly committed pending deliveries (e.g. non-transactional DLQ replay/resend)
 * into Redis baselines so concurrent admission sees updated queue depth immediately.
 */
export async function recordEnqueued(tenantId, count = 1) {
  if (!count || count <= 0) return;
  const redisClient = getRedisClient();
  if (!redisClient || !isRedisCommandReady(redisClient)) return;

  const scopes = [getScopeKeys('system')];
  if (tenantId) {
    scopes.push(getScopeKeys('tenant', tenantId));
  }

  await Promise.all(
    scopes.map(async (keys) => {
      try {
        const resTtlMs = Math.max(getBackpressureConfig().reservationTtlMs * 4, 60000);
        await redisClient.eval(
          RELEASE_LUA_SCRIPT,
          5,
          ...keys,
          count,
          '__direct_enqueued__',
          1,
          BASELINE_TTL_MS,
          resTtlMs
        );
      } catch {
        // Non-fatal: periodic reconcile will synchronize exact count from PostgreSQL
      }
    })
  );
}

export default {
  isEnabled,
  checkIngestCapacity,
  reserveIngestCapacity,
  recordEnqueued,
  isSystemSaturated,
  isTenantSaturated,
  getBackpressureConfig,
  setBackpressureConfig,
  resetBackpressureConfig,
  clearCache,
  clearCacheAsync,
  getCacheStats,
  MAX_TENANT_CACHE_SIZE,
};
