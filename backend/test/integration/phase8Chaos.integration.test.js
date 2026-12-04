/**
 * Phase 8 Step 3 — Chaos Engineering & Recovery Test Suite.
 *
 * Controlled failure injection strictly against isolated test resources:
 * - Isolated PostgreSQL (`webhooks_test`, verified via assertIsolatedTestDatabase)
 * - Isolated Redis DB 1 (`hookforge_test:` prefix)
 * - Ephemeral fault-injecting local HTTP & raw TCP servers on 127.0.0.1:0
 *
 * Never modifies or disrupts development database or Docker volumes.
 */

import http from 'node:http';
import net from 'node:net';
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import app from '../../src/app.js';
import config from '../../src/config/index.js';
import pool, {
  query,
  buildPoolConfig,
  testConnection,
  transaction,
} from '../../src/config/database.js';
import {
  createRedisClient,
  isRedisHealthy,
  closeRedis,
  setRedisClientForTesting,
} from '../../src/config/redis.js';
import RedisRateLimitStore from '../../src/services/rateLimit/redisRateLimitStore.js';
import { MemoryRateLimitStore } from '../../src/services/rateLimit/rateLimitStore.js';
import { tenantRateLimiter } from '../../src/middleware/rateLimiter.js';
import {
  poll,
  start as startDispatcher,
  stop as stopDispatcher,
  resetWorkerStats,
  resetWorkerPool,
} from '../../src/services/delivery/dispatcher.js';
import { handleOutcome } from '../../src/services/delivery/outcomeHandler.js';
import { execute as executeAttempt } from '../../src/services/delivery/attemptExecutor.js';
import { recoverExpiredLeases } from '../../src/services/resilience/leaseReaper.js';
import deliveryRepository from '../../src/repositories/jdbc/deliveryRepository.js';
import endpointRepository from '../../src/repositories/jdbc/endpointRepository.js';
import { ingest } from '../../src/services/ingest/eventIngestService.js';
import {
  setBackpressureConfig,
  resetBackpressureConfig,
  clearCache as clearBackpressureCache,
} from '../../src/services/resilience/backpressureService.js';
import { QueueCapacityExceededError } from '../../src/middleware/errorHandler.js';
import { deliveryOutcome } from '../../src/domain/deliveryOutcome.js';
import { assertIsolatedTestDatabase } from '../setup/testDbEnv.js';

const { Pool } = pg;

let faultHttpServer;
let faultBaseUrl;
let httpMode = 'ok'; // 'ok' | 'status_500' | 'status_429' | 'hang' | 'slow'
let httpSlowDelayMs = 180;
let retryAfterHeaderValue = '5';
let receivedDeliveries = [];

let malformedTcpServer;
let malformedTcpPort;
let closedTcpPort;

async function getUnusedPort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function cleanTestDatabase() {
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
  await query('DELETE FROM password_reset_tokens');
  await query('DELETE FROM email_verification_tokens');
  await query('DELETE FROM workspace_memberships');
  await query('DELETE FROM users');
  await query('DELETE FROM tenants');
}

async function createIsolatedTenantAndEndpoint(url, epOpts = {}) {
  const reg = await request(app).post('/auth/register').send({
    fullName: 'Chaos Tester',
    email: `chaos.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@example.com`,
    password: 'ChaosPassword!123',
    workspaceName: 'Chaos WS',
  });
  expect(reg.status).toBe(201);
  const apiKey = reg.body.apiKey;
  const tenantId = reg.body.currentWorkspace.id;

  const ep = await request(app)
    .post('/endpoints')
    .set('Authorization', `Bearer ${apiKey}`)
    .send({
      url,
      rateLimitRps: epOpts.rateLimitRps ?? 100,
      retryStrategy: epOpts.retryStrategy ?? 'EXPONENTIAL',
      retryMaxAttempts: epOpts.retryMaxAttempts ?? 3,
      retryBaseDelayMs: epOpts.retryBaseDelayMs ?? 100,
      retryMaxDelayMs: epOpts.retryMaxDelayMs ?? 2000,
      retryBackoffMultiplier: epOpts.retryBackoffMultiplier ?? 2,
    });
  expect(ep.status).toBe(201);
  return { tenantId, apiKey, endpointId: ep.body.id };
}

