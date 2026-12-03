#!/usr/bin/env node

/**
 * HookForge Phase 8 Step 2 — Isolated Load & Performance Testing Suite.
 *
 * Runs strictly against:
 * - Isolated PostgreSQL test database (`webhooks_test`, verified via assertIsolatedTestDatabase)
 * - Isolated Redis DB 1 with `hookforge_test:` prefix
 * - Ephemeral local Express server (`127.0.0.1:0`)
 * - Ephemeral local controllable mock HTTP webhook destination (`127.0.0.1:0`)
 *
 * Preserves all default concurrency, pool, rate-limit, and backpressure quotas.
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyTestDbEnv, assertIsolatedTestDatabase } from '../test/setup/testDbEnv.js';

// Force isolated test DB, isolated Redis namespace, and test encryption key if unset
applyTestDbEnv(process.env);
process.env.REDIS_ENABLED = 'true';
process.env.REDIS_DB = '1';
process.env.REDIS_KEY_PREFIX = 'hookforge_test:';
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'warn';
if (!process.env.WEBHOOK_SECRET_ENCRYPTION_KEY) {
  process.env.WEBHOOK_SECRET_ENCRYPTION_KEY = 'xtjJgOfow8xiWAGfiGe6t0aS9tD2ml8WQyA+524ki7A=';
}

const [
  { default: app },
  { default: config },
  { default: pool, query, closePool },
  { initRedis, isRedisHealthy, closeRedis, getRedisClient },
  { start: startDispatcher, stop: stopDispatcher, getWorkerHealth, resetWorkerStats },
  { calculateStats },
  { defaultRateLimitStore },
] = await Promise.all([
  import('../src/app.js'),
  import('../src/config/index.js'),
  import('../src/config/database.js'),
  import('../src/config/redis.js'),
  import('../src/services/delivery/dispatcher.js'),
  import('./metrics.js'),
  import('../src/services/rateLimit/rateLimitStore.js'),
]);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPORT_PATH = process.env.BENCHMARK_REPORT_PATH
  ? path.resolve(process.env.BENCHMARK_REPORT_PATH)
  : path.join(__dirname, 'results', 'phase8_load_report.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let mockMode = 'ok'; // 'ok' | 'slow' | 'fail_500' | 'fail_then_ok'
let mockLatencyMs = 0;
let failBudgetPerKey = new Map();
let receiverHits = 0;

function setMockBehavior(mode, { latencyMs = 0, failuresBeforeOk = 0 } = {}) {
  mockMode = mode;
  mockLatencyMs = latencyMs;
  failBudgetPerKey = new Map();
  receiverHits = 0;
  setMockBehavior.failuresBeforeOk = failuresBeforeOk;
}
setMockBehavior.failuresBeforeOk = 0;

async function cleanDb() {
  await assertIsolatedTestDatabase(query);
  await query('DELETE FROM security_alerts');
  await query('DELETE FROM audit_logs');
  await query('DELETE FROM delivery_attempts');
  await query('DELETE FROM deliveries');
  await query('DELETE FROM events');
  await query('DELETE FROM endpoints');
  await query('DELETE FROM webhook_templates');
  await query('DELETE FROM api_keys');
  await query('DELETE FROM user_sessions');
  await query('DELETE FROM workspace_memberships');
  await query('DELETE FROM users');
  await query('DELETE FROM tenants');
}

async function createTenantAndEndpoints(baseUrl, receiverUrl, name, endpointCount = 1, epOpts = {}) {
  const email = `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}@example.com`;
  const regRes = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      fullName: name,
      email,
      password: 'LoadTestPassword!123',
      workspaceName: `${name} Workspace`,
    }),
  });
  if (!regRes.ok) {
    throw new Error(`Register failed (${regRes.status}): ${await regRes.text()}`);
  }
  const regBody = await regRes.json();
  const apiKey = regBody.apiKey;
  const tenantId = regBody.currentWorkspace.id;

  const endpointIds = [];
  for (let i = 0; i < endpointCount; i++) {
    const epRes = await fetch(`${baseUrl}/endpoints`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        url: `${receiverUrl}?ep=${i}`,
        rateLimitRps: epOpts.rateLimitRps ?? 500,
        retryStrategy: epOpts.retryStrategy ?? 'FIXED',
        retryMaxAttempts: epOpts.retryMaxAttempts ?? 4,
        retryBaseDelayMs: epOpts.retryBaseDelayMs ?? 100,
        retryMaxDelayMs: epOpts.retryMaxDelayMs ?? 1000,
      }),
    });
    if (!epRes.ok) {
      throw new Error(`Create endpoint failed (${epRes.status}): ${await epRes.text()}`);
    }
    const epBody = await epRes.json();
    endpointIds.push(epBody.id);
  }

  return { tenantId, apiKey, endpointIds };
}

async function runPostEventsBurst(baseUrl, { requests, concurrency, apiKeys, payloadFactory }) {
  const results = new Array(requests);
  let nextIdx = 0;
  let maxPoolTotal = 0;
  let maxPoolWaiting = 0;
  let maxActiveWorkers = 0;

  const sampler = setInterval(() => {
    maxPoolTotal = Math.max(maxPoolTotal, pool.totalCount || 0);
    maxPoolWaiting = Math.max(maxPoolWaiting, pool.waitingCount || 0);
    const wh = getWorkerHealth();
    maxActiveWorkers = Math.max(maxActiveWorkers, wh.currentlyProcessing || 0);
  }, 25);

  const cpuStart = process.cpuUsage();
  const memStart = process.memoryUsage();
  const wallStartNs = process.hrtime.bigint();

  const workerCount = Math.min(concurrency, requests);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIdx < requests) {
      const idx = nextIdx++;
      const apiKey = apiKeys[idx % apiKeys.length];
      const startNs = process.hrtime.bigint();
      try {
        const res = await fetch(`${baseUrl}/events`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
            'idempotency-key': `load-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 8)}`,
          },
          body: JSON.stringify(payloadFactory ? payloadFactory(idx) : { type: 'load.test', idx }),
          signal: AbortSignal.timeout(15000),
        });
        await res.text().catch(() => {});
        const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
        results[idx] = {
          latencyMs,
          statusCode: res.status,
          success: res.status >= 200 && res.status < 300,
        };
      } catch (err) {
        const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
        results[idx] = {
          latencyMs,
          statusCode: null,
          success: false,
          error: err.message || 'FetchError',
        };
      }
    }
  });

  await Promise.all(workers);
  const totalDurationMs = Number(process.hrtime.bigint() - wallStartNs) / 1_000_000;
  clearInterval(sampler);

  const cpuDelta = process.cpuUsage(cpuStart);
  const memEnd = process.memoryUsage();

  return {
    stats: calculateStats(results, totalDurationMs),
    resources: {
      maxDbPoolTotal: maxPoolTotal,
      maxDbPoolWaiting: maxPoolWaiting,
      dbPoolMaxConfigured: config.database.poolMax,
      maxActiveWorkers,
      workerConcurrencyConfigured: config.dispatcher.workerConcurrency,
      memoryRssMb: Math.round((memEnd.rss / (1024 * 1024)) * 100) / 100,
      heapUsedMb: Math.round((memEnd.heapUsed / (1024 * 1024)) * 100) / 100,
      heapDeltaMb: Math.round(((memEnd.heapUsed - memStart.heapUsed) / (1024 * 1024)) * 100) / 100,
      cpuUserMs: Math.round(cpuDelta.user / 1000),
      cpuSystemMs: Math.round(cpuDelta.system / 1000),
    },
  };
}

async function getQueueSnapshot() {
  const res = await query(`
    SELECT state, count(*)::int AS cnt
    FROM deliveries
    GROUP BY state
  `);
  const counts = { PENDING: 0, IN_FLIGHT: 0, RETRYING: 0, SUCCEEDED: 0, DEAD: 0, SCHEDULED: 0, CANCELLED: 0 };
  for (const row of res.rows) {
    counts[row.state] = row.cnt;
  }
  const attemptsRes = await query('SELECT count(*)::int AS cnt FROM delivery_attempts');
  return { counts, totalAttempts: attemptsRes.rows[0].cnt };
}

async function waitForQueueDrain(targetStates = ['PENDING', 'IN_FLIGHT', 'RETRYING'], { timeoutMs = 20000, fastForwardRetries = false } = {}) {
  const start = Date.now();
  let maxActiveWorkers = 0;
  let maxPoolWaiting = 0;

  while (Date.now() - start < timeoutMs) {
    if (fastForwardRetries) {
      await query(
        "UPDATE deliveries SET next_attempt_at = now() - interval '100 milliseconds' WHERE state = 'RETRYING' AND next_attempt_at > now()"
      );
    }
    const snap = await getQueueSnapshot();
    const remaining = targetStates.reduce((sum, st) => sum + (snap.counts[st] || 0), 0);
    const wh = getWorkerHealth();
    maxActiveWorkers = Math.max(maxActiveWorkers, wh.currentlyProcessing || 0);
    maxPoolWaiting = Math.max(maxPoolWaiting, pool.waitingCount || 0);

    if (remaining === 0) {
      return {
        drained: true,
        drainMs: Date.now() - start,
        snapshot: snap,
        maxActiveWorkers,
        maxPoolWaiting,
      };
    }
    await sleep(100);
  }

  return {
    drained: false,
    drainMs: Date.now() - start,
    snapshot: await getQueueSnapshot(),
    maxActiveWorkers,
    maxPoolWaiting,
  };
}

async function main() {
  await assertIsolatedTestDatabase(query);
  config.ssrf.allowLocal = true;

  const redisConnected = await initRedis().catch(() => false);
  const redisStatus = await isRedisHealthy().catch(() => ({ status: 'down' }));

  const mockServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      receiverHits += 1;
      const whId = req.headers['x-webhook-id'] || String(receiverHits);

      const send = () => {
        let status = 200;
        if (mockMode === 'fail_500') {
          status = 500;
        } else if (mockMode === 'fail_then_ok') {
          const used = failBudgetPerKey.get(whId) || 0;
          if (used < setMockBehavior.failuresBeforeOk) {
            failBudgetPerKey.set(whId, used + 1);
            status = 500;
          }
        }
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: status === 200 }));
      };

      if (mockLatencyMs > 0) {
        setTimeout(send, mockLatencyMs);
      } else {
        send();
      }
    });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const receiverUrl = `http://127.0.0.1:${mockServer.address().port}/hook`;

  const apiServer = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const report = {
    generatedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      databasePoolMax: config.database.poolMax,
      dispatcherConcurrency: config.dispatcher.workerConcurrency,
      dispatcherBatchSize: config.dispatcher.batchSize,
      dispatcherPollIntervalMs: config.dispatcher.pollIntervalMs,
      rateLimitTenantPerWindow: `${config.rateLimit.tenant.limit}/${config.rateLimit.tenant.windowMs}ms`,
      backpressureMaxSystem: config.backpressure.maxPendingSystem,
      backpressureMaxTenant: config.backpressure.maxPendingTenant,
      redisEnabled: config.redis.enabled,
      redisConnected,
      redisStatus,
    },
    scenarios: {},
  };

  try {
    // 1. Low-volume normal traffic
    await cleanDb();
    await defaultRateLimitStore.reset().catch(() => {});
    resetWorkerStats();
    setMockBehavior('ok');
    const t1 = await createTenantAndEndpoints(baseUrl, receiverUrl, 'LowVol', 1);
    startDispatcher();
    const s1Ingest = await runPostEventsBurst(baseUrl, { requests: 40, concurrency: 2, apiKeys: [t1.apiKey] });
    const s1Drain = await waitForQueueDrain(['PENDING', 'IN_FLIGHT', 'RETRYING']);
    await stopDispatcher({ timeoutMs: 5000 });
    report.scenarios.low_volume_normal = {
      ingest: s1Ingest,
      drain: s1Drain,
      deliveryThroughputRps: Math.round(((s1Drain.snapshot.counts.SUCCEEDED || 0) / Math.max(0.001, s1Drain.drainMs / 1000)) * 100) / 100,
    };

    // 2. Moderate concurrent traffic
    await cleanDb();
    await defaultRateLimitStore.reset().catch(() => {});
    resetWorkerStats();
    setMockBehavior('ok');
    const t2 = await createTenantAndEndpoints(baseUrl, receiverUrl, 'ModConc', 1);
    startDispatcher();
    const s2Ingest = await runPostEventsBurst(baseUrl, { requests: 90, concurrency: 10, apiKeys: [t2.apiKey] });
    const s2Drain = await waitForQueueDrain(['PENDING', 'IN_FLIGHT', 'RETRYING']);
    await stopDispatcher({ timeoutMs: 5000 });
    report.scenarios.moderate_concurrent = {
      ingest: s2Ingest,
      drain: s2Drain,
      deliveryThroughputRps: Math.round(((s2Drain.snapshot.counts.SUCCEEDED || 0) / Math.max(0.001, s2Drain.drainMs / 1000)) * 100) / 100,
    };

    // 3. Burst event ingestion (exceeds single-tenant 100 req/s rate limit to measure 429 behavior)
    await cleanDb();
    await defaultRateLimitStore.reset().catch(() => {});
    resetWorkerStats();
    setMockBehavior('ok');
    const t3 = await createTenantAndEndpoints(baseUrl, receiverUrl, 'Burst', 1);
    startDispatcher();
    const s3Ingest = await runPostEventsBurst(baseUrl, { requests: 200, concurrency: 25, apiKeys: [t3.apiKey] });
    const s3Drain = await waitForQueueDrain(['PENDING', 'IN_FLIGHT', 'RETRYING']);
    await stopDispatcher({ timeoutMs: 5000 });
    report.scenarios.burst_ingestion = {
      ingest: s3Ingest,
      drain: s3Drain,
      deliveryThroughputRps: Math.round(((s3Drain.snapshot.counts.SUCCEEDED || 0) / Math.max(0.001, s3Drain.drainMs / 1000)) * 100) / 100,
    };

    // 4. Sustained high-volume ingestion (spread across 4 tenants -> 400 req/s aggregate budget)
    await cleanDb();
    await defaultRateLimitStore.reset().catch(() => {});
    resetWorkerStats();
    setMockBehavior('ok');
    const t4List = await Promise.all([
      createTenantAndEndpoints(baseUrl, receiverUrl, 'SustA', 1),
      createTenantAndEndpoints(baseUrl, receiverUrl, 'SustB', 1),
      createTenantAndEndpoints(baseUrl, receiverUrl, 'SustC', 1),
      createTenantAndEndpoints(baseUrl, receiverUrl, 'SustD', 1),
    ]);
    startDispatcher();
    const s4Ingest = await runPostEventsBurst(baseUrl, {
      requests: 320,
      concurrency: 20,
      apiKeys: t4List.map((t) => t.apiKey),
    });
    const s4Drain = await waitForQueueDrain(['PENDING', 'IN_FLIGHT', 'RETRYING']);
    await stopDispatcher({ timeoutMs: 5000 });
    report.scenarios.sustained_high_volume = {
      ingest: s4Ingest,
      drain: s4Drain,
      deliveryThroughputRps: Math.round(((s4Drain.snapshot.counts.SUCCEEDED || 0) / Math.max(0.001, s4Drain.drainMs / 1000)) * 100) / 100,
    };

    // 5. Multiple tenants submitting simultaneously (advisory lock contention check)
    await cleanDb();
    await defaultRateLimitStore.reset().catch(() => {});
    resetWorkerStats();
    setMockBehavior('ok');
    const t5List = await Promise.all([
      createTenantAndEndpoints(baseUrl, receiverUrl, 'Multi1', 2),
      createTenantAndEndpoints(baseUrl, receiverUrl, 'Multi2', 2),
      createTenantAndEndpoints(baseUrl, receiverUrl, 'Multi3', 2),
    ]);
    startDispatcher();
    const s5Ingest = await runPostEventsBurst(baseUrl, {
      requests: 180,
      concurrency: 18,
      apiKeys: t5List.map((t) => t.apiKey),
    });
    const s5Drain = await waitForQueueDrain(['PENDING', 'IN_FLIGHT', 'RETRYING']);
    await stopDispatcher({ timeoutMs: 5000 });
    report.scenarios.multi_tenant_concurrent = {
      ingest: s5Ingest,
      drain: s5Drain,
      deliveryThroughputRps: Math.round(((s5Drain.snapshot.counts.SUCCEEDED || 0) / Math.max(0.001, s5Drain.drainMs / 1000)) * 100) / 100,
    };

    // 6. Slow destination endpoints (150ms latency per webhook, 10 endpoints for parallel worker utilization)
    await cleanDb();
    await defaultRateLimitStore.reset().catch(() => {});
    resetWorkerStats();
    setMockBehavior('slow', { latencyMs: 150 });
    const t6 = await createTenantAndEndpoints(baseUrl, receiverUrl, 'SlowDest', 10);
    // Ingest 10 events -> 100 deliveries across 10 endpoints
    const s6Ingest = await runPostEventsBurst(baseUrl, { requests: 10, concurrency: 5, apiKeys: [t6.apiKey] });
    startDispatcher();
    const s6Drain = await waitForQueueDrain(['PENDING', 'IN_FLIGHT', 'RETRYING'], { timeoutMs: 25000 });
    await stopDispatcher({ timeoutMs: 5000 });
    report.scenarios.slow_destination = {
      ingest: s6Ingest,
      drain: s6Drain,
      deliveryThroughputRps: Math.round(((s6Drain.snapshot.counts.SUCCEEDED || 0) / Math.max(0.001, s6Drain.drainMs / 1000)) * 100) / 100,
    };

    // 7. Failed destination endpoints (HTTP 500 -> retries & circuit breaker tripping)
    await cleanDb();
    await defaultRateLimitStore.reset().catch(() => {});
    resetWorkerStats();
    setMockBehavior('fail_500');
    const t7 = await createTenantAndEndpoints(baseUrl, receiverUrl, 'FailDest', 5, {
      retryMaxAttempts: 3,
      retryBaseDelayMs: 100,
    });
    const s7Ingest = await runPostEventsBurst(baseUrl, { requests: 20, concurrency: 5, apiKeys: [t7.apiKey] });
    startDispatcher();
    await sleep(2500);
    const s7MidSnap = await getQueueSnapshot();
    const s7Circuits = await query('SELECT circuit_state, count(*)::int AS cnt FROM endpoints GROUP BY circuit_state');
    await stopDispatcher({ timeoutMs: 5000 });
    report.scenarios.failed_destination = {
      ingest: s7Ingest,
      snapshotAfter2_5s: s7MidSnap,
      circuitStates: s7Circuits.rows,
      receiverHits,
    };

    // 8. Queue saturation (real default maxPendingTenant=5000 via 50-endpoint fan-out, paced within rate limit)
    await cleanDb();
    await defaultRateLimitStore.reset().catch(() => {});
    resetWorkerStats();
    setMockBehavior('ok');
    const t8 = await createTenantAndEndpoints(baseUrl, receiverUrl, 'SatTenant', 50);
    // Wave 1: 90 events * 50 endpoints = 4500 pending; Wave 2 after 1.1s: 20 events * 50 = +1000 -> hits 5000 quota!
    const s8Wave1 = await runPostEventsBurst(baseUrl, { requests: 90, concurrency: 15, apiKeys: [t8.apiKey] });
    await sleep(1100);
    const s8Wave2 = await runPostEventsBurst(baseUrl, { requests: 20, concurrency: 10, apiKeys: [t8.apiKey] });
    const s8Snap = await getQueueSnapshot();
    report.scenarios.queue_saturation = {
      wave1: s8Wave1,
      wave2: s8Wave2,
      queueDepthAfterSaturation: s8Snap,
    };

    // 9. Retry-heavy workloads (fail 2 times then succeed)
    await cleanDb();
    await defaultRateLimitStore.reset().catch(() => {});
    resetWorkerStats();
    setMockBehavior('fail_then_ok', { failuresBeforeOk: 2 });
    const t9 = await createTenantAndEndpoints(baseUrl, receiverUrl, 'RetryHeavy', 5, {
      retryStrategy: 'EXPONENTIAL',
      retryMaxAttempts: 5,
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 1000,
    });
    const s9Ingest = await runPostEventsBurst(baseUrl, { requests: 10, concurrency: 5, apiKeys: [t9.apiKey] }); // 50 deliveries
    startDispatcher();
    const s9Drain = await waitForQueueDrain(['PENDING', 'IN_FLIGHT', 'RETRYING'], {
      timeoutMs: 20000,
      fastForwardRetries: true,
    });
    await stopDispatcher({ timeoutMs: 5000 });
    report.scenarios.retry_heavy = {
      ingest: s9Ingest,
      drain: s9Drain,
      retryRatePct: s9Drain.snapshot.totalAttempts > 0
        ? Math.round((((s9Drain.snapshot.totalAttempts - (s9Drain.snapshot.counts.SUCCEEDED || 0)) / s9Drain.snapshot.totalAttempts) * 10000)) / 100
        : 0,
    };

    // 10. DLQ-heavy workloads (exhaust 2 attempts -> DEAD, list DLQ, bulk-replay)
    await cleanDb();
    await defaultRateLimitStore.reset().catch(() => {});
    resetWorkerStats();
    setMockBehavior('fail_500');
    const t10 = await createTenantAndEndpoints(baseUrl, receiverUrl, 'DlqHeavy', 4, {
      retryMaxAttempts: 2,
      retryBaseDelayMs: 100,
    });
    const s10Ingest = await runPostEventsBurst(baseUrl, { requests: 15, concurrency: 5, apiKeys: [t10.apiKey] }); // 60 deliveries
    startDispatcher();
    // Keep circuits closed briefly so deliveries exhaust quickly into DEAD
    const dlqStart = Date.now();
    let s10DeadSnap = await getQueueSnapshot();
    while (Date.now() - dlqStart < 15000 && (s10DeadSnap.counts.DEAD || 0) < 60) {
      await query("UPDATE endpoints SET circuit_state = 'CLOSED', circuit_until = NULL, consecutive_failures = 0");
      await query("UPDATE deliveries SET next_attempt_at = now() - interval '100 milliseconds' WHERE state = 'RETRYING'");
      await sleep(150);
      s10DeadSnap = await getQueueSnapshot();
    }
    await stopDispatcher({ timeoutMs: 5000 });

    const listStart = process.hrtime.bigint();
    const dlqListRes = await fetch(`${baseUrl}/deliveries?state=DEAD&pageSize=100`, {
      headers: { authorization: `Bearer ${t10.apiKey}` },
    });
    const dlqListBody = await dlqListRes.json();
    const dlqListLatencyMs = Math.round((Number(process.hrtime.bigint() - listStart) / 1_000_000) * 100) / 100;

    setMockBehavior('ok');
    const deadIds = (dlqListBody.deliveries || []).map((d) => d.id);
    const replayStart = process.hrtime.bigint();
    const bulkReplayRes = await fetch(`${baseUrl}/deliveries/bulk-replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${t10.apiKey}` },
      body: JSON.stringify({ deliveryIds: deadIds }),
    });
    const bulkReplayBody = await bulkReplayRes.json();
    const bulkReplayLatencyMs = Math.round((Number(process.hrtime.bigint() - replayStart) / 1_000_000) * 100) / 100;

    startDispatcher();
    const s10DrainAfterReplay = await waitForQueueDrain(['PENDING', 'IN_FLIGHT', 'RETRYING'], { timeoutMs: 15000 });
    await stopDispatcher({ timeoutMs: 5000 });

    report.scenarios.dlq_heavy = {
      ingest: s10Ingest,
      deadSnapshot: s10DeadSnap,
      dlqListStatus: dlqListRes.status,
      dlqListCount: deadIds.length,
      dlqListLatencyMs,
      bulkReplayStatus: bulkReplayRes.status,
      bulkReplaySuccessfulCount: bulkReplayBody.successfulCount,
      bulkReplayLatencyMs,
      drainAfterReplay: s10DrainAfterReplay,
    };

    // Redis live telemetry if connected
    if (redisConnected) {
      const rc = getRedisClient();
      const infoMem = await rc.info('memory').catch(() => '');
      const usedMemMatch = infoMem.match(/used_memory_human:([^\r\n]+)/);
      report.redisMemoryHuman = usedMemMatch ? usedMemMatch[1].trim() : null;
    }

    await fs.mkdir(path.dirname(REPORT_PATH), { recursive: true });
    await fs.writeFile(REPORT_PATH, JSON.stringify(report, null, 2), 'utf-8');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await stopDispatcher({ timeoutMs: 5000 }).catch(() => {});
    await cleanDb().catch(() => {});
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => mockServer.close(resolve));
    await closePool().catch(() => {});
    await closeRedis().catch(() => {});
  }
}

main().catch((err) => {
  console.error('Phase 8 load suite failed:', err);
  process.exit(1);
});
