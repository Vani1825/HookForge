#!/usr/bin/env node

/**
 * HookForge Phase 9 Step 4 — Horizontal Scaling Comparative Load Benchmark (1 vs 2 vs 3 Replicas).
 *
 * Uses identical multi-tenant workloads against the isolated `-p hookforge_scale_test`
 * Docker deployment, varying ONLY active replica count:
 * - 1 replica: app-1 active via Nginx :18091 (app-2 & app-3 stopped)
 * - 2 replicas: app-1, app-2 active via Nginx :18092 (app-3 stopped)
 * - 3 replicas: app-1, app-2, app-3 active via Nginx :18080
 *
 * Captures throughput (RPS), p50/p95/p99 latency, DB pool utilization, Redis ping latency,
 * worker drain throughput, bulk DLQ replay latency, and process RSS/heap from /actuator/prometheus.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import Redis from 'ioredis';
import { calculateStats } from '../benchmark/metrics.js';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.scale-test.yml');
const COMPOSE_PROJECT = 'hookforge_scale_test';

const RECEIVER_HOST = 'http://127.0.0.1:19000';
const RECEIVER_CONTAINER_URL = 'http://mock-receiver:9000/hook';
const REPORT_PATH = path.join(REPO_ROOT, 'backend/benchmark/results/phase9_step4_scaling_report.json');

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

async function compose(...args) {
  return await execFileAsync('docker', ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, ...args], {
    cwd: REPO_ROOT,
  });
}

async function waitForHealth(baseUrl, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return true;
    } catch {
      // retry
    }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health`);
}

async function resetAllState() {
  const dbCheck = await pool.query('SELECT current_database() AS db');
  assert.equal(dbCheck.rows[0].db, 'webhooks_scale_test');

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

function parsePrometheusMetric(promText, metricName) {
  const regex = new RegExp(`^${metricName}(?:\\{[^}]*\\})?\\s+([0-9eE.+\\-]+)$`, 'm');
  const m = promText.match(regex);
  return m ? Number(m[1]) : null;
}

async function scrapeReplicasMetrics(appUrls) {
  const perReplica = [];
  for (const url of appUrls) {
    const text = await (await fetch(`${url}/actuator/prometheus`)).text();
    perReplica.push({
      url,
      dbPoolTotal: parsePrometheusMetric(text, 'hookforge_db_pool_total') ?? 0,
      dbPoolIdle: parsePrometheusMetric(text, 'hookforge_db_pool_idle') ?? 0,
      dbPoolWaiting: parsePrometheusMetric(text, 'hookforge_db_pool_waiting') ?? 0,
      activeWorkers: parsePrometheusMetric(text, 'hookforge_worker_active_workers') ?? 0,
      workerUtilizationRatio: parsePrometheusMetric(text, 'hookforge_worker_utilization_ratio') ?? 0,
      queueBacklog: parsePrometheusMetric(text, 'hookforge_queue_backlog') ?? 0,
      rssMb: Number(((parsePrometheusMetric(text, 'hookforge_process_resident_memory_bytes') ?? 0) / (1024 * 1024)).toFixed(2)),
      heapUsedMb: Number(((parsePrometheusMetric(text, 'hookforge_nodejs_heap_size_used_bytes') ?? 0) / (1024 * 1024)).toFixed(2)),
    });
  }
  return perReplica;
}

async function measureRedisLatencyMs() {
  const samples = [];
  for (let i = 0; i < 10; i++) {
    const t0 = process.hrtime.bigint();
    await redis.ping();
    samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  return Number(avg.toFixed(2));
}

async function createTenantAndEndpoints(baseUrl, name, epCount = 4, epOpts = {}) {
  const email = `${name}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}@example.com`;
  const regRes = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      fullName: name,
      email,
      password: 'BenchmarkPassword!123',
      workspaceName: `${name} Workspace`,
    }),
  });
  assert.equal(regRes.status, 201);
  const regBody = await regRes.json();

  const endpointIds = [];
  for (let i = 0; i < epCount; i++) {
    const epRes = await fetch(`${baseUrl}/endpoints`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${regBody.apiKey}`,
      },
      body: JSON.stringify({
        url: `${RECEIVER_CONTAINER_URL}?ep=${name}_${i}`,
        rateLimitRps: epOpts.rateLimitRps ?? 500,
        retryStrategy: epOpts.retryStrategy ?? 'FIXED',
        retryMaxAttempts: epOpts.retryMaxAttempts ?? 2,
        retryBaseDelayMs: epOpts.retryBaseDelayMs ?? 100,
        retryMaxDelayMs: epOpts.retryMaxDelayMs ?? 500,
      }),
    });
    assert.equal(epRes.status, 201);
    endpointIds.push((await epRes.json()).id);
  }

  return {
    tenantId: regBody.currentWorkspace.id,
    apiKey: regBody.apiKey,
    endpointIds,
  };
}

async function runBurst(baseUrl, apiKeys, totalRequests, concurrency) {
  const latencies = [];
  let succeeded = 0;
  let failed = 0;
  let throttled = 0;
  let nextIdx = 0;
  const wallStart = process.hrtime.bigint();

  const workers = Array.from({ length: concurrency }, async () => {
    while (nextIdx < totalRequests) {
      const idx = nextIdx++;
      const apiKey = apiKeys[idx % apiKeys.length];
      const t0 = process.hrtime.bigint();
      try {
        const res = await fetch(`${baseUrl}/events`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
            'idempotency-key': `scale-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
          },
          body: JSON.stringify({ event: 'scale.benchmark', idx }),
        });
        const latMs = Number(process.hrtime.bigint() - t0) / 1e6;
        latencies.push(latMs);
        if (res.status === 202) succeeded++;
        else if (res.status === 429) throttled++;
        else failed++;
      } catch {
        const latMs = Number(process.hrtime.bigint() - t0) / 1e6;
        latencies.push(latMs);
        failed++;
      }
    }
  });

  await Promise.all(workers);
  const totalDurationMs = Number(process.hrtime.bigint() - wallStart) / 1e6;
  const stats = calculateStats(
    latencies.map((latencyMs) => ({ latencyMs, statusCode: 202, ok: true })),
    totalDurationMs
  );
  return {
    totalRequests,
    succeeded,
    throttled,
    failed,
    totalDurationMs: Number(totalDurationMs.toFixed(2)),
    throughputRps: stats.throughputRps,
    latencies: stats.latencies,
  };
}

async function waitForGlobalDrain(expectedTotal, timeoutMs = 60000) {
  const start = Date.now();
  const deadline = start + timeoutMs;
  while (Date.now() < deadline) {
    const res = await pool.query(`SELECT state, COUNT(*)::int AS cnt FROM deliveries GROUP BY state`);
    const counts = Object.fromEntries(res.rows.map((r) => [r.state, r.cnt]));
    const active = (counts.PENDING || 0) + (counts.IN_FLIGHT || 0) + (counts.RETRYING || 0);
    if ((counts.SUCCEEDED || 0) >= expectedTotal && active === 0) {
      const drainMs = Date.now() - start;
      return { drainMs, counts, workerThroughputRps: Number((expectedTotal / Math.max(0.001, drainMs / 1000)).toFixed(2)) };
    }
    await sleep(150);
  }
  throw new Error('Timed out waiting for deliveries to drain');
}

async function benchmarkReplicaTopology(replicaCount, lbUrl, replicaAppUrls) {
  await resetAllState();

  // Warm 6 independent tenants × 4 endpoints each = 24 concurrent endpoints (960 total deliveries for 240 events)
  const tenants = [];
  for (let i = 0; i < 6; i++) {
    tenants.push(await createTenantAndEndpoints(lbUrl, `ScaleT${replicaCount}_${i}`, 4));
  }
  const apiKeys = tenants.map((t) => t.apiKey);

  // Brief warmup (6 requests)
  await runBurst(lbUrl, apiKeys, 6, 6);
  await waitForGlobalDrain(24);
  await resetAllState();

  // Recreate clean 6 tenants × 4 endpoints
  const benchTenants = [];
  for (let i = 0; i < 6; i++) {
    benchTenants.push(await createTenantAndEndpoints(lbUrl, `BenchT${replicaCount}_${i}`, 4));
  }
  const benchKeys = benchTenants.map((t) => t.apiKey);

  // Sample metrics during ingest+drain concurrently
  let peakPoolTotal = 0;
  let peakPoolWaiting = 0;
  let peakActiveWorkers = 0;
  let peakBacklog = 0;
  const sampler = setInterval(async () => {
    try {
      const snaps = await scrapeReplicasMetrics(replicaAppUrls);
      peakPoolTotal = Math.max(peakPoolTotal, snaps.reduce((s, r) => s + r.dbPoolTotal, 0));
      peakPoolWaiting = Math.max(peakPoolWaiting, snaps.reduce((s, r) => s + r.dbPoolWaiting, 0));
      peakActiveWorkers = Math.max(peakActiveWorkers, snaps.reduce((s, r) => s + r.activeWorkers, 0));
      peakBacklog = Math.max(peakBacklog, snaps[0]?.queueBacklog || 0);
    } catch {
      // ignore transient scrape errors
    }
  }, 300);

  // Identical workload: 240 POST /events @ concurrency 48 (40/tenant < 100/s limit => 0 throttling, 960 outbound deliveries)
  const drainStart = Date.now();
  const ingest = await runBurst(lbUrl, benchKeys, 240, 48);
  assert.equal(ingest.succeeded, 240, `Expected 240 succeeded, got ${ingest.succeeded}`);
  const drain = await waitForGlobalDrain(960);
  const endToEndMs = Date.now() - drainStart;
  clearInterval(sampler);

  // Also measure bulk DLQ replay of 100 DEAD deliveries through LB (25 endpoints × 4 events @ retryMaxAttempts=1 < circuitThreshold 5)
  await fetch(`${RECEIVER_HOST}/mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'fail500' }),
  });
  const dlqTenant = await createTenantAndEndpoints(lbUrl, `DlqBench${replicaCount}`, 25, {
    retryMaxAttempts: 1,
  });
  await runBurst(lbUrl, [dlqTenant.apiKey], 4, 4); // 25 endpoints × 4 events = 100 DEAD deliveries
  const dlqDeadline = Date.now() + 45000;
  let deadIds = [];
  while (Date.now() < dlqDeadline) {
    const r = await pool.query(
      `SELECT d.id FROM deliveries d JOIN endpoints e ON d.endpoint_id = e.id WHERE e.tenant_id = $1 AND d.state = 'DEAD'`,
      [dlqTenant.tenantId]
    );
    if (r.rows.length === 100) {
      deadIds = r.rows.map((x) => x.id);
      break;
    }
    await sleep(200);
  }
  assert.equal(deadIds.length, 100, `Expected 100 DEAD deliveries, got ${deadIds.length}`);

  await fetch(`${RECEIVER_HOST}/mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'ok' }),
  });
  const replayStart = process.hrtime.bigint();
  const replayRes = await fetch(`${lbUrl}/deliveries/bulk-replay`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${dlqTenant.apiKey}`,
    },
    body: JSON.stringify({ deliveryIds: deadIds }),
  });
  assert.equal(replayRes.status, 200);
  const replayLatencyMs = Number((Number(process.hrtime.bigint() - replayStart) / 1e6).toFixed(2));
  await waitForGlobalDrain(960 + 100);

  const replicaMetricsPost = await scrapeReplicasMetrics(replicaAppUrls);
  const redisAvgPingMs = await measureRedisLatencyMs();
  const redisInfo = await redis.info('memory');
  const redisMemMatch = redisInfo.match(/used_memory_human:([^\r\n]+)/);

  return {
    replicas: replicaCount,
    ingest,
    drain: {
      endToEndMs,
      totalDeliveries: 960,
      endToEndDeliveryThroughputRps: Number((960 / (endToEndMs / 1000)).toFixed(2)),
    },
    bulkReplay100LatencyMs: replayLatencyMs,
    resources: {
      peakAggregateDbPoolTotal: peakPoolTotal,
      peakAggregateDbPoolWaiting: peakPoolWaiting,
      peakAggregateActiveWorkers: peakActiveWorkers,
      peakObservedQueueBacklog: peakBacklog,
      redisAvgPingMs,
      redisMemoryHuman: redisMemMatch ? redisMemMatch[1].trim() : null,
      perReplicaPost: replicaMetricsPost,
    },
  };
}

async function main() {
  const report = {
    generatedAt: new Date().toISOString(),
    workload: {
      tenants: 6,
      endpointsPerTenant: 4,
      ingestRequests: 240,
      ingestConcurrency: 48,
      outboundDeliveries: 960,
      bulkReplayIds: 100,
    },
    topologies: {},
  };

  try {
    // 1. Single replica benchmark
    console.log('=== Benchmarking 1 Replica ===');
    await compose('stop', 'app-2', 'app-3');
    await waitForHealth('http://127.0.0.1:18081');
    await waitForHealth('http://127.0.0.1:18091');
    report.topologies['1_replica'] = await benchmarkReplicaTopology(1, 'http://127.0.0.1:18091', [
      'http://127.0.0.1:18081',
    ]);
    console.log('1_replica:', JSON.stringify(report.topologies['1_replica'].ingest), report.topologies['1_replica'].drain);

    // 2. Two replicas benchmark
    console.log('\n=== Benchmarking 2 Replicas ===');
    await compose('start', 'app-2');
    await Promise.all([waitForHealth('http://127.0.0.1:18081'), waitForHealth('http://127.0.0.1:18082')]);
    await waitForHealth('http://127.0.0.1:18092');
    report.topologies['2_replicas'] = await benchmarkReplicaTopology(2, 'http://127.0.0.1:18092', [
      'http://127.0.0.1:18081',
      'http://127.0.0.1:18082',
    ]);
    console.log('2_replicas:', JSON.stringify(report.topologies['2_replicas'].ingest), report.topologies['2_replicas'].drain);

    // 3. Three replicas benchmark
    console.log('\n=== Benchmarking 3 Replicas ===');
    await compose('start', 'app-3');
    await Promise.all([
      waitForHealth('http://127.0.0.1:18081'),
      waitForHealth('http://127.0.0.1:18082'),
      waitForHealth('http://127.0.0.1:18083'),
    ]);
    await compose('restart', 'nginx-lb');
    await waitForHealth('http://127.0.0.1:18080');
    report.topologies['3_replicas'] = await benchmarkReplicaTopology(3, 'http://127.0.0.1:18080', [
      'http://127.0.0.1:18081',
      'http://127.0.0.1:18082',
      'http://127.0.0.1:18083',
    ]);
    console.log('3_replicas:', JSON.stringify(report.topologies['3_replicas'].ingest), report.topologies['3_replicas'].drain);

    await fs.mkdir(path.dirname(REPORT_PATH), { recursive: true });
    await fs.writeFile(REPORT_PATH, JSON.stringify(report, null, 2), 'utf-8');
    console.log('\nSaved comparative scaling report to', REPORT_PATH);
  } finally {
    await compose('start', 'app-1', 'app-2', 'app-3').catch(() => {});
    await pool.end().catch(() => {});
    redis.disconnect();
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