describe('Phase 8 Step 3: Chaos Engineering & Recovery Tests', { timeout: 30000 }, () => {
  const originalAllowLocal = config.ssrf.allowLocal;
  const originalReadTimeout = config.http.readTimeoutMs;
  const originalConnectTimeout = config.http.connectTimeoutMs;
  const originalNodeEnv = config.nodeEnv;
  const originalRedisEnabled = config.redis.enabled;

  beforeAll(async () => {
    await assertIsolatedTestDatabase(query);
    config.ssrf.allowLocal = true;

    faultHttpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        receivedDeliveries.push({
          webhookId: req.headers['x-webhook-id'],
          body,
          at: Date.now(),
        });

        if (httpMode === 'hang') {
          // Intentionally never respond to trigger HTTP read timeout
          return;
        }

        const reply = () => {
          if (httpMode === 'status_500') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'internal error' }));
          } else if (httpMode === 'status_429') {
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'Retry-After': retryAfterHeaderValue,
            });
            res.end(JSON.stringify({ error: 'too many requests' }));
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          }
        };

        if (httpMode === 'slow') {
          setTimeout(reply, httpSlowDelayMs);
        } else {
          reply();
        }
      });
    });

    await new Promise((resolve) => {
      faultHttpServer.listen(0, '127.0.0.1', () => {
        faultBaseUrl = `http://127.0.0.1:${faultHttpServer.address().port}/hook`;
        resolve();
      });
    });

    malformedTcpServer = net.createServer((socket) => {
      socket.on('data', () => {
        // Send invalid/corrupted HTTP response (Content-Length mismatch + trailing garbage)
        socket.write('HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nTRAILING_GARBAGE_BYTES');
        socket.end();
      });
    });

    await new Promise((resolve) => {
      malformedTcpServer.listen(0, '127.0.0.1', () => {
        malformedTcpPort = malformedTcpServer.address().port;
        resolve();
      });
    });

    closedTcpPort = await getUnusedPort();
  });

  afterAll(async () => {
    config.ssrf.allowLocal = originalAllowLocal;
    config.http.readTimeoutMs = originalReadTimeout;
    config.http.connectTimeoutMs = originalConnectTimeout;
    config.nodeEnv = originalNodeEnv;
    config.redis.enabled = originalRedisEnabled;
    resetBackpressureConfig();
    clearBackpressureCache();
    setRedisClientForTesting(null);
    await stopDispatcher({ timeoutMs: 2000 }).catch(() => {});
    await cleanTestDatabase();
    if (faultHttpServer) await new Promise((resolve) => faultHttpServer.close(resolve));
    if (malformedTcpServer) await new Promise((resolve) => malformedTcpServer.close(resolve));
    await closeRedis().catch(() => {});
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await cleanTestDatabase();
    httpMode = 'ok';
    httpSlowDelayMs = 180;
    retryAfterHeaderValue = '5';
    receivedDeliveries = [];
    config.ssrf.allowLocal = true;
    config.http.readTimeoutMs = originalReadTimeout;
    config.http.connectTimeoutMs = originalConnectTimeout;
    config.nodeEnv = originalNodeEnv;
    config.redis.enabled = originalRedisEnabled;
    resetBackpressureConfig();
    clearBackpressureCache();
    resetWorkerStats();
    resetWorkerPool();
    setRedisClientForTesting(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await stopDispatcher({ timeoutMs: 2000 }).catch(() => {});
    resetWorkerPool();
    config.http.readTimeoutMs = originalReadTimeout;
    config.http.connectTimeoutMs = originalConnectTimeout;
    config.nodeEnv = originalNodeEnv;
    config.redis.enabled = originalRedisEnabled;
    setRedisClientForTesting(null);
  });

  describe('A. PostgreSQL Failure & Recovery Scenarios', () => {
    it('fails bounded startup retries when DB is unavailable and recovers when DB returns', async () => {
      const connectSpy = vi
        .spyOn(pool, 'connect')
        .mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
        .mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));

      await expect(testConnection({ maxAttempts: 2, retryDelayMs: 10 })).rejects.toThrow(/ECONNREFUSED/);
      expect(connectSpy).toHaveBeenCalledTimes(2);

      connectSpy.mockRestore();
      await expect(testConnection({ maxAttempts: 1 })).resolves.toBe(true);
    });

    it('handles temporary DB disconnection on /health & POST /events without silent loss and recovers cleanly', async () => {
      const { apiKey } = await createIsolatedTenantAndEndpoint(faultBaseUrl);
      startDispatcher();

      // Inject temporary DB outage
      const querySpy = vi
        .spyOn(pool, 'query')
        .mockRejectedValue(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }));

      const healthDown = await request(app).get('/health');
      expect(healthDown.status).toBe(503);
      expect(healthDown.body.status).toBe('down');
      expect(healthDown.body.checks.database.status).toBe('down');

      const ingestFail = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `db-outage-${Date.now()}`)
        .send({ event: 'during.outage' });
      expect(ingestFail.status).toBe(500);

      // Restore PostgreSQL availability
      querySpy.mockRestore();

      const healthRecovered = await request(app).get('/health');
      expect(healthRecovered.status).toBe(200);
      expect(healthRecovered.body.status).toBe('up');

      const ingestOk = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `db-recovered-${Date.now()}`)
        .send({ event: 'after.recovery' });
      expect(ingestOk.status).toBe(202);
    });

    it('handles connection-pool exhaustion cleanly via connectionTimeoutMillis and recovers on release', async () => {
      const tightPool = new Pool({
        ...buildPoolConfig(config.database),
        max: 2,
        connectionTimeoutMillis: 150,
      });

      try {
        const c1 = await tightPool.connect();
        const c2 = await tightPool.connect();

        await expect(tightPool.connect()).rejects.toThrow(/timeout/i);

        c1.release();
        const c3 = await tightPool.connect();
        const check = await c3.query('SELECT 1 AS ok');
        expect(check.rows[0].ok).toBe(1);

        c2.release();
        c3.release();
      } finally {
        await tightPool.end();
      }
    });

    it('rolls back partial transaction on failure leaving zero orphan records', async () => {
      const { tenantId } = await createIsolatedTenantAndEndpoint(faultBaseUrl);
      const idempKey = `tx-fail-${Date.now()}`;

      await expect(
        transaction(async (client) => {
          await client.query(
            `INSERT INTO events (tenant_id, idempotency_key, payload) VALUES ($1, $2, $3)`,
            [tenantId, idempKey, JSON.stringify({ test: 'rollback' })]
          );
          throw new Error('Simulated mid-transaction failure');
        })
      ).rejects.toThrow('Simulated mid-transaction failure');

      const orphanEvents = await query(
        'SELECT count(*)::int AS cnt FROM events WHERE tenant_id = $1 AND idempotency_key = $2',
        [tenantId, idempKey]
      );
      expect(orphanEvents.rows[0].cnt).toBe(0);
    });
  });

  describe('B. Redis Failure & Recovery Scenarios', () => {
    it('fails closed in production when Redis is unavailable and recovers when live Redis is restored', async () => {
      config.nodeEnv = 'production';
      config.redis.enabled = true;

      // 1. Disconnected / failing Redis in production -> MUST NOT silently fall back to memory
      const fallback = new MemoryRateLimitStore({ cleanupIntervalMs: 0 });
      const failingStore = new RedisRateLimitStore({
        redisClient: { eval: vi.fn().mockRejectedValue(new Error('ECONNRESET')) },
        fallbackStore: fallback,
      });

      await expect(failingStore.consume('tenant', 't-prod', 5, 1000)).rejects.toThrow(
        'Distributed rate limiting is temporarily unavailable'
      );
      expect(fallback.entries.size).toBe(0);

      const mw = tenantRateLimiter({ store: failingStore });
      const req = { tenantId: 't-prod', path: '/events', method: 'POST' };
      const res = { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
      const next = vi.fn();
      await expect(mw(req, res, next)).rejects.toThrow('Distributed rate limiting is temporarily unavailable');
      expect(next).not.toHaveBeenCalled();
      failingStore.destroy();

      // 2. Live Redis health check fails cleanly when client is broken
      setRedisClientForTesting({
        status: 'ready',
        ping: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
        quit: vi.fn().mockResolvedValue('OK'),
        disconnect: vi.fn(),
      });
      const downHealth = await isRedisHealthy();
      expect(downHealth.status).toBe('down');

      // 3. Restore real Redis connection on isolated DB 1 -> recovers cleanly
      const liveClient = createRedisClient({ db: 1, keyPrefix: 'hookforge_test:' });
      try {
        await liveClient.connect();
        setRedisClientForTesting(liveClient);
        const recoveredHealth = await isRedisHealthy();
        expect(recoveredHealth.status).toBe('up');

        const liveStore = new RedisRateLimitStore({ redisClient: liveClient, prefix: 'chaos_rl:' });
        const key = `prod-recover-${Date.now()}`;
        await liveStore.reset('tenant', key);
        const permit = await liveStore.consume('tenant', key, 2, 10000);
        expect(permit.allowed).toBe(true);
        expect(permit.current).toBe(1);
        await liveStore.reset('tenant', key);
        liveStore.destroy();
      } finally {
        setRedisClientForTesting(null);
        await liveClient.quit().catch(() => liveClient.disconnect());
      }
    });
  });

  describe('C. Worker Failure, Crash Recovery & Stale-Worker Fencing', () => {
    it('recovers stuck IN_FLIGHT deliveries after worker crash, fences stale workers, and drains cleanly on stop', async () => {
      const { apiKey, endpointId } = await createIsolatedTenantAndEndpoint(faultBaseUrl, {
        retryMaxAttempts: 4,
      });

      const ev = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `stuck-lease-${Date.now()}`)
        .send({ event: 'crash.recovery' });
      expect(ev.status).toBe(202);

      // Worker A claims the delivery
      const claimedByA = await deliveryRepository.claimBatch([endpointId], 30000, { limit: 1 });
      expect(claimedByA).toHaveLength(1);
      const staleDeliverySnapshot = claimedByA[0];

      // Simulate Worker A stall/crash past lease expiration
      await query(
        "UPDATE deliveries SET lease_until = now() - interval '2 minutes', next_attempt_at = now() - interval '2 minutes' WHERE id = $1",
        [staleDeliverySnapshot.id]
      );

      // LeaseReaper recovers the stuck IN_FLIGHT delivery
      const recovered = await recoverExpiredLeases();
      expect(recovered).toBeGreaterThanOrEqual(1);

      const afterReap = (
        await query('SELECT state, lease_until, attempt_count FROM deliveries WHERE id = $1', [
          staleDeliverySnapshot.id,
        ])
      ).rows[0];
      expect(afterReap.state).toBe('RETRYING');
      expect(afterReap.lease_until).toBeNull();
      expect(afterReap.attempt_count).toBe(1);

      // Worker B claims and completes the recovered delivery
      await poll();
      const afterWorkerB = (
        await query('SELECT state, attempt_count FROM deliveries WHERE id = $1', [
          staleDeliverySnapshot.id,
        ])
      ).rows[0];
      expect(afterWorkerB.state).toBe('SUCCEEDED');
      expect(afterWorkerB.attempt_count).toBe(2);

      // Stale Worker A wakes up late and tries to record outcome with attemptCount=0 -> fenced out!
      const epModel = await endpointRepository.findById(endpointId);
      const staleOutcome = await handleOutcome(
        staleDeliverySnapshot,
        deliveryOutcome.RETRY,
        { startedAt: new Date().toISOString(), statusCode: 500, latencyMs: 50, error: 'late timeout' },
        epModel
      );
      expect(staleOutcome).toBeNull();

      // Final delivery state remains SUCCEEDED
      const finalCheck = (
        await query('SELECT state, attempt_count FROM deliveries WHERE id = $1', [
          staleDeliverySnapshot.id,
        ])
      ).rows[0];
      expect(finalCheck.state).toBe('SUCCEEDED');
      expect(finalCheck.attempt_count).toBe(2);

      // Graceful shutdown drains active dispatcher cleanly
      httpMode = 'slow';
      httpSlowDelayMs = 200;
      const ev2 = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `graceful-stop-${Date.now()}`)
        .send({ event: 'shutdown.drain' });
      expect(ev2.status).toBe(202);

      startDispatcher();
      await new Promise((r) => setTimeout(r, 80));
      const stopResult = await stopDispatcher({ timeoutMs: 3000 });
      expect(stopResult.stopped).toBe(true);
      expect(stopResult.remainingWorkers).toBe(0);
    });
  });

  describe('D. Destination Endpoint Failure Modes', () => {
    it('handles HTTP 500, HTTP 429 Retry-After, HTTP timeout, connection refused, slow 200, and malformed TCP response', async () => {
      const { apiKey } = await createIsolatedTenantAndEndpoint(faultBaseUrl, {
        retryStrategy: 'EXPONENTIAL',
        retryMaxAttempts: 2,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 10000,
      });

      // 1. HTTP 500 -> RETRYING then DEAD (DLQ) after maxAttempts=2
      httpMode = 'status_500';
      const ev500 = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `dest-500-${Date.now()}`)
        .send({ case: 500 });
      const del500Id = (
        await query('SELECT id FROM deliveries WHERE event_id = $1', [ev500.body.id])
      ).rows[0].id;

      await poll();
      let row500 = (await query('SELECT state, attempt_count FROM deliveries WHERE id = $1', [del500Id])).rows[0];
      expect(row500.state).toBe('RETRYING');
      await query("UPDATE deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [del500Id]);
      await poll();
      row500 = (await query('SELECT state, attempt_count FROM deliveries WHERE id = $1', [del500Id])).rows[0];
      expect(row500.state).toBe('DEAD');
      expect(row500.attempt_count).toBe(2);

      // 2. HTTP 429 with Retry-After: 5 -> RATE_LIMITED & schedules retry >= 5s ahead
      httpMode = 'status_429';
      retryAfterHeaderValue = '5';
      const ev429 = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `dest-429-${Date.now()}`)
        .send({ case: 429 });
      const del429Id = (
        await query('SELECT id FROM deliveries WHERE event_id = $1', [ev429.body.id])
      ).rows[0].id;
      const before429Ms = Date.now();
      await poll();
      const row429 = (
        await query('SELECT state, next_attempt_at FROM deliveries WHERE id = $1', [del429Id])
      ).rows[0];
      expect(row429.state).toBe('RETRYING');
      expect(new Date(row429.next_attempt_at).getTime() - before429Ms).toBeGreaterThanOrEqual(4500);
      // Mark terminal so it doesn't block FIFO for subsequent tests on this endpoint
      await query("UPDATE deliveries SET state = 'DEAD' WHERE id = $1", [del429Id]);

      // 3. HTTP timeout
      httpMode = 'hang';
      config.http.readTimeoutMs = 150;
      const evTimeout = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `dest-to-${Date.now()}`)
        .send({ case: 'timeout' });
      const delTimeoutId = (
        await query('SELECT id FROM deliveries WHERE event_id = $1', [evTimeout.body.id])
      ).rows[0].id;
      await poll();
      const rowTimeout = (
        await query('SELECT state, last_error FROM deliveries WHERE id = $1', [delTimeoutId])
      ).rows[0];
      expect(rowTimeout.state).toBe('RETRYING');
      expect(rowTimeout.last_error).toMatch(/timeout/i);
      await query("UPDATE deliveries SET state = 'DEAD' WHERE id = $1", [delTimeoutId]);

      // 4. Slow 200 (within timeout)
      httpMode = 'slow';
      httpSlowDelayMs = 150;
      config.http.readTimeoutMs = 2000;
      const evSlow = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `dest-slow-${Date.now()}`)
        .send({ case: 'slow_ok' });
      const delSlowId = (
        await query('SELECT id FROM deliveries WHERE event_id = $1', [evSlow.body.id])
      ).rows[0].id;
      await poll();
      const rowSlow = (
        await query('SELECT state FROM deliveries WHERE id = $1', [delSlowId])
      ).rows[0];
      expect(rowSlow.state).toBe('SUCCEEDED');

      // 5. Connection refused (closed ephemeral port)
      const closedEp = await createIsolatedTenantAndEndpoint(`http://127.0.0.1:${closedTcpPort}/hook`);
      const evRefused = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${closedEp.apiKey}`)
        .set('Idempotency-Key', `dest-refused-${Date.now()}`)
        .send({ case: 'conn_refused' });
      const delRefusedId = (
        await query('SELECT id FROM deliveries WHERE event_id = $1', [evRefused.body.id])
      ).rows[0].id;
      await poll();
      const rowRefused = (
        await query('SELECT state, last_error FROM deliveries WHERE id = $1', [delRefusedId])
      ).rows[0];
      expect(rowRefused.state).toBe('RETRYING');
      expect(rowRefused.last_error).toMatch(/ECONNREFUSED|connect/i);

      // 6. Malformed HTTP response (raw TCP socket)
      const malformedEp = await createIsolatedTenantAndEndpoint(`http://127.0.0.1:${malformedTcpPort}/hook`);
      const evMalformed = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${malformedEp.apiKey}`)
        .set('Idempotency-Key', `dest-malformed-${Date.now()}`)
        .send({ case: 'malformed' });
      const delMalformedId = (
        await query('SELECT id FROM deliveries WHERE event_id = $1', [evMalformed.body.id])
      ).rows[0].id;
      await poll();
      const rowMalformed = (
        await query('SELECT state FROM deliveries WHERE id = $1', [delMalformedId])
      ).rows[0];
      expect(rowMalformed.state).toBe('RETRYING');
    });
  });

  describe('E & F. Multi-Instance Failure, Coordination & Data Integrity', () => {
    it('maintains data integrity across instance crash + multi-instance concurrent workers + shared quotas', async () => {
      httpMode = 'ok';
      const tA = await createIsolatedTenantAndEndpoint(faultBaseUrl);
      const tB = await createIsolatedTenantAndEndpoint(faultBaseUrl);
      const tC = await createIsolatedTenantAndEndpoint(faultBaseUrl);

      // Shared tenant quota across concurrent instances
      setBackpressureConfig({ maxPendingSystem: 1000, maxPendingTenant: 5, cacheTtlMs: 25 });
      const quotaAttempts = await Promise.allSettled(
        Array.from({ length: 12 }, (_, i) =>
          ingest(tA.tenantId, `mi-quota-${i}-${Date.now()}`, JSON.stringify({ idx: i }))
        )
      );
      const admittedA = quotaAttempts.filter((r) => r.status === 'fulfilled');
      const rejectedA = quotaAttempts.filter(
        (r) => r.status === 'rejected' && r.reason instanceof QueueCapacityExceededError
      );
      expect(admittedA.length).toBeLessThanOrEqual(5);
      expect(admittedA.length + rejectedA.length).toBe(12);

      // Ingest 5 events each for B and C (total across A, B, C)
      for (let i = 0; i < 5; i++) {
        await ingest(tB.tenantId, `mi-b-${i}-${Date.now()}`, JSON.stringify({ t: 'B', i }));
        await ingest(tC.tenantId, `mi-c-${i}-${Date.now()}`, JSON.stringify({ t: 'C', i }));
      }
      resetBackpressureConfig();

      const totalPendingRes = await query("SELECT count(*)::int AS cnt FROM deliveries WHERE state = 'PENDING'");
      const totalExpected = totalPendingRes.rows[0].cnt;

      // Simulate Instance 1 claiming 2 deliveries and crashing before completing them
      const crashedClaims = await deliveryRepository.claimBatch(
        [tA.endpointId, tB.endpointId, tC.endpointId],
        30000,
        { limit: 2 }
      );
      expect(crashedClaims).toHaveLength(2);
      await query(
        "UPDATE deliveries SET lease_until = now() - interval '1 minute', next_attempt_at = now() - interval '1 minute' WHERE id = ANY($1::uuid[])",
        [crashedClaims.map((d) => d.id)]
      );

      // Instance 2 recovers crashed leases
      const reaped = await recoverExpiredLeases();
      expect(reaped).toBe(2);

      // Two surviving instances (Worker Pool 1 & Worker Pool 2) claim & execute concurrently until drained
      const endpointsById = new Map([
        [tA.endpointId, await endpointRepository.findById(tA.endpointId)],
        [tB.endpointId, await endpointRepository.findById(tB.endpointId)],
        [tC.endpointId, await endpointRepository.findById(tC.endpointId)],
      ]);

      const runInstanceLoop = async () => {
        for (let round = 0; round < 15; round++) {
          const batch = await deliveryRepository.claimBatch(
            [tA.endpointId, tB.endpointId, tC.endpointId],
            30000,
            { limit: 3 }
          );
          if (batch.length === 0) break;
          await Promise.all(
            batch.map(async (del) => {
              const ep = endpointsById.get(del.endpointId);
              const attempt = await executeAttempt(del, ep);
              await handleOutcome(del, attempt.outcome, attempt, ep);
            })
          );
        }
      };

      await Promise.all([runInstanceLoop(), runInstanceLoop()]);

      // Data integrity checks (Section F):
      // 1. All events delivered exactly once (unique webhookId count == totalExpected)
      const uniqueDeliveredIds = new Set(receivedDeliveries.map((r) => r.webhookId));
      expect(receivedDeliveries.length).toBe(totalExpected);
      expect(uniqueDeliveredIds.size).toBe(totalExpected);

      // 2. All deliveries in SUCCEEDED state, 0 PENDING/IN_FLIGHT/RETRYING/DEAD
      const stateCounts = await query('SELECT state, count(*)::int AS cnt FROM deliveries GROUP BY state');
      expect(stateCounts.rows).toEqual([{ state: 'SUCCEEDED', cnt: totalExpected }]);

      // 3. Tenant ownership integrity
      const ownershipCheck = await query(`
        SELECT count(*)::int AS mismatches
        FROM deliveries d
        JOIN events ev ON d.event_id = ev.id
        JOIN endpoints ep ON d.endpoint_id = ep.id
        WHERE ev.tenant_id <> ep.tenant_id
      `);
      expect(ownershipCheck.rows[0].mismatches).toBe(0);
    });
  });
});
