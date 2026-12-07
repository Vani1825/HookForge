/**
 * Phase 9 Step 3 — Delivery Performance & Operational Hardening Integration Tests.
 *
 * Runs against isolated PostgreSQL (`webhooks_test`) and Redis (DB 1):
 * A. Bulk DLQ replay optimization: large-batch set-based replay, attempt history preservation,
 *    tenant isolation, and concurrent duplicate-replay prevention.
 * B. Endpoint fairness & reaper recovery: multi-tenant round-robin due discovery,
 *    OPEN circuit exclusion, per-endpoint FIFO preservation, and per-endpoint retry_max_attempts recovery.
 * C. Delivery lifecycle correctness: HTTP 410 endpoint deactivation + Redis cache invalidation,
 *    and fenced outcome transactions preventing stale workers from writing attempts.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'crypto';
import config from '../../src/config/index.js';
import { query } from '../../src/config/database.js';
import { initRedis, getRedisClient, closeRedis, isRedisCommandReady } from '../../src/config/redis.js';
import deliveryService from '../../src/services/delivery/deliveryService.js';
import deliveryRepository from '../../src/repositories/jdbc/deliveryRepository.js';
import endpointRepository from '../../src/repositories/jdbc/endpointRepository.js';
import { handleOutcome } from '../../src/services/delivery/outcomeHandler.js';
import { recoverExpiredLeases } from '../../src/services/resilience/leaseReaper.js';
import { deliveryOutcome } from '../../src/domain/deliveryOutcome.js';
import cacheService from '../../src/services/cache/cacheService.js';
import { assertIsolatedTestDatabase } from '../setup/testDbEnv.js';

describe('Phase 9 Step 3: Operational Hardening & Scalability Integration', { timeout: 30000 }, () => {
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

  async function createTenantAndEndpoint(label, opts = {}) {
    const rawKey = `hf_step3_${label}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const tenantRes = await query(
      'INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id',
      [`Tenant ${label}`, keyHash]
    );
    const tenantId = tenantRes.rows[0].id;
    const epRes = await query(
      `INSERT INTO endpoints (
         tenant_id, url, secret, active, circuit_state, circuit_until, retry_max_attempts
       ) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        tenantId,
        opts.url || `https://example.com/${label}`,
        `whsec_${label}`,
        opts.active ?? true,
        opts.circuitState || 'CLOSED',
        opts.circuitUntil || null,
        opts.retryMaxAttempts ?? 8,
      ]
    );
    return { tenantId, endpoint: epRes.rows[0] };
  }

  async function insertDelivery({
    tenantId,
    endpointId,
    seq,
    state = 'PENDING',
    attemptCount = 0,
    nextAttemptAt = new Date(Date.now() - 5000),
    leaseUntil = null,
    withHistoricalAttempt = false,
  }) {
    const evRes = await query(
      'INSERT INTO events (tenant_id, payload, idempotency_key) VALUES ($1, $2, $3) RETURNING id',
      [tenantId, JSON.stringify({ seq }), `key_${endpointId}_${seq}_${Math.random().toString(36).slice(2, 8)}`]
    );
    const delRes = await query(
      `INSERT INTO deliveries (event_id, endpoint_id, seq, state, attempt_count, next_attempt_at, lease_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [evRes.rows[0].id, endpointId, seq, state, attemptCount, nextAttemptAt, leaseUntil]
    );
    const deliveryId = delRes.rows[0].id;
    if (withHistoricalAttempt) {
      await query(
        `INSERT INTO delivery_attempts (delivery_id, attempt_no, started_at, status_code, latency_ms, error)
         VALUES ($1, 1, now() - interval '1 minute', 500, 42, 'Prior failure')`,
        [deliveryId]
      );
    }
    return delRes.rows[0];
  }

  beforeAll(async () => {
    await assertIsolatedTestDatabase(query);
    config.redis.enabled = true;
    redisAvailable = await initRedis().catch(() => false);
  });

  beforeEach(async () => {
    await cleanDb();
    if (redisAvailable && isRedisCommandReady()) {
      await getRedisClient().flushdb().catch(() => {});
    }
  });

  afterAll(async () => {
    await cleanDb();
    config.redis.enabled = originalRedisEnabled;
    await closeRedis().catch(() => {});
  });

  it('bulk replays large batches in set-based queries, preserves attempt history, and prevents concurrent duplicate replays', async () => {
    const { tenantId, endpoint } = await createTenantAndEndpoint('bulk');
    const { tenantId: otherTenantId, endpoint: otherEndpoint } = await createTenantAndEndpoint('other');

    // Seed 120 DEAD deliveries with existing attempt rows + 1 SUCCEEDED + 1 cross-tenant DEAD
    const deadIds = [];
    for (let i = 1; i <= 120; i++) {
      const row = await insertDelivery({
        tenantId,
        endpointId: endpoint.id,
        seq: i,
        state: 'DEAD',
        attemptCount: 5,
        withHistoricalAttempt: true,
      });
      deadIds.push(row.id);
    }
    const succeededRow = await insertDelivery({
      tenantId,
      endpointId: endpoint.id,
      seq: 121,
      state: 'SUCCEEDED',
      attemptCount: 1,
    });
    const crossTenantRow = await insertDelivery({
      tenantId: otherTenantId,
      endpointId: otherEndpoint.id,
      seq: 1,
      state: 'DEAD',
      attemptCount: 3,
    });
    const missingId = crypto.randomUUID();

    // Concurrent overlapping requests for first 40 DEAD IDs + mixed IDs
    const overlapIds = [...deadIds.slice(0, 40), succeededRow.id, crossTenantRow.id, missingId];
    const [resA, resB] = await Promise.all([
      deliveryService.bulkReplayDeliveries(overlapIds, tenantId),
      deliveryService.bulkReplayDeliveries(overlapIds, tenantId),
    ]);

    expect(resA.summary.successfulCount + resB.summary.successfulCount).toBe(40);
    expect(resA.summary.ineligibleCount + resB.summary.ineligibleCount).toBe(42); // 1+1 SUCCEEDED + 40 already replayed
    expect(resA.rejected).toHaveLength(2); // crossTenant + missing in both
    expect(resB.rejected).toHaveLength(2);

    // Remaining 80 DEAD deliveries in a single batch
    const resRest = await deliveryService.bulkReplayDeliveries(deadIds.slice(40), tenantId);
    expect(resRest.summary.successfulCount).toBe(80);
    expect(resRest.summary.ineligibleCount).toBe(0);
    expect(resRest.summary.rejectedCount).toBe(0);

    // Verify DB state & preserved historical attempts
    const pendingRes = await query(
      `SELECT COUNT(*)::int AS cnt, MIN(attempt_count)::int AS min_att, MAX(attempt_count)::int AS max_att
       FROM deliveries WHERE id = ANY($1::uuid[]) AND state = 'PENDING'`,
      [deadIds]
    );
    expect(pendingRes.rows[0]).toEqual({ cnt: 120, min_att: 0, max_att: 0 });

    const attemptsRes = await query(
      `SELECT COUNT(*)::int AS cnt FROM delivery_attempts WHERE delivery_id = ANY($1::uuid[])`,
      [deadIds]
    );
    expect(attemptsRes.rows[0].cnt).toBe(120);

    // Cross-tenant delivery must remain DEAD untouched
    const crossCheck = await query('SELECT state FROM deliveries WHERE id = $1', [crossTenantRow.id]);
    expect(crossCheck.rows[0].state).toBe('DEAD');
  });

  it('fairly schedules due endpoints across tenants without starvation while skipping OPEN circuits and enforcing FIFO', async () => {
    const tA = await createTenantAndEndpoint('fairA_1');
    const endpointsA = [tA.endpoint];
    for (let i = 2; i <= 5; i++) {
      const epRes = await query(
        `INSERT INTO endpoints (tenant_id, url, secret, active) VALUES ($1, $2, $3, true) RETURNING *`,
        [tA.tenantId, `https://example.com/fairA_${i}`, `whsec_a_${i}`]
      );
      endpointsA.push(epRes.rows[0]);
    }
    const epOpen = (
      await query(
        `INSERT INTO endpoints (tenant_id, url, secret, active, circuit_state, circuit_until)
         VALUES ($1, $2, $3, true, 'OPEN', now() + interval '5 minutes') RETURNING *`,
        [tA.tenantId, 'https://example.com/fairA_open', 'whsec_open']
      )
    ).rows[0];

    const tB = await createTenantAndEndpoint('fairB_1');

    // Tenant A endpoints are older due (-60s)
    for (const ep of endpointsA) {
      await insertDelivery({
        tenantId: tA.tenantId,
        endpointId: ep.id,
        seq: 1,
        state: 'PENDING',
        nextAttemptAt: new Date(Date.now() - 60000),
      });
    }
    // Open circuit endpoint also has due delivery
    await insertDelivery({
      tenantId: tA.tenantId,
      endpointId: epOpen.id,
      seq: 1,
      state: 'PENDING',
      nextAttemptAt: new Date(Date.now() - 120000),
    });

    // Tenant B endpoint is newer (-5s) and has head-of-line seq=1 IN_FLIGHT + seq=2 PENDING due
    await insertDelivery({
      tenantId: tB.tenantId,
      endpointId: tB.endpoint.id,
      seq: 1,
      state: 'IN_FLIGHT',
      nextAttemptAt: new Date(Date.now() - 10000),
      leaseUntil: new Date(Date.now() + 30000),
    });
    await insertDelivery({
      tenantId: tB.tenantId,
      endpointId: tB.endpoint.id,
      seq: 2,
      state: 'PENDING',
      nextAttemptAt: new Date(Date.now() - 5000),
    });

    // Fetch with limit=3: must NOT starve Tenant B even though Tenant A has 5 older endpoints!
    const dueFirst3 = await endpointRepository.findDueEndpoints(3);
    const dueIds3 = dueFirst3.map((e) => e.id);
    // Tenant B's seq=1 is IN_FLIGHT so Tenant B is FIFO-blocked right now; release seq=1 to SUCCEEDED and recheck:
    expect(dueIds3).not.toContain(epOpen.id);
    expect(dueIds3).not.toContain(tB.endpoint.id); // blocked by IN_FLIGHT seq=1 FIFO

    // Mark Tenant B's seq=1 SUCCEEDED -> seq=2 becomes eligible FIFO head
    await query(
      `UPDATE deliveries SET state = 'SUCCEEDED', lease_until = NULL WHERE endpoint_id = $1 AND seq = 1`,
      [tB.endpoint.id]
    );

    const dueFair = await endpointRepository.findDueEndpoints(3);
    const dueTenants = dueFair.map((e) => e.tenantId);
    expect(dueFair.map((e) => e.id)).toContain(tB.endpoint.id);
    expect(dueTenants).toContain(tA.tenantId);
    expect(dueTenants).toContain(tB.tenantId);
    expect(dueFair.map((e) => e.id)).not.toContain(epOpen.id);
  });

  it('deactivates endpoint and invalidates cache atomically on HTTP 410, and fences stale workers before writing attempts', async () => {
    const { tenantId, endpoint } = await createTenantAndEndpoint('gone410');
    const cacheKey = `tenant:${tenantId}:endpoint:${endpoint.id}`;
    if (redisAvailable && isRedisCommandReady()) {
      await cacheService.set(cacheKey, { id: endpoint.id, active: true }, 60);
    }

    const del1 = await insertDelivery({
      tenantId,
      endpointId: endpoint.id,
      seq: 1,
      state: 'IN_FLIGHT',
      attemptCount: 0,
      leaseUntil: new Date(Date.now() + 30000),
    });

    const mappedEndpoint = await endpointRepository.findById(endpoint.id);
    const mappedDelivery = await deliveryRepository.findById(del1.id);

    // 1. Stale worker with mismatched attemptCount (lease reassigned) MUST NOT record attempt or deactivate endpoint
    const staleResult = await handleOutcome(
      { ...mappedDelivery, attemptCount: 99 },
      deliveryOutcome.ENDPOINT_GONE,
      { startedAt: new Date().toISOString(), statusCode: 410, latencyMs: 15, error: 'Gone' },
      mappedEndpoint
    );
    expect(staleResult).toBeNull();

    const staleAttempts = await deliveryRepository.findAttemptsByDeliveryId(del1.id);
    expect(staleAttempts).toHaveLength(0);
    const epAfterStale = await query('SELECT active FROM endpoints WHERE id = $1', [endpoint.id]);
    expect(epAfterStale.rows[0].active).toBe(true);

    // 2. Active leased worker handles HTTP 410 -> marks DEAD, records attempt, deactivates endpoint, invalidates cache
    const validResult = await handleOutcome(
      mappedDelivery,
      deliveryOutcome.ENDPOINT_GONE,
      { startedAt: new Date().toISOString(), statusCode: 410, latencyMs: 22, error: 'Endpoint Gone' },
      mappedEndpoint
    );
    expect(validResult).not.toBeNull();
    expect(validResult.state.toString()).toBe('DEAD');

    const validAttempts = await deliveryRepository.findAttemptsByDeliveryId(del1.id);
    expect(validAttempts).toHaveLength(1);
    expect(validAttempts[0].statusCode).toBe(410);

    const epAfter410 = await query('SELECT active FROM endpoints WHERE id = $1', [endpoint.id]);
    expect(epAfter410.rows[0].active).toBe(false);

    if (redisAvailable && isRedisCommandReady()) {
      // Allow post-commit async invalidation hook microtask to settle
      await new Promise((r) => setTimeout(r, 30));
      const cachedAfter = await cacheService.get(cacheKey);
      expect(cachedAfter).toBeNull();
    }
  });

  it('LeaseReaper respects per-endpoint retry_max_attempts when recovering expired IN_FLIGHT leases', async () => {
    const { tenantId, endpoint: epLowMax } = await createTenantAndEndpoint('reaperLow', {
      retryMaxAttempts: 2,
    });
    const { tenantId: t2, endpoint: epHighMax } = await createTenantAndEndpoint('reaperHigh', {
      retryMaxAttempts: 10,
    });

    // Both have attemptCount=1 with expired leases -> epLowMax hits DEAD (1+1 >= 2), epHighMax goes RETRYING (1+1 < 10)
    const dLow = await insertDelivery({
      tenantId,
      endpointId: epLowMax.id,
      seq: 1,
      state: 'IN_FLIGHT',
      attemptCount: 1,
      leaseUntil: new Date(Date.now() - 10000),
    });
    const dHigh = await insertDelivery({
      tenantId: t2,
      endpointId: epHighMax.id,
      seq: 1,
      state: 'IN_FLIGHT',
      attemptCount: 1,
      leaseUntil: new Date(Date.now() - 10000),
    });

    const recoveredCount = await recoverExpiredLeases();
    expect(recoveredCount).toBe(2);

    const checkRows = await query(
      'SELECT id, state, attempt_count FROM deliveries WHERE id = ANY($1::uuid[])',
      [[dLow.id, dHigh.id]]
    );
    const byId = new Map(checkRows.rows.map((r) => [r.id, r]));
    expect(byId.get(dLow.id).state).toBe('DEAD');
    expect(byId.get(dLow.id).attempt_count).toBe(2);
    expect(byId.get(dHigh.id).state).toBe('RETRYING');
    expect(byId.get(dHigh.id).attempt_count).toBe(2);
  });
});
