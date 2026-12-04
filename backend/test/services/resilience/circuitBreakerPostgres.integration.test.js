/**
 * Real PostgreSQL Integration Tests: Circuit Breaker Concurrency, Probe Claiming & Fencing.
 *
 * Verifies actual PostgreSQL row-level atomic behavior (not mocked SQL):
 * 1. Atomic OPEN -> HALF_OPEN single recovery probe claiming across concurrent callers.
 * 2. Expired HALF_OPEN probe lease reclamation and stale-probe outcome fencing.
 * 3. Concurrent failures from CLOSED snapshots increment consecutive_failures without lost updates
 *    and open the circuit accurately at threshold.
 * 4. Stale pre-OPEN CLOSED outcomes cannot overwrite active OPEN or HALF_OPEN circuit state.
 * 5. Explicit releaseCircuitProbe unlocks an interrupted probe immediately for the next attempt.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import crypto from 'crypto';
import { query } from '../../../src/config/database.js';
import { assertIsolatedTestDatabase } from '../../setup/testDbEnv.js';
import endpointRepository, {
  claimCircuitProbe,
  releaseCircuitProbe,
  saveCircuit,
} from '../../../src/repositories/jdbc/endpointRepository.js';
import {
  shouldAttempt,
  recordResult,
  releaseProbe,
  clear as clearCircuitBreaker,
} from '../../../src/services/resilience/thresholdCircuitBreaker.js';
import { circuitState } from '../../../src/domain/circuitState.js';
import { deliveryOutcome } from '../../../src/domain/deliveryOutcome.js';

describe('Circuit Breaker PostgreSQL Atomic Integration Tests', { timeout: 30000 }, () => {
  let tenantId;
  const createdEndpointIds = [];

  beforeAll(async () => {
    await assertIsolatedTestDatabase(query);
    const uniqueKeyHash = crypto
      .createHash('sha256')
      .update(`cb-int-key-${Date.now()}-${Math.random()}`)
      .digest('hex');

    const res = await query(
      `INSERT INTO tenants (name, api_key_hash) VALUES ($1, $2) RETURNING id`,
      ['CircuitBreaker Postgres Test Tenant', uniqueKeyHash]
    );
    tenantId = res.rows[0].id;
  });

  afterEach(async () => {
    clearCircuitBreaker();
    if (createdEndpointIds.length > 0) {
      await query(`DELETE FROM endpoints WHERE id = ANY($1::uuid[])`, [createdEndpointIds]);
      createdEndpointIds.length = 0;
    }
  });

  afterAll(async () => {
    clearCircuitBreaker();
    if (tenantId) {
      await query(`DELETE FROM endpoints WHERE tenant_id = $1`, [tenantId]);
      await query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
    }
  });

  async function createTestEndpoint() {
    const ep = await endpointRepository.insert(
      tenantId,
      'https://example.com/cb-hook',
      'whsec_cb_integration_secret',
      10
    );
    createdEndpointIds.push(ep.id);
    return ep;
  }

  it('allows strictly ONE caller to claim OPEN -> HALF_OPEN recovery probe across concurrent Postgres requests', async () => {
    const ep = await createTestEndpoint();
    const now = Date.now();
    const expiredUntil = new Date(now - 5000).toISOString();

    await query(
      `UPDATE endpoints SET circuit_state = 'OPEN', circuit_until = $2::timestamptz, consecutive_failures = 5 WHERE id = $1`,
      [ep.id, expiredUntil]
    );

    // Simulate 8 concurrent app instances racing to claim the recovery probe in PostgreSQL
    const results = await Promise.all(
      Array.from({ length: 8 }, () => claimCircuitProbe(ep.id, now, 30000))
    );

    const winners = results.filter(Boolean);
    expect(winners).toHaveLength(1);
    expect(winners[0].circuitState).toBe(circuitState.HALF_OPEN);
    expect(new Date(winners[0].circuitUntil).getTime()).toBeGreaterThan(now);

    const dbRow = await endpointRepository.findById(ep.id);
    expect(dbRow.circuitState).toBe(circuitState.HALF_OPEN);
  });

  it('accumulates concurrent CLOSED failures atomically in PostgreSQL without lost increments and ignores stale post-OPEN failures', async () => {
    const ep = await createTestEndpoint();
    const now = Date.now();

    // All 7 concurrent workers carry stale snapshot: CLOSED, consecutiveFailures = 0
    const staleSnapshot = {
      ...ep,
      circuitState: circuitState.CLOSED,
      circuitUntil: null,
      consecutiveFailures: 0,
    };

    const updates = await Promise.all(
      Array.from({ length: 7 }, (_, idx) =>
        recordResult(ep.id, deliveryOutcome.RETRY, staleSnapshot, now + idx)
      )
    );

    // Persist all 7 concurrent outcomes simultaneously against PostgreSQL
    await Promise.all(updates.map((upd) => saveCircuit(ep.id, upd)));

    const finalEp = await endpointRepository.findById(ep.id);
    expect(finalEp.circuitState).toBe(circuitState.OPEN);
    // 5 failures open the circuit; workers 6 & 7 are rejected by NOT (OPEN AND circuit_until > now)
    expect(finalEp.consecutiveFailures).toBe(5);
    expect(new Date(finalEp.circuitUntil).getTime()).toBeGreaterThan(now);
  });

  it('prevents stale pre-OPEN CLOSED success or failure from overwriting active OPEN or HALF_OPEN circuit', async () => {
    const ep = await createTestEndpoint();
    const now = Date.now();

    const closedSnapshot = {
      ...ep,
      circuitState: circuitState.CLOSED,
      circuitUntil: null,
      consecutiveFailures: 1,
    };

    // Newer failures open the circuit in Postgres
    const openUntil = new Date(now + 60000).toISOString();
    await query(
      `UPDATE endpoints SET circuit_state = 'OPEN', circuit_until = $2::timestamptz, consecutive_failures = 5 WHERE id = $1`,
      [ep.id, openUntil]
    );

    // Stale CLOSED worker finishes with SUCCESS -> must NOT overwrite OPEN back to CLOSED
    const staleSuccess = await recordResult(ep.id, deliveryOutcome.SUCCESS, closedSnapshot, now + 10);
    await saveCircuit(ep.id, staleSuccess);

    let dbRow = await endpointRepository.findById(ep.id);
    expect(dbRow.circuitState).toBe(circuitState.OPEN);
    expect(dbRow.consecutiveFailures).toBe(5);

    // Move circuit to active HALF_OPEN probe
    const activeProbeUntil = new Date(now + 90000).toISOString();
    await query(
      `UPDATE endpoints SET circuit_state = 'HALF_OPEN', circuit_until = $2::timestamptz, consecutive_failures = 5 WHERE id = $1`,
      [ep.id, activeProbeUntil]
    );

    // Stale CLOSED worker finishes with FAILURE -> must NOT trip active HALF_OPEN back to OPEN
    const staleFailure = await recordResult(ep.id, deliveryOutcome.RETRY, closedSnapshot, now + 20);
    await saveCircuit(ep.id, staleFailure);

    dbRow = await endpointRepository.findById(ep.id);
    expect(dbRow.circuitState).toBe(circuitState.HALF_OPEN);
    expect(dbRow.consecutiveFailures).toBe(5);
  });

  it('fences out an expired timed-out HALF_OPEN probe so it cannot clobber a newer replacement probe', async () => {
    const ep = await createTestEndpoint();
    const t0 = Date.now();

    // Put endpoint into expired OPEN and claim Probe 1 with short 1s lease
    await query(
      `UPDATE endpoints SET circuit_state = 'OPEN', circuit_until = $2::timestamptz, consecutive_failures = 5 WHERE id = $1`,
      [ep.id, new Date(t0 - 1000).toISOString()]
    );

    const probe1Endpoint = await claimCircuitProbe(ep.id, t0, 1000);
    expect(probe1Endpoint).not.toBeNull();

    // Advance past Probe 1's 1s lease: Probe 2 reclaims HALF_OPEN with fresh 30s lease
    const t1 = t0 + 2000;
    const probe2Endpoint = await claimCircuitProbe(ep.id, t1, 30000);
    expect(probe2Endpoint).not.toBeNull();
    expect(probe2Endpoint.circuitUntil).not.toBe(probe1Endpoint.circuitUntil);

    // Timed-out Probe 1 wakes up late with SUCCESS -> fenced out by circuit_until mismatch
    const staleProbe1Success = await recordResult(ep.id, deliveryOutcome.SUCCESS, probe1Endpoint, t1 + 10);
    await saveCircuit(ep.id, staleProbe1Success);

    let dbRow = await endpointRepository.findById(ep.id);
    expect(dbRow.circuitState).toBe(circuitState.HALF_OPEN);
    expect(dbRow.circuitUntil).toBe(probe2Endpoint.circuitUntil);

    // Active Probe 2 fails -> atomically transitions HALF_OPEN -> OPEN cleanly
    const probe2Failure = await recordResult(ep.id, deliveryOutcome.RETRY, probe2Endpoint, t1 + 20);
    await saveCircuit(ep.id, probe2Failure);

    dbRow = await endpointRepository.findById(ep.id);
    expect(dbRow.circuitState).toBe(circuitState.OPEN);
    expect(dbRow.consecutiveFailures).toBe(6);
  });

  it('releases DB probe lock via releaseCircuitProbe on cancellation so a subsequent probe succeeds immediately', async () => {
    const ep = await createTestEndpoint();
    const now = Date.now();

    await query(
      `UPDATE endpoints SET circuit_state = 'OPEN', circuit_until = $2::timestamptz, consecutive_failures = 5 WHERE id = $1`,
      [ep.id, new Date(now - 100).toISOString()]
    );

    // Acquire local + DB probe lock
    expect(await shouldAttempt(ep.id, { ...ep, circuitState: circuitState.OPEN, circuitUntil: new Date(now - 100).toISOString() }, now)).toBe(true);
    const claimed = await claimCircuitProbe(ep.id, now, 30000);
    expect(claimed.circuitState).toBe(circuitState.HALF_OPEN);

    // Second concurrent attempt blocked both locally and in DB
    expect(await claimCircuitProbe(ep.id, now + 5, 30000)).toBeNull();

    // Cancellation releases local + DB probe lock
    releaseProbe(ep.id);
    const released = await releaseCircuitProbe(ep.id, claimed.circuitUntil, new Date(now + 10).toISOString());
    expect(released.circuitState).toBe(circuitState.OPEN);

    // Next attempt immediately claims and succeeds -> CLOSED
    const reclaimed = await claimCircuitProbe(ep.id, now + 20, 30000);
    expect(reclaimed).not.toBeNull();
    expect(reclaimed.circuitState).toBe(circuitState.HALF_OPEN);

    const successUpdate = await recordResult(ep.id, deliveryOutcome.SUCCESS, reclaimed, now + 30);
    await saveCircuit(ep.id, successUpdate);

    const finalEp = await endpointRepository.findById(ep.id);
    expect(finalEp.circuitState).toBe(circuitState.CLOSED);
    expect(finalEp.consecutiveFailures).toBe(0);
    expect(finalEp.circuitUntil).toBeNull();
  });
});
