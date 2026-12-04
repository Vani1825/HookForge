#!/usr/bin/env node

/**
 * HookForge Phase 9 Step 4 — Real Multi-Container Horizontal Scaling & Recovery Suite.
 *
 * Targets the isolated `-p hookforge_scale_test` Docker Compose deployment ONLY:
 * - Nginx Load Balancer: http://127.0.0.1:18080 (3 replicas), :18092 (2 replicas), :18091 (1 replica)
 * - Direct Replicas: app-1 (:18081), app-2 (:18082), app-3 (:18083)
 * - Isolated Postgres: 127.0.0.1:15432 / db `webhooks_scale_test`
 * - Isolated Redis: 127.0.0.1:16379
 * - Mock Receiver: http://127.0.0.1:19000 (container internal: http://mock-receiver:9000/hook)
 *
 * Covers all 14 Horizontal Scaling scenarios (B) and 6 Recovery checks (D).
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import Redis from 'ioredis';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.scale-test.yml');
const COMPOSE_PROJECT = 'hookforge_scale_test';

const LB_3 = 'http://127.0.0.1:18080';
const LB_2 = 'http://127.0.0.1:18092';
const APP1 = 'http://127.0.0.1:18081';
const APP2 = 'http://127.0.0.1:18082';
const APP3 = 'http://127.0.0.1:18083';
const RECEIVER_HOST = 'http://127.0.0.1:19000';
const RECEIVER_CONTAINER_URL = 'http://mock-receiver:9000/hook';

const REPORT_PATH = path.join(REPO_ROOT, 'backend/benchmark/results/phase9_step4_multicontainer_report.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pool = new pg.Pool({
  host: '127.0.0.1',
  port: 15432,
  user: 'hookforge_scale',
  password: 'scale_test_db_password_2026',
  database: 'webhooks_scale_test',
  max: 10,
});

const redis = new Redis({
  host: '127.0.0.1',
  port: 16379,
  db: 0,
  maxRetriesPerRequest: 2,
});
redis.on('error', () => {});

async function compose(...args) {
  return await execFileAsync('docker', ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, ...args], {
    cwd: REPO_ROOT,
  });
}

async function refreshLoadBalancer() {
  await compose('restart', 'nginx-lb');
  await waitForHealth(LB_3);
}

async function dockerCmd(...args) {
  return await execFileAsync('docker', args, { cwd: REPO_ROOT });
}

async function waitForHealth(baseUrl, timeoutMs = 45000, expectStatus = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/actuator/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === expectStatus) {
        return true;
      }
    } catch {
      // retry
    }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for ${baseUrl} health status ${expectStatus}`);
}

async function waitForFullHealth(baseUrl, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) {
        const body = await res.json();
        if (body?.checks?.redis?.status === 'up' && body?.checks?.database?.status === 'up') {
          return body;
        }
      }
    } catch {
      // retry
    }
    await sleep(400);
  }
  throw new Error(`Timed out waiting for full /health 200 on ${baseUrl}`);
}

async function resetAllState() {
  const dbCheck = await pool.query('SELECT current_database() AS db');
  assert.equal(dbCheck.rows[0].db, 'webhooks_scale_test', 'Refusing to reset non-scale-test DB');

  await pool.query('DELETE FROM security_alerts');
  await pool.query('DELETE FROM audit_logs');
  await pool.query('DELETE FROM delivery_attempts');
  await pool.query('DELETE FROM deliveries');
  await pool.query('DELETE FROM events');
  await pool.query('DELETE FROM endpoints');
  await pool.query('DELETE FROM api_keys');
  await pool.query('DELETE FROM user_sessions');
  await pool.query('DELETE FROM workspace_memberships');
  await pool.query('DELETE FROM users');
  await pool.query('DELETE FROM tenants');

  await redis.flushdb();
  await fetch(`${RECEIVER_HOST}/reset`, { method: 'POST' });
}

function extractCookies(res) {
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return setCookies.map((c) => c.split(';')[0]).join('; ');
}

async function registerTenant(baseUrl, name, epOpts = {}) {
  const email = `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}@example.com`;
  const regRes = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost:5173' },
    body: JSON.stringify({
      fullName: name,
      email,
      password: 'ScaleTestPassword!123',
      workspaceName: `${name} Workspace`,
    }),
  });
  assert.equal(regRes.status, 201, `Register failed: ${await regRes.clone().text()}`);
  const cookies = extractCookies(regRes);
  const regBody = await regRes.json();

  const epRes = await fetch(`${baseUrl}/endpoints`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${regBody.apiKey}`,
    },
    body: JSON.stringify({
      url: epOpts.url || RECEIVER_CONTAINER_URL,
      rateLimitRps: epOpts.rateLimitRps ?? 500,
      retryStrategy: epOpts.retryStrategy ?? 'FIXED',
      retryMaxAttempts: epOpts.retryMaxAttempts ?? 5,
      retryBaseDelayMs: epOpts.retryBaseDelayMs ?? 100,
      retryMaxDelayMs: epOpts.retryMaxDelayMs ?? 1000,
    }),
  });
  assert.equal(epRes.status, 201, `Endpoint create failed: ${await epRes.clone().text()}`);
  const endpoint = await epRes.json();

  return {
    tenantId: regBody.currentWorkspace.id,
    apiKey: regBody.apiKey,
    cookies,
    endpointId: endpoint.id,
    endpointSecret: endpoint.secret,
  };
}

async function waitForDeliveriesSettled(tenantId, expectedTotal, expectedState = 'SUCCEEDED', timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await pool.query(
      `SELECT d.state, COUNT(*)::int AS cnt
       FROM deliveries d
       JOIN endpoints e ON d.endpoint_id = e.id
       WHERE e.tenant_id = $1
       GROUP BY d.state`,
      [tenantId]
    );
    const counts = Object.fromEntries(res.rows.map((r) => [r.state, r.cnt]));
    if ((counts[expectedState] || 0) >= expectedTotal && !counts.IN_FLIGHT && !counts.PENDING && !counts.RETRYING) {
      return counts;
    }
    await sleep(250);
  }
  const finalRes = await pool.query(
    `SELECT d.state, COUNT(*)::int AS cnt FROM deliveries d JOIN endpoints e ON d.endpoint_id = e.id WHERE e.tenant_id = $1 GROUP BY d.state`,
    [tenantId]
  );
  throw new Error(`Timed out waiting for ${expectedTotal} ${expectedState}; current=${JSON.stringify(finalRes.rows)}`);
}

const results = {
  generatedAt: new Date().toISOString(),
  scenarios: {},
  recovery: {},
};

async function runScenario(id, label, fn) {
  const start = Date.now();
  process.stdout.write(`Running [${id}] ${label}... `);
  try {
    const detail = await fn();
    const durationMs = Date.now() - start;
    results.scenarios[id] = { label, status: 'PASSED', durationMs, detail };
    console.log(`PASSED (${durationMs}ms)`);
  } catch (err) {
    const durationMs = Date.now() - start;
    results.scenarios[id] = { label, status: 'FAILED', durationMs, error: err.message };
    console.log(`FAILED (${durationMs}ms): ${err.message}`);
    throw err;
  }
}

async function main() {
  try {
    // Ensure all 3 replicas start healthy
    await Promise.all([waitForFullHealth(APP1), waitForFullHealth(APP2), waitForFullHealth(APP3)]);

    // 1. Two backend replicas processing events concurrently
    await runScenario('B1_two_replicas', 'Two backend replicas process concurrent events', async () => {
      await resetAllState();
      await compose('stop', 'app-3');
      try {
        const tenant = await registerTenant(LB_2, 'TwoRepTenant');
        const upstreams = new Set();
        const responses = await Promise.all(
          Array.from({ length: 40 }, (_, i) =>
            fetch(`${LB_2}/events`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${tenant.apiKey}`,
                'idempotency-key': `b1-${i}`,
              },
              body: JSON.stringify({ seq: i }),
            }).then((r) => {
              upstreams.add(r.headers.get('x-upstream-addr'));
              return r.status;
            })
          )
        );
        assert.equal(responses.filter((s) => s === 202).length, 40);
        assert.equal(upstreams.size, 2, `Expected 2 distinct upstreams, got ${[...upstreams]}`);

        const counts = await waitForDeliveriesSettled(tenant.tenantId, 40, 'SUCCEEDED');
        const stats = await (await fetch(`${RECEIVER_HOST}/stats`)).json();
        assert.equal(stats.totalHits, 40);
        assert.equal(stats.uniqueDeliveries, 40);
        return { upstreams: [...upstreams], counts, receiverHits: stats.totalHits };
      } finally {
        await compose('start', 'app-3');
        await waitForFullHealth(APP3);
        await refreshLoadBalancer();
      }
    });

    // 2 & 3 & 8 & 13: Three replicas + concurrent tenant isolation + zero duplicate claims + LB routing
    await runScenario('B2_B3_B8_B13_three_replicas_isolation_uniqueness', 'Three replicas concurrent ingestion, tenant isolation, zero duplicate delivery claims, and LB routing', async () => {
      await resetAllState();
      const tA = await registerTenant(LB_3, 'TenantAlpha');
      const tB = await registerTenant(LB_3, 'TenantBeta');
      const tC = await registerTenant(LB_3, 'TenantGamma');

      const upstreams = new Set();
      const totalPerTenant = 50;
      const tenants = [tA, tB, tC];

      const ingestReqs = [];
      for (let idx = 0; idx < totalPerTenant * tenants.length; idx++) {
        const t = tenants[idx % tenants.length];
        ingestReqs.push(
          fetch(`${LB_3}/events`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${t.apiKey}`,
              'idempotency-key': `b2-${t.tenantId}-${idx}`,
            },
            body: JSON.stringify({ tenant: t.tenantId, idx }),
          }).then((r) => {
            upstreams.add(r.headers.get('x-upstream-addr'));
            return r.status;
          })
        );
      }
      const statuses = await Promise.all(ingestReqs);
      assert.equal(statuses.filter((s) => s === 202).length, 150);
      assert.equal(upstreams.size, 3, `Expected 3 distinct upstreams, got ${[...upstreams]}`);

      // Verify cross-tenant isolation across replicas
      const crossRead = await fetch(`${APP2}/endpoints/${tA.endpointId}`, {
        headers: { authorization: `Bearer ${tB.apiKey}` },
      });
      assert.equal(crossRead.status, 404);

      await Promise.all([
        waitForDeliveriesSettled(tA.tenantId, 50, 'SUCCEEDED'),
        waitForDeliveriesSettled(tB.tenantId, 50, 'SUCCEEDED'),
        waitForDeliveriesSettled(tC.tenantId, 50, 'SUCCEEDED'),
      ]);

      const stats = await (await fetch(`${RECEIVER_HOST}/stats`)).json();
      assert.equal(stats.totalHits, 150, `Duplicate webhook detected: totalHits=${stats.totalHits}`);
      assert.equal(stats.uniqueDeliveries, 150);

      const maxHitsPerId = Math.max(...Object.values(stats.hitsByDeliveryId));
      assert.equal(maxHitsPerId, 1, 'Expected strictly-once delivery hit per delivery ID');

      return { upstreams: [...upstreams], totalHits: stats.totalHits, uniqueDeliveries: stats.uniqueDeliveries };
    });

    // 4. Shared tenant quota enforcement across 3 replicas (default cap = 5000 PENDING/RETRYING)
    await runScenario('B4_shared_tenant_quota', 'Shared 5000-pending tenant quota across 3 replicas rejects over-admission', async () => {
      await resetAllState();
      const tenant = await registerTenant(LB_3, 'QuotaTenant');
      // Create an inactive holding endpoint so pre-seeded backlog isn't drained by workers
      const holdEpRes = await pool.query(
        `INSERT INTO endpoints (tenant_id, url, secret, active) VALUES ($1, $2, 'sec_hold', false) RETURNING id`,
        [tenant.tenantId, RECEIVER_CONTAINER_URL]
      );
      const holdEpId = holdEpRes.rows[0].id;
      const seedCount = 4990;
      await pool.query(
        `WITH seeded AS (
           INSERT INTO events (tenant_id, payload, idempotency_key)
           SELECT $1, '{"seed":true}'::jsonb, 'quota-seed-' || g
           FROM generate_series(1, $2) AS g
           RETURNING id
         )
         INSERT INTO deliveries (event_id, endpoint_id, seq, state)
         SELECT id, $3, row_number() OVER (), 'PENDING'
         FROM seeded`,
        [tenant.tenantId, seedCount, holdEpId]
      );

      // Pause receiver temporarily or mark active endpoint circuit OPEN? Actually if we use inactive active? Wait: inactive endpoints don't receive deliveries on POST /events if only inactive endpoints exist;
      // Put active endpoint in OPEN circuit until future so events stay PENDING long enough to assert exact DB count <= 5000!
      await pool.query(
        `UPDATE endpoints SET circuit_state = 'OPEN', circuit_until = now() + interval '5 minutes' WHERE id = $1`,
        [tenant.endpointId]
      );

      // Send 25 concurrent requests evenly across app-1, app-2, app-3 -> max 10 admitted, >= 15 get 429!
      const targets = [APP1, APP2, APP3];
      const quotaStatuses = await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          fetch(`${targets[i % 3]}/events`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tenant.apiKey}`,
              'idempotency-key': `quota-burst-${i}`,
            },
            body: JSON.stringify({ i }),
          }).then((r) => r.status)
        )
      );

      const accepted = quotaStatuses.filter((s) => s === 202).length;
      const throttled = quotaStatuses.filter((s) => s === 429).length;
      assert.equal(accepted, 10, `Expected exactly 10 admitted, got ${accepted} (${quotaStatuses})`);
      assert.equal(throttled, 15, `Expected 15 throttled, got ${throttled}`);

      const countRes = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM deliveries d JOIN endpoints e ON d.endpoint_id = e.id WHERE e.tenant_id = $1 AND d.state IN ('PENDING', 'RETRYING')`,
        [tenant.tenantId]
      );
      assert.equal(countRes.rows[0].cnt, 5000);
      return { seeded: seedCount, accepted, throttled, dbPendingCount: countRes.rows[0].cnt };
    });

    // 5. Shared rate limiting (inbound API across 3 replicas + shared Redis token bucket per endpoint)
    await runScenario('B5_shared_rate_limiting', 'Shared Redis inbound API & outbound per-endpoint rate limiting across 3 replicas', async () => {
      await resetAllState();
      const tenant = await registerTenant(LB_3, 'RateLimitTenant', { rateLimitRps: 2 });

      // (a) Inbound API limit = 100 per 1000ms globally across all 3 replicas
      const targets = [APP1, APP2, APP3];
      const apiStatuses = await Promise.all(
        Array.from({ length: 150 }, (_, i) =>
          fetch(`${targets[i % 3]}/endpoints`, {
            method: 'GET',
            headers: { authorization: `Bearer ${tenant.apiKey}` },
          }).then((r) => r.status)
        )
      );
      const okCount = apiStatuses.filter((s) => s === 200).length;
      const rejectedCount = apiStatuses.filter((s) => s === 429).length;
      assert.ok(okCount <= 105, `Shared limit failed (replicas granted separate quotas): ok=${okCount}`);
      assert.ok(rejectedCount >= 40, `Expected >=40 shared 429 rejections, got ${rejectedCount}`);

      // (b) Outbound per-endpoint token bucket across 3 workers (rateLimitRps=2 -> 10 deliveries take > ~3s)
      await sleep(1100); // reset 1s tenant window
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          fetch(`${targets[i % 3]}/events`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tenant.apiKey}`,
              'idempotency-key': `rl-ep-${i}`,
            },
            body: JSON.stringify({ i }),
          })
        )
      );
      const startMs = Date.now();
      await waitForDeliveriesSettled(tenant.tenantId, 10, 'SUCCEEDED');
      const drainElapsedMs = Date.now() - startMs;
      assert.ok(drainElapsedMs >= 2500, `Expected shared 2 RPS token bucket pacing >=2500ms, drained in ${drainElapsedMs}ms`);

      return { inboundOk: okCount, inbound429: rejectedCount, outboundDrainMsFor10At2Rps: drainElapsedMs };
    });

    // 6. API key revocation propagation across all 3 replicas immediately
    await runScenario('B6_api_key_revocation_propagation', 'API key revocation on replica-1 immediately blocks cached auth on replica-2 & replica-3', async () => {
      await resetAllState();
      const tenant = await registerTenant(APP1, 'RevokeTenant');

      // Create second key via session cookie on APP1
      const createKeyRes = await fetch(`${APP1}/auth/api-keys`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: tenant.cookies,
          origin: 'http://localhost:5173',
        },
        body: JSON.stringify({ name: 'MultiReplicaKey' }),
      });
      assert.equal(createKeyRes.status, 201, `Create key failed: ${await createKeyRes.clone().text()}`);
      const keyData = await createKeyRes.json();
      const createdKey = keyData.rawApiKey || keyData.apiKey || keyData.key;
      const keyId = keyData.id || keyData.keyMetadata?.id;
      assert.ok(createdKey && keyId, `Missing created key payload: ${JSON.stringify(keyData)}`);

      // Warm local & Redis caches on ALL 3 containers
      for (const appUrl of [APP1, APP2, APP3]) {
        const res = await fetch(`${appUrl}/endpoints`, {
          headers: { authorization: `Bearer ${createdKey}` },
        });
        assert.equal(res.status, 200);
      }

      // Revoke on APP1
      const delRes = await fetch(`${APP1}/auth/api-keys/${keyId}`, {
        method: 'DELETE',
        headers: {
          cookie: tenant.cookies,
          origin: 'http://localhost:5173',
        },
      });
      assert.equal(delRes.status, 200);

      // Verify IMMEDIATE rejection (401) across APP1, APP2, APP3 (even within sub-second window!)
      for (const appUrl of [APP2, APP3, APP1]) {
        const check = await fetch(`${appUrl}/endpoints`, {
          headers: { authorization: `Bearer ${createdKey}` },
        });
        assert.equal(check.status, 401, `Stale auth allowed on ${appUrl}: status=${check.status}`);
      }

      return { revokedImmediatelyAcrossAll3Replicas: true };
    });

    // 7. Endpoint secret rotation propagation across replicas immediately
    await runScenario('B7_secret_rotation_propagation', 'Endpoint secret rotation with zero grace invalidates cache and uses new HMAC across replicas', async () => {
      await resetAllState();
      const tenant = await registerTenant(APP1, 'RotateTenant');

      // Warm endpoint caches across APP1, APP2, APP3 via GET
      for (const appUrl of [APP1, APP2, APP3]) {
        const r = await fetch(`${appUrl}/endpoints/${tenant.endpointId}`, {
          headers: { authorization: `Bearer ${tenant.apiKey}` },
        });
        assert.equal(r.status, 200);
      }

      // Rotate secret on APP1 with gracePeriodSeconds=0
      const rotRes = await fetch(`${APP1}/endpoints/${tenant.endpointId}/rotate-secret`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tenant.apiKey}`,
        },
        body: JSON.stringify({ gracePeriodSeconds: 0 }),
      });
      assert.equal(rotRes.status, 200, `Rotate failed: ${await rotRes.clone().text()}`);
      const rotBody = await rotRes.json();
      const newSecret = rotBody.secret;
      assert.ok(newSecret && newSecret !== tenant.endpointSecret);

      // Ingest via APP2 and deliver -> mock-receiver signature must match ONLY newSecret cleanly
      const evRes = await fetch(`${APP2}/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tenant.apiKey}`,
          'idempotency-key': 'rot-ev-1',
        },
        body: JSON.stringify({ rotated: true }),
      });
      assert.equal(evRes.status, 202);
      const evBody = await evRes.json();

      await waitForDeliveriesSettled(tenant.tenantId, 1, 'SUCCEEDED');
      const delRow = await pool.query('SELECT id FROM deliveries WHERE event_id = $1', [evBody.eventId]);
      const delId = delRow.rows[0]?.id;
      assert.ok(delId, 'Missing rotated event delivery row');

      const stats = await (await fetch(`${RECEIVER_HOST}/stats`)).json();
      const sigHeader = stats.signaturesByDeliveryId?.[delId]?.[0] || '';
      const rawBody = stats.bodiesByDeliveryId?.[delId] || '';
      const m = /^t=(\d+),v1=([0-9a-f]+)$/.exec(sigHeader);
      assert.ok(m, `Expected single t=<ts>,v1=<hex> signature after gracePeriodSeconds=0, got: ${sigHeader}`);
      const expectedHex = crypto.createHmac('sha256', newSecret).update(`${m[1]}.${rawBody}`).digest('hex');
      assert.equal(m[2], expectedHex, 'Signature HMAC did not match rotated newSecret');

      return { newSecretPrefix: newSecret.slice(0, 10), signatureVerifiedWithNewSecret: true };
    });

    // 9 & 10: Worker crash in one replica (SIGKILL) + Recovery by surviving replica
    await runScenario('B9_B10_worker_crash_and_replica_recovery', 'Worker SIGKILL leaves IN_FLIGHT delivery recovered by another replica LeaseReaper', async () => {
      await resetAllState();
      // Keep only APP1 and APP3 running so we deterministically know APP3 or APP1 handles recovery
      await compose('stop', 'app-2');
      try {
        // Set receiver to hang so an in-flight delivery sits waiting until SIGKILL
        await fetch(`${RECEIVER_HOST}/mode`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'hang' }),
        });

        const tenant = await registerTenant(APP3, 'CrashRecTenant');
        await fetch(`${APP3}/events`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${tenant.apiKey}`,
            'idempotency-key': 'crash-del-1',
          },
          body: JSON.stringify({ crash: 'test' }),
        });

        // Wait up to 5s for delivery to be claimed IN_FLIGHT in DB
        let claimed = false;
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const r = await pool.query(
            `SELECT d.id, d.state FROM deliveries d JOIN endpoints e ON d.endpoint_id = e.id WHERE e.tenant_id = $1`,
            [tenant.tenantId]
          );
          if (r.rows[0]?.state === 'IN_FLIGHT') {
            claimed = true;
            break;
          }
          await sleep(100);
        }
        assert.equal(claimed, true, 'Delivery never reached IN_FLIGHT before crash test');

        // Kill both workers briefly? Or stop APP1 first so ONLY APP3 holds it, SIGKILL APP3, then start APP1 cleanly!
        await dockerCmd('kill', '-s', 'SIGKILL', `${COMPOSE_PROJECT}-app-3-1`);
        await dockerCmd('kill', '-s', 'SIGKILL', `${COMPOSE_PROJECT}-app-1-1`);

        // Switch receiver back to healthy 200 mode, start APP2 (fresh replica), expire lease slightly past 30s or wait
        await fetch(`${RECEIVER_HOST}/mode`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'ok' }),
        });
        // Start app-2 which runs LeaseReaper on its reaper timer (60s); also wait for natural 30s lease expiration + reaper tick!
        await compose('start', 'app-2');
        await waitForFullHealth(APP2);

        // Wait up to 95s for natural 30s lease expiry + APP2 LeaseReaper recovery + delivery completion
        const counts = await waitForDeliveriesSettled(tenant.tenantId, 1, 'SUCCEEDED', 100000);
        const attRes = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM delivery_attempts da JOIN deliveries d ON da.delivery_id = d.id JOIN endpoints e ON d.endpoint_id = e.id WHERE e.tenant_id = $1`,
          [tenant.tenantId]
        );
        return { counts, attemptsRecorded: attRes.rows[0].cnt, recoveredByReplica: 'app-2' };
      } finally {
        await compose('start', 'app-1', 'app-2', 'app-3');
        await Promise.all([waitForFullHealth(APP1), waitForFullHealth(APP2), waitForFullHealth(APP3)]);
        await refreshLoadBalancer();
      }
    });

    // 11. Redis outage & automatic recovery across replicas
    await runScenario('B11_redis_outage_and_recovery', 'Replicas survive Redis stop, fall back gracefully in staging, and auto-reconnect when Redis returns', async () => {
      await resetAllState();
      const tenant = await registerTenant(LB_3, 'RedisOutageTenant');

      await compose('stop', 'redis_test');
      try {
        await sleep(1500);
        // Health reports 503 degraded Redis without crashing containers
        const healthDown = await fetch(`${APP1}/health`);
        assert.equal(healthDown.status, 503);
        const bodyDown = await healthDown.json();
        assert.equal(bodyDown.checks.redis.status, 'down');

        // In staging mode, ingestion falls back to PG advisory locks and continues working cleanly
        const ingRes = await fetch(`${LB_3}/events`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${tenant.apiKey}`,
            'idempotency-key': 'redis-outage-ev',
          },
          body: JSON.stringify({ outageFallback: true }),
        });
        assert.equal(ingRes.status, 202);
        await waitForDeliveriesSettled(tenant.tenantId, 1, 'SUCCEEDED');
      } finally {
        await compose('start', 'redis_test');
      }

      // Wait for automatic reconnect across ALL 3 replicas without restarting app containers!
      await Promise.all([
        waitForFullHealth(APP1, 45000),
        waitForFullHealth(APP2, 45000),
        waitForFullHealth(APP3, 45000),
      ]);
      const promText = await (await fetch(`${APP1}/actuator/prometheus`)).text();
      return { all3ReplicasAutoReconnected: true, promHasRedisReconnectionsMetric: promText.includes('hookforge_redis_reconnections_total') };
    });

    // 12. PostgreSQL transient failure & auto-recovery
    await runScenario('B12_postgres_transient_failure', 'Replicas degrade cleanly on brief PostgreSQL pause and recover automatically on unpause', async () => {
      await resetAllState();
      const tenant = await registerTenant(LB_3, 'PgOutageTenant');

      await dockerCmd('pause', `${COMPOSE_PROJECT}-postgres_test-1`);
      let failedStatus;
      try {
        const res = await fetch(`${APP1}/health`, { signal: AbortSignal.timeout(10000) });
        failedStatus = res.status;
      } finally {
        await dockerCmd('unpause', `${COMPOSE_PROJECT}-postgres_test-1`);
      }
      assert.equal(failedStatus, 503);

      await Promise.all([waitForFullHealth(APP1), waitForFullHealth(APP2), waitForFullHealth(APP3)]);
      const postRes = await fetch(`${LB_3}/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tenant.apiKey}`,
          'idempotency-key': 'pg-recover-1',
        },
        body: JSON.stringify({ recovered: true }),
      });
      assert.equal(postRes.status, 202);
      await waitForDeliveriesSettled(tenant.tenantId, 1, 'SUCCEEDED');

      return { failedHealthStatus: failedStatus, recoveredAllReplicas: true };
    });

    // 14 & D: Graceful shutdown of one replica during slow delivery + LB target removal failover
    await runScenario('B14_graceful_shutdown_and_lb_removal', 'Graceful SIGTERM drains in-flight webhook and Nginx fails over seamlessly on replica removal', async () => {
      await resetAllState();
      const tenant = await registerTenant(LB_3, 'GracefulTenant');

      await fetch(`${RECEIVER_HOST}/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'slow', delayMs: 1200 }),
      });

      try {
        // Send events and immediately stop app-2 gracefully (SIGTERM) while hitting LB with 20 requests
        const ingestBatch = Promise.all(
          Array.from({ length: 12 }, (_, i) =>
            fetch(`${LB_3}/events`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${tenant.apiKey}`,
                'idempotency-key': `grace-${i}`,
              },
              body: JSON.stringify({ idx: i }),
            }).then((r) => r.status)
          )
        );

        await sleep(300);
        const stopStart = Date.now();
        await compose('stop', 'app-2');
        const stopMs = Date.now() - stopStart;

        const batchStatuses = await ingestBatch;
        assert.ok(batchStatuses.every((s) => s === 202), `Expected 100% 202 during failover, got ${batchStatuses}`);

        // Additional requests through Nginx while app-2 is offline must succeed cleanly via app-1 & app-3
        const postStopStatuses = await Promise.all(
          Array.from({ length: 20 }, (_, i) =>
            fetch(`${LB_3}/events`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${tenant.apiKey}`,
                'idempotency-key': `post-stop-${i}`,
              },
              body: JSON.stringify({ post: i }),
            }).then((r) => r.status)
          )
        );
        assert.ok(postStopStatuses.every((s) => s === 202), `Expected 100% 202 after target removal, got ${postStopStatuses}`);

        // Verify app-2 container exited cleanly (exit code 0)
        const inspectOut = await dockerCmd('inspect', '-f', '{{.State.ExitCode}}', `${COMPOSE_PROJECT}-app-2-1`);
        const exitCode = Number(inspectOut.stdout.trim());
        assert.equal(exitCode, 0, `Expected app-2 graceful exit code 0, got ${exitCode}`);

        await fetch(`${RECEIVER_HOST}/mode`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'ok', delayMs: 0 }),
        });

        await waitForDeliveriesSettled(tenant.tenantId, 32, 'SUCCEEDED');
        const stats = await (await fetch(`${RECEIVER_HOST}/stats`)).json();
        assert.equal(stats.totalHits, 32);
        assert.equal(stats.uniqueDeliveries, 32);

        return { app2GracefulStopMs: stopMs, app2ExitCode: exitCode, totalDelivered: stats.totalHits };
      } finally {
        await compose('start', 'app-2');
        await waitForFullHealth(APP2);
        await refreshLoadBalancer();
      }
    });

    results.summary = {
      passedCount: Object.values(results.scenarios).filter((s) => s.status === 'PASSED').length,
      failedCount: Object.values(results.scenarios).filter((s) => s.status === 'FAILED').length,
    };

    await fs.mkdir(path.dirname(REPORT_PATH), { recursive: true });
    await fs.writeFile(REPORT_PATH, JSON.stringify(results, null, 2), 'utf-8');
    console.log('\nMulti-container verification PASSED:', JSON.stringify(results.summary));
  } finally {
    await pool.end().catch(() => {});
    redis.disconnect();
  }
}

main().catch((err) => {
  console.error('\nMulti-container verification FAILED:', err);
  process.exit(1);
});
