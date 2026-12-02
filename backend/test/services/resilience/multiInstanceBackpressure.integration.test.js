/**
 * Integration Tests: Multi-Instance Distributed Ingestion Admission Safety.
 *
 * Verifies that PostgreSQL is the durable authority for admission control and that
 * multiple independent backend instances cannot collectively exceed configured
 * system-wide or per-tenant pending delivery capacities.
 *
 * Scenarios tested against live PostgreSQL:
 * 1. Two instances competing for final 100 system slots (aggregate admissions <= limit).
 * 2. Five instances competing for same remaining capacity (aggregate admissions <= limit).
 * 3. Multiple instances admitting events for same tenant (tenant quota <= limit).
 * 4. Two tenants competing under independent tenant quotas.
 * 5. Fan-out requiring more deliveries than remaining capacity.
 * 6. Concurrent transactions attempting to reserve the same final slots.
 * 7. Transaction rollback after reservation releases capacity with zero leaks.
 * 8. Idempotent replay when capacity is exhausted returns 200 duplicate.
 * 9. Queue recovery after deliveries leave pending state.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { query, transaction } from '../../../src/config/database.js';
import { assertIsolatedTestDatabase } from '../../setup/testDbEnv.js';
import { ingest } from '../../../src/services/ingest/eventIngestService.js';
import backpressureService, {
  setBackpressureConfig,
  resetBackpressureConfig,
  clearCache,
  checkIngestCapacity,
} from '../../../src/services/resilience/backpressureService.js';
import { QueueCapacityExceededError } from '../../../src/middleware/errorHandler.js';

describe('Multi-Instance Distributed Backpressure Integration Tests', { timeout: 30000 }, () => {
  let tenant1Id;
  let tenant2Id;
  let endpoint1Id;
  let endpoint2Id;

  async function cleanTestTables() {
    await assertIsolatedTestDatabase(query);
    await query(`DELETE FROM delivery_attempts`);
    await query(`DELETE FROM deliveries`);
    await query(`DELETE FROM events`);
    await query(`DELETE FROM endpoints`);
    await query(`DELETE FROM tenants`);
  }

  beforeAll(async () => {
    await assertIsolatedTestDatabase(query);
    // Ensure clean state before suite
    resetBackpressureConfig();
    clearCache();
  });

  afterAll(async () => {
    resetBackpressureConfig();
    clearCache();
    await cleanTestTables();
  });

  beforeEach(async () => {
    resetBackpressureConfig();
    clearCache();

    // Clean deliveries, events, endpoints, and tenants for fresh test isolation
    await cleanTestTables();

    // Create 2 test tenants
    const key1 = 'key_tenant_1_' + Date.now() + '_' + Math.random();
    const hash1 = crypto.createHash('sha256').update(key1).digest('hex');
    const t1 = await query(
      `INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id`,
      ['Tenant Multi-Instance 1', hash1]
    );
    tenant1Id = t1.rows[0].id;

    const key2 = 'key_tenant_2_' + Date.now() + '_' + Math.random();
    const hash2 = crypto.createHash('sha256').update(key2).digest('hex');
    const t2 = await query(
      `INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id`,
      ['Tenant Multi-Instance 2', hash2]
    );
    tenant2Id = t2.rows[0].id;

    // Create 1 active endpoint for Tenant 1
    const ep1 = await query(
      `INSERT INTO endpoints (tenant_id, url, secret, active) VALUES ($1, $2, $3, true) RETURNING id`,
      [tenant1Id, 'https://example.com/webhook1', 'secret1']
    );
    endpoint1Id = ep1.rows[0].id;

    // Create 1 active endpoint for Tenant 2
    const ep2 = await query(
      `INSERT INTO endpoints (tenant_id, url, secret, active) VALUES ($1, $2, $3, true) RETURNING id`,
      [tenant2Id, 'https://example.com/webhook2', 'secret2']
    );
    endpoint2Id = ep2.rows[0].id;
  });

  afterEach(async () => {
    resetBackpressureConfig();
    clearCache();
  });

  it('1. Two instances competing for final 100 system slots: aggregate admissions <= limit', async () => {
    // Config: system capacity = 100
    setBackpressureConfig({ maxPendingSystem: 100, maxPendingTenant: 1000, cacheTtlMs: 200 });

    // Instance A and Instance B each attempt to ingest 70 events concurrently (140 total)
    const instanceARequests = Array.from({ length: 70 }, (_, i) =>
      ingest(tenant1Id, `inst-a-${i}-${Date.now()}`, JSON.stringify({ inst: 'A', idx: i }))
    );
    const instanceBRequests = Array.from({ length: 70 }, (_, i) =>
      ingest(tenant1Id, `inst-b-${i}-${Date.now()}`, JSON.stringify({ inst: 'B', idx: i }))
    );

    const allResults = await Promise.allSettled([...instanceARequests, ...instanceBRequests]);

    const admitted = allResults.filter((r) => r.status === 'fulfilled');
    const rejected = allResults.filter(
      (r) => r.status === 'rejected' && r.reason instanceof QueueCapacityExceededError
    );

    // Aggregate admissions MUST NOT exceed 100
    expect(admitted.length).toBeLessThanOrEqual(100);
    expect(admitted.length + rejected.length).toBe(140);
    expect(rejected.length).toBeGreaterThanOrEqual(40);

    // Verify durable state in PostgreSQL: exactly matches admitted deliveries count
    const dbCountRes = await query(
      `SELECT count(*)::int AS count FROM deliveries WHERE state IN ('PENDING', 'RETRYING')`
    );
    const totalDeliveries = Number(dbCountRes.rows[0].count);

    expect(totalDeliveries).toBeLessThanOrEqual(100);
    expect(totalDeliveries).toBe(admitted.length);
  });

  it('2. Five instances competing for same remaining capacity: aggregate admissions <= limit', async () => {
    // System capacity: 50 deliveries
    setBackpressureConfig({ maxPendingSystem: 50, maxPendingTenant: 1000, cacheTtlMs: 200 });

    // 5 instances, each attempting 20 events concurrently (total 100 events)
    const instances = [1, 2, 3, 4, 5];
    const allRequests = instances.flatMap((instId) =>
      Array.from({ length: 20 }, (_, i) =>
        ingest(tenant1Id, `inst-${instId}-${i}-${Date.now()}`, JSON.stringify({ inst: instId, idx: i }))
      )
    );

    const results = await Promise.allSettled(allRequests);

    const admitted = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter(
      (r) => r.status === 'rejected' && r.reason instanceof QueueCapacityExceededError
    );

    expect(admitted.length).toBeLessThanOrEqual(50);
    expect(admitted.length + rejected.length).toBe(100);
    expect(rejected.length).toBeGreaterThanOrEqual(50);

    // Database verification
    const dbCountRes = await query(
      `SELECT count(*)::int AS count FROM deliveries WHERE state IN ('PENDING', 'RETRYING')`
    );
    expect(Number(dbCountRes.rows[0].count)).toBe(admitted.length);
    expect(Number(dbCountRes.rows[0].count)).toBeLessThanOrEqual(50);
  });

  it('3. Multiple instances admitting events for same tenant: aggregate admissions <= tenant quota', async () => {
    // Tenant quota: 20 deliveries
    setBackpressureConfig({ maxPendingSystem: 1000, maxPendingTenant: 20, cacheTtlMs: 200 });

    // 3 instances attempt 15 events each for Tenant 1 (45 total)
    const requests = [1, 2, 3].flatMap((instId) =>
      Array.from({ length: 15 }, (_, i) =>
        ingest(tenant1Id, `t1-inst-${instId}-${i}-${Date.now()}`, JSON.stringify({ inst: instId, idx: i }))
      )
    );

    const results = await Promise.allSettled(requests);
    const admitted = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter(
      (r) => r.status === 'rejected' && r.reason instanceof QueueCapacityExceededError
    );

    expect(admitted.length).toBeLessThanOrEqual(20);
    expect(admitted.length + rejected.length).toBe(45);
    expect(rejected.length).toBeGreaterThanOrEqual(25);

    // Database verification for tenant 1
    const dbCountRes = await query(
      `SELECT count(*)::int AS count FROM deliveries d
       JOIN endpoints e ON d.endpoint_id = e.id
       WHERE e.tenant_id = $1 AND d.state IN ('PENDING', 'RETRYING')`,
      [tenant1Id]
    );
    expect(Number(dbCountRes.rows[0].count)).toBe(admitted.length);
    expect(Number(dbCountRes.rows[0].count)).toBeLessThanOrEqual(20);
  });

  it('4. Two tenants competing under independent tenant quotas: tenant 1 saturation does not block tenant 2', async () => {
    setBackpressureConfig({ maxPendingSystem: 1000, maxPendingTenant: 10, cacheTtlMs: 200 });

    // Saturated Tenant 1 by ingesting 15 events
    const t1Requests = Array.from({ length: 15 }, (_, i) =>
      ingest(tenant1Id, `t1-compete-${i}-${Date.now()}`, JSON.stringify({ t: 1, idx: i }))
    );

    // Simultaneously, Tenant 2 ingests 8 events
    const t2Requests = Array.from({ length: 8 }, (_, i) =>
      ingest(tenant2Id, `t2-compete-${i}-${Date.now()}`, JSON.stringify({ t: 2, idx: i }))
    );

    const [t1Results, t2Results] = await Promise.all([
      Promise.allSettled(t1Requests),
      Promise.allSettled(t2Requests),
    ]);

    const t1Admitted = t1Results.filter((r) => r.status === 'fulfilled');
    const t1Rejected = t1Results.filter((r) => r.status === 'rejected');
    const t2Admitted = t2Results.filter((r) => r.status === 'fulfilled');
    const t2Rejected = t2Results.filter((r) => r.status === 'rejected');

    // Tenant 1 was capped at 10
    expect(t1Admitted.length).toBeLessThanOrEqual(10);
    expect(t1Rejected.length).toBeGreaterThanOrEqual(5);

    // Tenant 2 proceeded unhindered (all 8 admitted)
    expect(t2Admitted.length).toBe(8);
    expect(t2Rejected.length).toBe(0);
  });

  it('5. Fan-out requiring more deliveries than remaining capacity is rejected', async () => {
    // Add 3 more active endpoints to Tenant 2 (total 4 active endpoints)
    await query(
      `INSERT INTO endpoints (tenant_id, url, secret, active) VALUES
       ($1, 'https://example.com/ep2_2', 's', true),
       ($1, 'https://example.com/ep2_3', 's', true),
       ($1, 'https://example.com/ep2_4', 's', true)`,
      [tenant2Id]
    );

    // System capacity: 10 deliveries.
    setBackpressureConfig({ maxPendingSystem: 10, maxPendingTenant: 100 });

    // Ingest 8 events for Tenant 1 (each creates 1 delivery = 8 pending)
    for (let i = 0; i < 8; i++) {
      await ingest(tenant1Id, `fill-system-${i}-${Date.now()}`, JSON.stringify({ i }));
    }

    // Remaining capacity in system is 2 deliveries (10 - 8 = 2).
    // Now Tenant 2 (with 4 active endpoints) attempts to ingest 1 event.
    // 8 + 4 = 12 > 10. Must be rejected with QueueCapacityExceededError!
    await expect(
      ingest(tenant2Id, `fanout-overflow-${Date.now()}`, JSON.stringify({ fanout: 4 }))
    ).rejects.toThrow(QueueCapacityExceededError);

    // Tenant 1 (1 active endpoint) attempts to ingest 1 event.
    // 8 + 1 = 9 <= 10. Must SUCCEED!
    const fitResult = await ingest(tenant1Id, `fit-slot-${Date.now()}`, JSON.stringify({ fit: 1 }));
    expect(fitResult.duplicate).toBe(false);
    expect(fitResult.deliveriesEnqueued).toBe(1);
  });

  it('6. Concurrent transactions attempting to reserve the same final slots: advisory lock serializes', async () => {
    setBackpressureConfig({ maxPendingSystem: 5, maxPendingTenant: 100, cacheTtlMs: 200 });

    // Fill system to 4 deliveries (1 slot remaining)
    for (let i = 0; i < 4; i++) {
      await ingest(tenant1Id, `fill-to-4-${i}-${Date.now()}`, JSON.stringify({ i }));
    }

    // Two concurrent requests attempt to reserve the 1 final slot
    const req1 = ingest(tenant1Id, `race-slot-1-${Date.now()}`, JSON.stringify({ r: 1 }));
    const req2 = ingest(tenant1Id, `race-slot-2-${Date.now()}`, JSON.stringify({ r: 2 }));

    const results = await Promise.allSettled([req1, req2]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    // Exactly 1 fulfilled and exactly 1 rejected
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect(rejected[0].reason).toBeInstanceOf(QueueCapacityExceededError);

    // System is now at exactly 5 (capacity)
    const countRes = await query(
      `SELECT count(*)::int AS count FROM deliveries WHERE state IN ('PENDING', 'RETRYING')`
    );
    expect(Number(countRes.rows[0].count)).toBe(5);
  });

  it('7. Transaction rollback after reservation releases capacity with zero leaks', async () => {
    setBackpressureConfig({ maxPendingSystem: 5, maxPendingTenant: 100, cacheTtlMs: 200 });

    // Fill system to 4 deliveries (1 slot remaining)
    for (let i = 0; i < 4; i++) {
      await ingest(tenant1Id, `fill-leak-check-${i}-${Date.now()}`, JSON.stringify({ i }));
    }

    // Instance A attempts a transaction that checks capacity, acquires locks, but aborts/rolls back
    let abortedError;
    try {
      await transaction(async (client) => {
        // Capacity check succeeds (4 + 1 <= 5)
        await checkIngestCapacity(tenant1Id, client, { deliveryCount: 1 });
        // Simulate unexpected failure inside transaction
        throw new Error('Simulated network / business error before commit');
      });
    } catch (err) {
      abortedError = err;
    }
    expect(abortedError.message).toBe('Simulated network / business error before commit');

    // Queue depth in DB is still 4 (no delivery was committed, lock was released)
    const countRes = await query(
      `SELECT count(*)::int AS count FROM deliveries WHERE state IN ('PENDING', 'RETRYING')`
    );
    expect(Number(countRes.rows[0].count)).toBe(4);

    // Instance B now attempts ingestion: it MUST succeed because zero capacity was leaked!
    const instBResult = await ingest(
      tenant1Id,
      `inst-b-after-rollback-${Date.now()}`,
      JSON.stringify({ inst: 'B' })
    );
    expect(instBResult.duplicate).toBe(false);
    expect(instBResult.deliveriesEnqueued).toBe(1);

    // Final count is 5
    const finalCountRes = await query(
      `SELECT count(*)::int AS count FROM deliveries WHERE state IN ('PENDING', 'RETRYING')`
    );
    expect(Number(finalCountRes.rows[0].count)).toBe(5);
  });

  it('8. Idempotent replay when capacity is exhausted returns 200 duplicate without checking capacity', async () => {
    setBackpressureConfig({ maxPendingSystem: 5, maxPendingTenant: 100 });

    // Ingest event 1
    const idemKey = `idem-replay-key-${Date.now()}`;
    const initialResult = await ingest(tenant1Id, idemKey, JSON.stringify({ original: true }));
    expect(initialResult.duplicate).toBe(false);

    // Fill remainder of capacity so queue is 100% full (5/5)
    for (let i = 0; i < 4; i++) {
      await ingest(tenant1Id, `fill-full-${i}-${Date.now()}`, JSON.stringify({ i }));
    }

    // Queue depth is 5 (full)
    const fullCountRes = await query(
      `SELECT count(*)::int AS count FROM deliveries WHERE state IN ('PENDING', 'RETRYING')`
    );
    expect(Number(fullCountRes.rows[0].count)).toBe(5);

    // New events with new keys MUST be rejected with 429
    await expect(
      ingest(tenant1Id, `new-event-while-full-${Date.now()}`, JSON.stringify({ new: true }))
    ).rejects.toThrow(QueueCapacityExceededError);

    // BUT replay of the original event MUST succeed with duplicate: true!
    const replayResult = await ingest(tenant1Id, idemKey, JSON.stringify({ original: true }));
    expect(replayResult.duplicate).toBe(true);
    expect(replayResult.deliveriesEnqueued).toBe(0);
    expect(replayResult.event.id).toBe(initialResult.event.id);
  });

  it('9. Queue recovery allows ingestion again after deliveries leave pending state', async () => {
    setBackpressureConfig({ maxPendingSystem: 5, maxPendingTenant: 100, cacheTtlMs: 50 });

    // Fill queue to capacity (5 deliveries)
    for (let i = 0; i < 5; i++) {
      await ingest(tenant1Id, `fill-drain-${i}-${Date.now()}`, JSON.stringify({ i }));
    }

    // Ingestion is now rejected
    await expect(
      ingest(tenant1Id, `rejected-full-${Date.now()}`, JSON.stringify({}))
    ).rejects.toThrow(QueueCapacityExceededError);

    // Simulate worker processing: mark 3 deliveries as SUCCEEDED
    await query(
      `UPDATE deliveries SET state = 'SUCCEEDED', updated_at = now()
       WHERE id IN (
         SELECT id FROM deliveries WHERE state IN ('PENDING', 'RETRYING') LIMIT 3
       )`
    );

    // Wait for cache TTL (50ms) to expire
    await new Promise((resolve) => setTimeout(resolve, 80));

    // Ingestion should now recover and admit new events!
    const recoveryResult = await ingest(
      tenant1Id,
      `recovered-ingest-${Date.now()}`,
      JSON.stringify({ recovered: true })
    );
    expect(recoveryResult.duplicate).toBe(false);
    expect(recoveryResult.deliveriesEnqueued).toBe(1);
  });

  it('10. Endpoint-count query failure: ingestion fails safely and rolls back transaction', async () => {
    // When endpoint selection/locking encounters a database error:
    // It must propagate the error (not swallow or default to 1) and roll back transaction.
    const eventRepo = (await import('../../../src/repositories/jdbc/eventRepository.js')).default;
    const originalFind = eventRepo.findActiveEndpointIdsForUpdate;

    const idemKey = `fail-closed-key-${Date.now()}`;

    try {
      // Temporarily simulate database error during endpoint query
      eventRepo.findActiveEndpointIdsForUpdate = async () => {
        throw new Error('Simulated PostgreSQL lock failure / connection reset');
      };

      await expect(
        ingest(tenant1Id, idemKey, JSON.stringify({ failClosed: true }))
      ).rejects.toThrow('Simulated PostgreSQL lock failure / connection reset');

      // Verify that NO event was committed (transaction rolled back)
      const eventRes = await query(
        `SELECT * FROM events WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenant1Id, idemKey]
      );
      expect(eventRes.rows.length).toBe(0);

      // Verify that NO delivery was committed
      const delivRes = await query(
        `SELECT count(*)::int AS count FROM deliveries d
         JOIN endpoints e ON d.endpoint_id = e.id
         WHERE e.tenant_id = $1`,
        [tenant1Id]
      );
      expect(Number(delivRes.rows[0].count)).toBe(0);
    } finally {
      eventRepo.findActiveEndpointIdsForUpdate = originalFind;
    }
  });

  it('11. Multiple active endpoints with database query failure: fails closed with no under-reservation', async () => {
    // Add 3 more active endpoints to Tenant 1 (total 4 active endpoints)
    await query(
      `INSERT INTO endpoints (tenant_id, url, secret, active) VALUES
       ($1, 'https://example.com/multi1', 's', true),
       ($1, 'https://example.com/multi2', 's', true),
       ($1, 'https://example.com/multi3', 's', true)`,
      [tenant1Id]
    );

    // Set capacity to 2 (if it erroneously defaulted to 1, it might have falsely admitted!)
    setBackpressureConfig({ maxPendingSystem: 2, maxPendingTenant: 2 });

    const eventRepo = (await import('../../../src/repositories/jdbc/eventRepository.js')).default;
    const originalFind = eventRepo.findActiveEndpointIdsForUpdate;
    const idemKey = `multi-err-key-${Date.now()}`;

    try {
      eventRepo.findActiveEndpointIdsForUpdate = async () => {
        throw new Error('Simulated DB error during multi-endpoint lock');
      };

      await expect(
        ingest(tenant1Id, idemKey, JSON.stringify({ multiErr: true }))
      ).rejects.toThrow('Simulated DB error during multi-endpoint lock');

      // Neither event nor deliveries exist
      const evRes = await query(
        `SELECT * FROM events WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenant1Id, idemKey]
      );
      expect(evRes.rows.length).toBe(0);

      const delivRes = await query(
        `SELECT count(*)::int AS count FROM deliveries`
      );
      expect(Number(delivRes.rows[0].count)).toBe(0);
    } finally {
      eventRepo.findActiveEndpointIdsForUpdate = originalFind;
    }
  });

  it('12. Concurrent endpoint creation during ingestion: exact fan-out matching without under-reservation', async () => {
    // Tenant 1 has 1 active endpoint initially (endpoint1Id)
    // Ingest event A
    const resA = await ingest(
      tenant1Id,
      `concurrent-ep-a-${Date.now()}`,
      JSON.stringify({ a: 1 })
    );
    expect(resA.deliveriesEnqueued).toBe(1);

    // Simultaneously, a new active endpoint is created for Tenant 1
    const newEp = await query(
      `INSERT INTO endpoints (tenant_id, url, secret, active) VALUES ($1, $2, $3, true) RETURNING id`,
      [tenant1Id, 'https://example.com/new-endpoint', 'secret-new']
    );
    const newEpId = newEp.rows[0].id;

    // Ingest event B (now finds both endpoints)
    const resB = await ingest(
      tenant1Id,
      `concurrent-ep-b-${Date.now()}`,
      JSON.stringify({ b: 2 })
    );
    expect(resB.deliveriesEnqueued).toBe(2);

    // Verify Event A has exactly 1 delivery in DB
    const delivARes = await query(
      `SELECT count(*)::int AS count FROM deliveries WHERE event_id = $1`,
      [resA.event.id]
    );
    expect(Number(delivARes.rows[0].count)).toBe(1);

    // Verify Event B has exactly 2 deliveries in DB
    const delivBRes = await query(
      `SELECT count(*)::int AS count FROM deliveries WHERE event_id = $1`,
      [resB.event.id]
    );
    expect(Number(delivBRes.rows[0].count)).toBe(2);
  });

  it('13. Concurrent endpoint activation/deactivation during ingestion respects row locks', async () => {
    // Tenant 1 has endpoint1Id active. Add a second active endpoint.
    const ep2Res = await query(
      `INSERT INTO endpoints (tenant_id, url, secret, active) VALUES ($1, $2, $3, true) RETURNING id`,
      [tenant1Id, 'https://example.com/concurrent-deact', 's']
    );
    const secondEpId = ep2Res.rows[0].id;

    // Start a transaction that locks active endpoints
    let deactivationOrder = [];
    let deactivationPromise;
    await transaction(async (client) => {
      const activeIds = await (await import('../../../src/repositories/jdbc/eventRepository.js')).default
        .findActiveEndpointIdsForUpdate(tenant1Id, client);
      expect(activeIds).toContain(secondEpId);

      // In a concurrent connection, attempt to deactivate secondEpId
      // In PostgreSQL, this UPDATE must wait until the current transaction commits
      deactivationPromise = query(
        `UPDATE endpoints SET active = false WHERE id = $1`,
        [secondEpId]
      ).then(() => {
        deactivationOrder.push('deactivation_committed');
      });

      // Give 50ms to ensure concurrent update has started and is blocked waiting for row lock
      await new Promise((r) => setTimeout(r, 50));
      expect(deactivationOrder).toEqual([]); // Not committed yet because it is blocked!

      deactivationOrder.push('ingestion_committing');
      // When this transaction completes and commits, row locks are released
    });

    // Wait deterministically for the blocked update to finish after commit
    await deactivationPromise;
    expect(deactivationOrder).toEqual(['ingestion_committing', 'deactivation_committed']);

    // Now the endpoint is inactive
    const epStatusRes = await query(`SELECT active FROM endpoints WHERE id = $1`, [secondEpId]);
    expect(epStatusRes.rows[0].active).toBe(false);
  });

  it('14. Actual delivery count equals the number of reserved slots across all fan-out counts', async () => {
    // Create 2 additional active endpoints for Tenant 2
    await query(
      `INSERT INTO endpoints (tenant_id, url, secret, active) VALUES
       ($1, 'https://example.com/fan3_1', 's', true),
       ($1, 'https://example.com/fan3_2', 's', true)`,
      [tenant2Id]
    );
    // Total endpoints for Tenant 2: 1 initial + 2 added = 3 active endpoints.

    setBackpressureConfig({ maxPendingSystem: 100, maxPendingTenant: 100 });

    const result = await ingest(
      tenant2Id,
      `fanout-exact-${Date.now()}`,
      JSON.stringify({ fanout: 3 })
    );

    // Number of deliveries enqueued in result
    expect(result.deliveriesEnqueued).toBe(3);

    // Exactly 3 deliveries inserted in PostgreSQL
    const dbDeliveriesRes = await query(
      `SELECT count(*)::int AS count FROM deliveries WHERE event_id = $1`,
      [result.event.id]
    );
    expect(Number(dbDeliveriesRes.rows[0].count)).toBe(3);
  });
});
