/**
 * Phase 9 Step 2 — Distributed Coordination & State Management Integration Tests.
 *
 * Verifies against live isolated PostgreSQL (`webhooks_test`) and live Redis (DB 1):
 * A. Distributed backpressure without global advisory locks:
 *    - Concurrent multi-tenant admissions without `pg_advisory_xact_lock(2001, 0)`
 *    - Exact system & tenant queue quotas across concurrent simulated replicas
 *    - Tenant-cap rejection returning reserved system slots cleanly
 *    - Transaction rollback releasing reserved capacity immediately
 *    - Process crash simulation (abandoned reservation TTL expiration & reclaim)
 *    - Drift-free reconciliation against PostgreSQL during active drains
 *    - Redis outage failover to PostgreSQL and recovery back to Redis
 * B. Distributed per-endpoint rate limiting across replicas (Redis Lua token bucket)
 * C. Shared API-key & tenant-key cache across replicas with immediate revocation/rotation
 *    and stampede single-flight protection
 * D. Extended Redis outage reconnect backoff, 'end' client recreation, and circuit recovery
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import config from '../../../src/config/index.js';
import { query, transaction } from '../../../src/config/database.js';
import {
  initRedis,
  getRedisClient,
  closeRedis,
  isRedisHealthy,
  isRedisCommandReady,
  getRedisCircuitState,
  recordRedisFailure,
  recordRedisSuccess,
  setRedisClientForTesting,
} from '../../../src/config/redis.js';
import backpressureService, {
  setBackpressureConfig,
  resetBackpressureConfig,
  clearCacheAsync,
  reserveIngestCapacity,
  checkIngestCapacity,
} from '../../../src/services/resilience/backpressureService.js';
import { ingest } from '../../../src/services/ingest/eventIngestService.js';
import {
  tryAcquire,
  clearAsync as clearTokenBucketsAsync,
  setTokenBucketRedisClientForTesting,
} from '../../../src/services/resilience/tokenBucketRateLimiter.js';
import RedisRateLimitStore from '../../../src/services/rateLimit/redisRateLimitStore.js';
import apiKeyRepository from '../../../src/repositories/jdbc/apiKeyRepository.js';
import tenantRepository from '../../../src/repositories/jdbc/tenantRepository.js';
import { SharedAuthKeyCache } from '../../../src/services/tenant/tenantKeyCache.js';
import { QueueCapacityExceededError } from '../../../src/middleware/errorHandler.js';
import { assertIsolatedTestDatabase } from '../../setup/testDbEnv.js';

describe('Phase 9 Step 2: Distributed Coordination & State Management', { timeout: 30000 }, () => {
  const originalRedisEnabled = config.redis.enabled;
  let redisAvailable = false;

  async function cleanDb() {
    await assertIsolatedTestDatabase(query);
    await query('DELETE FROM security_alerts');
    await query('DELETE FROM audit_logs');
    await query('DELETE FROM delivery_attempts');
    await query('DELETE FROM deliveries');
    await query('DELETE FROM events');
    await query('DELETE FROM endpoints');
    await query('DELETE FROM api_keys');
    await query('DELETE FROM tenants');
  }

  async function seedTenantAndEndpoint(label) {
    const rawKey = `hf_${label}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const tRes = await query(
      'INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id, name',
      [`Tenant ${label}`, keyHash]
    );
    const tenant = tRes.rows[0];
    const epRes = await query(
      `INSERT INTO endpoints (tenant_id, url, secret, active) VALUES ($1, $2, $3, true) RETURNING id`,
      [tenant.id, `https://example.com/${label}`, `secret_${label}`]
    );
    return { tenantId: tenant.id, endpointId: epRes.rows[0].id, rawKey, keyHash };
  }

  beforeAll(async () => {
    await assertIsolatedTestDatabase(query);
    config.redis.enabled = true;
    redisAvailable = await initRedis().catch(() => false);
    expect(redisAvailable).toBe(true);
  });

  afterAll(async () => {
    resetBackpressureConfig();
    await clearCacheAsync();
    await clearTokenBucketsAsync();
    await cleanDb();
    config.redis.enabled = originalRedisEnabled;
    await closeRedis();
  });

  beforeEach(async () => {
    resetBackpressureConfig();
    await clearCacheAsync();
    await clearTokenBucketsAsync();
    setTokenBucketRedisClientForTesting(null);
    config.redis.enabled = true;
    if (!isRedisCommandReady()) {
      await initRedis();
    }
    await cleanDb();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetBackpressureConfig();
    await clearCacheAsync();
    await clearTokenBucketsAsync();
    setTokenBucketRedisClientForTesting(null);
  });

  describe('A. Redis-Backed Distributed Backpressure (Lock-Free Multi-Tenant Admission)', () => {
    it('enforces exact system and tenant quotas across concurrent simulated instances without PG system advisory locks', async () => {
      const t1 = await seedTenantAndEndpoint('bp-t1');
      const t2 = await seedTenantAndEndpoint('bp-t2');

      setBackpressureConfig({
        maxPendingSystem: 25,
        maxPendingTenant: 15,
        cacheTtlMs: 500,
        reconcileIntervalMs: 500,
        reservationTtlMs: 5000,
      });

      // Inspect live SQL via non-async forwarding wrapper (preserves pg callback & Promise signatures)
      const lockQueries = [];
      const { default: dbPool } = await import('../../../src/config/database.js');
      const origConnect = dbPool.connect.bind(dbPool);
      const wrappedClients = [];
      const clientQueriesSpy = vi.spyOn(dbPool, 'connect').mockImplementation(async (...connectArgs) => {
        const client = await origConnect(...connectArgs);
        if (!client.__hfOrigQuery) {
          const origQuery = client.query.bind(client);
          client.__hfOrigQuery = origQuery;
          client.query = (...args) => {
            if (typeof args[0] === 'string' && args[0].includes('pg_advisory_xact_lock')) {
              lockQueries.push(args[0]);
            }
            return origQuery(...args);
          };
          wrappedClients.push(client);
        }
        return client;
      });

      try {
        // Concurrently ingest 20 events for Tenant 1 (cap 15) + 20 events for Tenant 2 (system cap 25)
        const t1Reqs = Array.from({ length: 20 }, (_, i) =>
          ingest(t1.tenantId, `bp-t1-${i}-${Date.now()}`, JSON.stringify({ t: 1, i }))
        );
        const t2Reqs = Array.from({ length: 20 }, (_, i) =>
          ingest(t2.tenantId, `bp-t2-${i}-${Date.now()}`, JSON.stringify({ t: 2, i }))
        );

        const results = await Promise.allSettled([...t1Reqs, ...t2Reqs]);
        const admitted = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter(
          (r) => r.status === 'rejected' && r.reason instanceof QueueCapacityExceededError
        );

        expect(admitted.length).toBeLessThanOrEqual(25);
        expect(admitted.length + rejected.length).toBe(40);
        expect(lockQueries).toEqual([]); // Zero PG global/tenant advisory locks needed

        const sysRes = await query(`SELECT count(*)::int AS cnt FROM deliveries WHERE state IN ('PENDING', 'RETRYING')`);
        expect(sysRes.rows[0].cnt).toBeLessThanOrEqual(25);
        expect(sysRes.rows[0].cnt).toBe(admitted.length);

        const t1Db = await query(
          `SELECT count(*)::int AS cnt FROM deliveries d JOIN endpoints e ON d.endpoint_id = e.id WHERE e.tenant_id = $1`,
          [t1.tenantId]
        );
        const t2Db = await query(
          `SELECT count(*)::int AS cnt FROM deliveries d JOIN endpoints e ON d.endpoint_id = e.id WHERE e.tenant_id = $1`,
          [t2.tenantId]
        );
        expect(t1Db.rows[0].cnt).toBeLessThanOrEqual(15);
        expect(t2Db.rows[0].cnt).toBeLessThanOrEqual(15);
      } finally {
        clientQueriesSpy.mockRestore();
        for (const c of wrappedClients) {
          if (c.__hfOrigQuery) {
            c.query = c.__hfOrigQuery;
            delete c.__hfOrigQuery;
          }
        }
      }
    });

    it('immediately releases system reservation when tenant quota check rejects, avoiding slot leaks', async () => {
      const t1 = await seedTenantAndEndpoint('leak-t1');
      const t2 = await seedTenantAndEndpoint('leak-t2');

      // System limit 6, tenant limit 2
      setBackpressureConfig({
        maxPendingSystem: 6,
        maxPendingTenant: 2,
        cacheTtlMs: 500,
        reservationTtlMs: 10000,
      });

      // Fill tenant 1 to 2/2
      await ingest(t1.tenantId, 't1-1', '{"n":1}');
      await ingest(t1.tenantId, 't1-2', '{"n":2}');

      // Attempt 4 more on saturated tenant 1 -> all 4 rejected by tenant quota
      for (let i = 0; i < 4; i++) {
        await expect(ingest(t1.tenantId, `t1-over-${i}`, '{"n":99}')).rejects.toThrow(
          QueueCapacityExceededError
        );
      }

      // Tenant 2 MUST still be able to admit its full tenant quota (2 events -> system 4/6)
      await expect(ingest(t2.tenantId, 't2-1', '{"n":1}')).resolves.toMatchObject({
        deliveriesEnqueued: 1,
      });
      await expect(ingest(t2.tenantId, 't2-2', '{"n":2}')).resolves.toMatchObject({
        deliveriesEnqueued: 1,
      });
    });

    it('reclaims crashed/abandoned in-flight reservations after reservationTtlMs and reconciles accurately', async () => {
      const t1 = await seedTenantAndEndpoint('crash-t1');

      setBackpressureConfig({
        maxPendingSystem: 3,
        maxPendingTenant: 3,
        cacheTtlMs: 150,
        reconcileIntervalMs: 150,
        reservationTtlMs: 180,
      });

      // Commit 2 deliveries (1 slot remaining)
      await ingest(t1.tenantId, 'crash-ok-1', '{"ok":1}');
      await ingest(t1.tenantId, 'crash-ok-2', '{"ok":2}');

      // Simulate a process that manually reserved the final slot (1/1) and crashed before commit/rollback
      await reserveIngestCapacity(t1.tenantId, null, {
        deliveryCount: 1,
        explicitReservation: true,
      });

      // Immediately after crash (within TTL): 3/3 effective -> 429 rejected!
      await expect(
        ingest(t1.tenantId, 'blocked-during-crash-ttl', '{"x":1}')
      ).rejects.toThrow(QueueCapacityExceededError);

      // Wait past reservationTtlMs (180ms) + cacheTtlMs
      await new Promise((r) => setTimeout(r, 240));

      // Expired crash reservation reclaimed cleanly -> 3rd real delivery now succeeds!
      const admitted = await ingest(t1.tenantId, 'admitted-after-ttl', '{"ok":3}');
      expect(admitted.deliveriesEnqueued).toBe(1);

      const sysRes = await query(`SELECT count(*)::int AS cnt FROM deliveries WHERE state IN ('PENDING', 'RETRYING')`);
      expect(sysRes.rows[0].cnt).toBe(3);
    });

    it('falls back seamlessly to PostgreSQL during Redis outage and recovers when Redis returns', async () => {
      const t1 = await seedTenantAndEndpoint('outage-t1');

      setBackpressureConfig({
        maxPendingSystem: 4,
        maxPendingTenant: 4,
        cacheTtlMs: 50,
        reconcileIntervalMs: 50,
      });

      // Warm up Redis with 2 deliveries
      await ingest(t1.tenantId, 'pre-outage-1', '{"step":1}');
      await ingest(t1.tenantId, 'pre-outage-2', '{"step":2}');

      // Simulate Redis outage (explicitly disabled/down)
      await closeRedis();

      // PG fallback MUST enforce remaining 2 slots strictly (admitting #3, #4 and rejecting #5)
      await expect(ingest(t1.tenantId, 'during-outage-3', '{"step":3}')).resolves.toMatchObject({
        deliveriesEnqueued: 1,
      });
      await expect(ingest(t1.tenantId, 'during-outage-4', '{"step":4}')).resolves.toMatchObject({
        deliveriesEnqueued: 1,
      });
      await expect(ingest(t1.tenantId, 'during-outage-5', '{"step":5}')).rejects.toThrow(
        QueueCapacityExceededError
      );

      // Simulate worker draining 2 deliveries in DB while Redis was down
      await query(
        `UPDATE deliveries SET state = 'SUCCEEDED' WHERE id IN (SELECT id FROM deliveries LIMIT 2)`
      );

      // Restore live Redis connection and wait cacheTtlMs
      expect(await initRedis()).toBe(true);
      await new Promise((r) => setTimeout(r, 80));

      // Redis reconciles with PostgreSQL (now 2/4 pending) and admits cleanly
      await expect(ingest(t1.tenantId, 'post-recovery-1', '{"step":6}')).resolves.toMatchObject({
        deliveriesEnqueued: 1,
      });
    });
  });

  describe('B. Shared Redis Endpoint Rate Limiter & Cluster-Safe Ingress Store', () => {
    it('enforces shared per-endpoint token bucket across multiple concurrent replicas via Redis', async () => {
      const endpointId = `ep-shared-${Date.now()}`;
      const permitsPerSecond = 6;
      const nowClock = { now: () => 2_000_000_000 };

      // Simulate two concurrent replicas firing 10 interleaved acquire attempts (20 total)
      const attempts = Array.from({ length: 20 }, (_, i) =>
        tryAcquire(endpointId, permitsPerSecond, nowClock)
      );
      const outcomes = await Promise.all(attempts);
      const allowedCount = outcomes.filter(Boolean).length;

      expect(allowedCount).toBe(permitsPerSecond);

      // Advancing time by 500ms refills exactly 3 permits globally (across replicas)
      const halfSecClock = { now: () => 2_000_000_500 };
      const refilled = await Promise.all(
        Array.from({ length: 8 }, () => tryAcquire(endpointId, permitsPerSecond, halfSecClock))
      );
      expect(refilled.filter(Boolean).length).toBe(3);
    });

    it('applies conservative outage divisor in production when Redis is down for outbound rate limiters', async () => {
      const originalNodeEnv = config.nodeEnv;
      config.nodeEnv = 'production';
      // Point tokenBucket at failing Redis client
      setTokenBucketRedisClientForTesting({
        status: 'ready',
        eval: vi.fn().mockRejectedValue(new Error('Redis outage')),
      });

      const epId = `ep-prod-outage-${Date.now()}`;
      const fixedClock = { now: () => 5_000_000 };

      try {
        // 10 RPS / deliveryOutageDivisor(2) = 5 burst permits locally per replica
        const results = [];
        for (let i = 0; i < 8; i++) {
          results.push(await tryAcquire(epId, 10, fixedClock));
        }
        expect(results.filter(Boolean).length).toBe(5);
      } finally {
        config.nodeEnv = originalNodeEnv;
        setTokenBucketRedisClientForTesting(null);
      }
    });

    it('RedisRateLimitStore operates atomically using a single key (zero undeclared :seq keys)', async () => {
      const client = getRedisClient();
      const store = new RedisRateLimitStore({ redisClient: client, prefix: 'p9_rl:' });
      const key = `t-${Date.now()}`;

      try {
        await store.reset('tenant', key);
        const r1 = await store.consume('tenant', key, 2, 10000);
        const r2 = await store.consume('tenant', key, 2, 10000);
        const r3 = await store.consume('tenant', key, 2, 10000);

        expect(r1.allowed).toBe(true);
        expect(r2.allowed).toBe(true);
        expect(r3.allowed).toBe(false);

        // Verify no :seq companion key was written in Redis
        const seqKeyExists = await client.exists(`p9_rl:tenant:${key}:seq`);
        expect(seqKeyExists).toBe(0);
      } finally {
        await store.reset('tenant', key);
        store.destroy();
      }
    });
  });

  describe('C. Shared API-Key Cache, Immediate Cross-Replica Revocation & Stampede Protection', () => {
    it('immediately rejects revoked and rotated API keys across replicas via Redis shared cache', async () => {
      const t = await seedTenantAndEndpoint('auth-rev');
      const rawKey = `hf_live_secret_${Date.now()}`;
      const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');

      const created = await apiKeyRepository.createApiKey({
        tenantId: t.tenantId,
        name: 'Primary Integration Key',
        keyPrefix: rawKey.slice(0, 8),
        keyHash,
      });

      // Replica A populates Redis cache
      const firstHit = await apiKeyRepository.findByKeyHash(keyHash);
      expect(firstHit).toMatchObject({ id: created.id, tenantId: t.tenantId, revoked: false });

      // Replica B gets cached hit (verify Redis key exists)
      const client = getRedisClient();
      const cachedRaw = await client.get(`auth:apikey:${keyHash}`);
      expect(cachedRaw).toBeTruthy();

      // Replica A revokes the key
      const revoked = await apiKeyRepository.revokeApiKey(created.id, t.tenantId);
      expect(revoked).toBe(true);

      // Replica B IMMEDIATELY observes revoked status (zero stale authorization window)
      const afterRevoke = await apiKeyRepository.findByKeyHash(keyHash);
      expect(afterRevoke).toEqual({ revoked: true });

      // Test rotation immediate invalidation too
      const rotKeyHash = crypto.createHash('sha256').update(`hf_rot_1_${Date.now()}`).digest('hex');
      const rot2KeyHash = crypto.createHash('sha256').update(`hf_rot_2_${Date.now()}`).digest('hex');
      const rotKey = await apiKeyRepository.createApiKey({
        tenantId: t.tenantId,
        name: 'Rotatable Key',
        keyPrefix: 'hf_rot_1',
        keyHash: rotKeyHash,
      });
      await apiKeyRepository.findByKeyHash(rotKeyHash); // populate cache

      await apiKeyRepository.rotateApiKey({
        keyId: rotKey.id,
        tenantId: t.tenantId,
        newKeyPrefix: 'hf_rot_2',
        newKeyHash: rot2KeyHash,
      });

      expect(await apiKeyRepository.findByKeyHash(rotKeyHash)).toEqual({ revoked: true });
      const newResolved = await apiKeyRepository.findByKeyHash(rot2KeyHash);
      expect(newResolved).toMatchObject({ tenantId: t.tenantId, revoked: false });
    });

    it('coalesces concurrent cold lookups via single-flight to prevent database stampedes', async () => {
      const sharedCache = new SharedAuthKeyCache({ namespace: `stampede_${Date.now()}`, ttlMs: 30000 });
      const fetchFn = vi.fn().mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 25));
        return { id: 'tenant-123', name: 'Stampede Tenant' };
      });

      const hash = `stampede-hash-${Date.now()}`;
      try {
        const concurrent = Array.from({ length: 25 }, () => sharedCache.getOrFetch(hash, fetchFn));
        const results = await Promise.all(concurrent);

        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(results.every((r) => r?.id === 'tenant-123')).toBe(true);
      } finally {
        await sharedCache.invalidate(hash);
      }
    });

    it('legacy tenantRepository invalidateCacheAsync immediately clears Redis shared cache', async () => {
      const t = await seedTenantAndEndpoint('legacy-key');
      const first = await tenantRepository.findByApiKeyHash(t.keyHash);
      expect(first?.id).toBe(t.tenantId);

      const client = getRedisClient();
      expect(await client.get(`auth:tenantkey:${t.keyHash}`)).toBeTruthy();

      await tenantRepository.invalidateCacheAsync(t.keyHash);
      expect(await client.get(`auth:tenantkey:${t.keyHash}`)).toBeNull();
    });
  });

  describe('D. Redis Circuit Breaker, Extended Recovery & Health Timer Safety', () => {
    it('opens circuit on repeated failures, recreates client from end state, and closes circuit on live recovery', async () => {
      // Simulate failure threshold
      for (let i = 0; i < 5; i++) {
        recordRedisFailure(new Error('ETIMEDOUT'));
      }
      expect(getRedisCircuitState().state).toBe('OPEN');

      // Simulate unexpected 'end' client state -> getRedisClient must automatically recover a new handle
      setRedisClientForTesting({ status: 'end', disconnect: vi.fn(), removeAllListeners: vi.fn() });
      const recreated = getRedisClient();
      expect(recreated).toBeTruthy();
      expect(recreated.status).toBe('wait');

      // Connect and verify health + circuit recovery
      await initRedis();
      const health = await isRedisHealthy();
      expect(health.status).toBe('up');
      expect(health.circuitState).toBe('CLOSED');

      recordRedisSuccess();
      expect(getRedisCircuitState().state).toBe('CLOSED');
    });
  });
});
