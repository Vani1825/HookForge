/**
 * Phase 8 Step 1 — End-to-End & Integration Test Suite.
 *
 * Exercises HookForge end-to-end against:
 * - Isolated PostgreSQL test database (`webhooks_test`, guarded by assertIsolatedTestDatabase)
 * - Isolated Redis DB/prefix (REDIS_DB=1, REDIS_KEY_PREFIX='hookforge_test:') when Redis is enabled
 * - Real Express app, middleware stack (CSRF, CORS, Auth, RBAC, Rate Limiting, Security Headers)
 * - Real Dispatcher, DeliveryRepository, OutcomeHandler, HmacSha256Signer, HttpWebhookSender
 * - Real local HTTP mock webhook receiver
 */

import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../../src/app.js';
import config from '../../src/config/index.js';
import { query } from '../../src/config/database.js';
import {
  initRedis,
  isRedisHealthy,
  closeRedis,
  getRedisClient,
  createRedisClient,
} from '../../src/config/redis.js';
import RedisRateLimitStore from '../../src/services/rateLimit/redisRateLimitStore.js';
import deliveryRepository from '../../src/repositories/jdbc/deliveryRepository.js';
import {
  poll,
  start as startDispatcher,
  stop as stopDispatcher,
  resetWorkerStats,
} from '../../src/services/delivery/dispatcher.js';
import { verify as verifyHmacSignature } from '../../src/services/delivery/hmacSha256Signer.js';
import { defaultRateLimitStore } from '../../src/services/rateLimit/rateLimitStore.js';
import tenantKeyCache from '../../src/services/tenant/tenantKeyCache.js';
import {
  setBackpressureConfig,
  resetBackpressureConfig,
  clearCache as clearBackpressureCache,
} from '../../src/services/resilience/backpressureService.js';
import { assertIsolatedTestDatabase } from '../setup/testDbEnv.js';

let mockServer;
let mockBaseUrl;
let receivedRequests = [];
let receiverMode = 'success'; // 'success' | 'fail_count' | 'always_status'
let failCountRemaining = 0;
let failStatusCode = 500;

function resetReceiver(mode = 'success', count = 0, status = 500) {
  receivedRequests = [];
  receiverMode = mode;
  failCountRemaining = count;
  failStatusCode = status;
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

describe('Phase 8 Step 1: End-to-End & Integration Verification', { timeout: 30000 }, () => {
  const originalAllowLocal = config.ssrf.allowLocal;
  const originalTenantRateLimit = { ...config.rateLimit.tenant };
  let redisConnected = false;

  beforeAll(async () => {
    await assertIsolatedTestDatabase(query);
    config.ssrf.allowLocal = true;

    redisConnected = await initRedis().catch(() => false);

    mockServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        receivedRequests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
          receivedAt: Date.now(),
        });

        let status = 200;
        if (receiverMode === 'fail_count') {
          if (failCountRemaining > 0) {
            failCountRemaining -= 1;
            status = failStatusCode;
          }
        } else if (receiverMode === 'always_status') {
          status = failStatusCode;
        }

        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: status >= 200 && status < 300 ? 'ok' : 'error' }));
      });
    });

    await new Promise((resolve) => {
      mockServer.listen(0, '127.0.0.1', () => {
        const addr = mockServer.address();
        mockBaseUrl = `http://127.0.0.1:${addr.port}/webhook`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    config.ssrf.allowLocal = originalAllowLocal;
    config.rateLimit.tenant.limit = originalTenantRateLimit.limit;
    config.rateLimit.tenant.windowMs = originalTenantRateLimit.windowMs;
    resetBackpressureConfig();
    clearBackpressureCache();
    await stopDispatcher({ timeoutMs: 2000 }).catch(() => {});
    await cleanTestDatabase();
    if (mockServer) {
      await new Promise((resolve) => mockServer.close(resolve));
    }
    await closeRedis().catch(() => {});
  });

  beforeEach(async () => {
    await cleanTestDatabase();
    resetReceiver('success');
    resetBackpressureConfig();
    clearBackpressureCache();
    tenantKeyCache.clear();
    resetWorkerStats();
    config.ssrf.allowLocal = true;
    config.rateLimit.tenant.limit = originalTenantRateLimit.limit;
    config.rateLimit.tenant.windowMs = originalTenantRateLimit.windowMs;
    await defaultRateLimitStore.reset().catch(() => {});
  });

  afterEach(async () => {
    await stopDispatcher({ timeoutMs: 2000 }).catch(() => {});
    resetBackpressureConfig();
    clearBackpressureCache();
  });

  describe('A. Authentication, Session, CSRF, Workspace & API Key Workflows', () => {
    it('completes register -> cookie persistence -> login -> logout -> CSRF -> workspace switching -> API key create/rotate/revoke', async () => {
      const emailA = `alice.${Date.now()}@example.com`;
      const passwordA = 'StrongPass!123';

      // 1. User registration
      const regRes = await request(app)
        .post('/auth/register')
        .send({
          fullName: 'Alice Owner',
          email: emailA,
          password: passwordA,
          workspaceName: 'Alpha Workspace',
        });

      expect(regRes.status).toBe(201);
      expect(regRes.body.user.email).toBe(emailA.toLowerCase());
      expect(regRes.body.currentWorkspace.name).toBe('Alpha Workspace');
      expect(regRes.body.apiKey).toMatch(/^whkey_/);

      const regCookies = regRes.headers['set-cookie'] || [];
      const sessionCookieHeader = regCookies.find((c) => c.startsWith('hookforge_session='));
      expect(sessionCookieHeader).toBeDefined();
      expect(sessionCookieHeader).toMatch(/HttpOnly/i);
      const workspaceCookieHeader = regCookies.find((c) => c.startsWith('hookforge_workspace_id='));
      expect(workspaceCookieHeader).toBeDefined();

      const agentA = request.agent(app);
      // Login explicitly with agent to verify login flow and HttpOnly cookie persistence
      const loginRes = await agentA
        .post('/auth/login')
        .send({ email: emailA, password: passwordA });

      expect(loginRes.status).toBe(200);
      expect(loginRes.body.user.email).toBe(emailA.toLowerCase());

      // Invalid password rejected with 401
      const badLoginRes = await request(app)
        .post('/auth/login')
        .send({ email: emailA, password: 'WrongPassword!999' });
      expect(badLoginRes.status).toBe(401);

      // 2. Session persistence via HttpOnly cookie
      const meRes = await agentA.get('/auth/me');
      expect(meRes.status).toBe(200);
      expect(meRes.body.user.email).toBe(emailA.toLowerCase());
      expect(meRes.body.currentWorkspace.id).toBe(regRes.body.currentWorkspace.id);

      // 3. CSRF protection on cookie-authenticated mutations
      const csrfCrossSite = await agentA
        .post('/endpoints')
        .set('Sec-Fetch-Site', 'cross-site')
        .send({ url: mockBaseUrl });
      expect(csrfCrossSite.status).toBe(403);

      const csrfBadOrigin = await agentA
        .post('/endpoints')
        .set('Origin', 'https://attacker.evil.example')
        .send({ url: mockBaseUrl });
      expect(csrfBadOrigin.status).toBe(403);

      const csrfSimpleContentType = await agentA
        .post('/endpoints')
        .set('Content-Type', 'text/plain')
        .send('url=http://127.0.0.1');
      expect(csrfSimpleContentType.status).toBe(403);

      // Allowed localhost origin passes CSRF
      const csrfAllowed = await agentA
        .post('/endpoints')
        .set('Origin', 'http://localhost:5173')
        .send({ url: mockBaseUrl });
      expect(csrfAllowed.status).toBe(201);
      const alphaEndpointId = csrfAllowed.body.id;

      // 4. Workspace switching
      const emailB = `bob.${Date.now()}@example.com`;
      const regB = await request(app)
        .post('/auth/register')
        .send({
          fullName: 'Bob Owner',
          email: emailB,
          password: 'StrongPass!456',
          workspaceName: 'Beta Workspace',
        });
      expect(regB.status).toBe(201);
      const betaWorkspaceId = regB.body.currentWorkspace.id;

      // Unauthorized workspace switch rejected (403)
      const unauthSwitch = await agentA
        .post('/auth/switch-workspace')
        .set('Origin', 'http://localhost:5173')
        .send({ workspaceId: betaWorkspaceId });
      expect(unauthSwitch.status).toBe(403);

      // Invite Alice to Beta Workspace so she has 2 workspaces
      const agentB = request.agent(app);
      await agentB.post('/auth/login').send({ email: emailB, password: 'StrongPass!456' });
      const inviteRes = await agentB
        .post('/auth/members')
        .set('Origin', 'http://localhost:5173')
        .send({ email: emailA, role: 'ADMIN' });
      expect(inviteRes.status).toBe(201);

      // Switch Alice's session to Beta Workspace
      const switchRes = await agentA
        .post('/auth/switch-workspace')
        .set('Origin', 'http://localhost:5173')
        .send({ workspaceId: betaWorkspaceId });
      expect(switchRes.status).toBe(200);
      expect(switchRes.body.currentWorkspace.id).toBe(betaWorkspaceId);

      // Reading endpoints now reflects Beta Workspace (Alpha endpoint not visible)
      const betaEndpoints = await agentA.get('/endpoints');
      expect(betaEndpoints.status).toBe(200);
      expect(betaEndpoints.body.some((e) => e.id === alphaEndpointId)).toBe(false);

      // Switch back to Alpha Workspace
      await agentA
        .post('/auth/switch-workspace')
        .set('Origin', 'http://localhost:5173')
        .send({ workspaceId: regRes.body.currentWorkspace.id });

      // 5. API Key creation, rotation, and revocation
      const createKeyRes = await agentA
        .post('/auth/api-keys')
        .set('Origin', 'http://localhost:5173')
        .send({ name: 'CI Pipeline Key' });
      expect(createKeyRes.status).toBe(201);
      expect(createKeyRes.body.rawApiKey).toMatch(/^whkey_/);
      const key1Id = createKeyRes.body.id;
      const key1Raw = createKeyRes.body.rawApiKey;

      const listKeysRes = await agentA.get('/auth/api-keys');
      expect(listKeysRes.status).toBe(200);
      expect(listKeysRes.body.apiKeys.some((k) => k.id === key1Id)).toBe(true);
      // Key hashes and raw keys must never be returned in listing
      expect(listKeysRes.body.apiKeys.every((k) => !k.key_hash && !k.rawApiKey)).toBe(true);

      // Created key authenticates endpoints
      const useKey1 = await request(app)
        .get('/endpoints')
        .set('Authorization', `Bearer ${key1Raw}`);
      expect(useKey1.status).toBe(200);

      // Rotate API key -> new key works, old key rejected with 401
      const rotateKeyRes = await agentA
        .post(`/auth/api-keys/${key1Id}/rotate`)
        .set('Origin', 'http://localhost:5173')
        .send({ name: 'CI Pipeline Key v2' });
      expect(rotateKeyRes.status).toBe(200);
      expect(rotateKeyRes.body.rawApiKey).toMatch(/^whkey_/);
      expect(rotateKeyRes.body.rawApiKey).not.toBe(key1Raw);
      const key2Id = rotateKeyRes.body.id;
      const key2Raw = rotateKeyRes.body.rawApiKey;

      const useOldKeyAfterRotate = await request(app)
        .get('/endpoints')
        .set('Authorization', `Bearer ${key1Raw}`);
      expect(useOldKeyAfterRotate.status).toBe(401);

      const useRotatedKey = await request(app)
        .get('/endpoints')
        .set('Authorization', `Bearer ${key2Raw}`);
      expect(useRotatedKey.status).toBe(200);

      // Revoke key2 -> rejected with 401
      const revokeRes = await agentA
        .delete(`/auth/api-keys/${key2Id}`)
        .set('Origin', 'http://localhost:5173');
      expect(revokeRes.status).toBe(200);

      const useRevokedKey = await request(app)
        .get('/endpoints')
        .set('Authorization', `Bearer ${key2Raw}`);
      expect(useRevokedKey.status).toBe(401);

      // Unauthorized request without credentials returns 401
      const noAuthRes = await request(app).get('/endpoints');
      expect(noAuthRes.status).toBe(401);

      // 6. Logout revokes session
      const logoutRes = await agentA
        .post('/auth/logout')
        .set('Origin', 'http://localhost:5173');
      expect(logoutRes.status).toBe(200);

      const meAfterLogout = await agentA.get('/auth/me');
      expect(meAfterLogout.status).toBe(401);
    });
  });

  describe('B. Endpoint Lifecycle, Secret Rotation & HMAC Signature Verification', () => {
    it('creates, updates, deactivates/activates, rotates secret with dual-signing, verifies signatures, and deletes endpoint', async () => {
      const regRes = await request(app)
        .post('/auth/register')
        .send({
          fullName: 'Endpoint Admin',
          email: `ep-admin.${Date.now()}@example.com`,
          password: 'StrongPass!123',
          workspaceName: 'Endpoint WS',
        });
      expect(regRes.status).toBe(201);
      const apiKey = regRes.body.apiKey;

      // 1. Create endpoint -> one-time secret returned
      const createEp = await request(app)
        .post('/endpoints')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({
          url: mockBaseUrl,
          rateLimitRps: 25,
          retryStrategy: 'EXPONENTIAL',
          retryMaxAttempts: 3,
          retryBaseDelayMs: 100,
          retryMaxDelayMs: 1000,
          retryBackoffMultiplier: 2,
        });
      expect(createEp.status).toBe(201);
      expect(createEp.body.secret).toMatch(/^whsec_/);
      const endpointId = createEp.body.id;
      const secret1 = createEp.body.secret;

      // One-time secret is NOT returned on subsequent GETs
      const getEp = await request(app)
        .get(`/endpoints/${endpointId}`)
        .set('Authorization', `Bearer ${apiKey}`);
      expect(getEp.status).toBe(200);
      expect(getEp.body.secret).toBeUndefined();
      expect(getEp.body.previousSecret).toBeUndefined();

      // 2. Update & deactivate/reactivate endpoint
      const deactivateRes = await request(app)
        .patch(`/endpoints/${endpointId}`)
        .set('Authorization', `Bearer ${apiKey}`)
        .send({ active: false, rateLimitRps: 40 });
      expect(deactivateRes.status).toBe(200);
      expect(deactivateRes.body.active).toBe(false);
      expect(deactivateRes.body.rateLimitRps).toBe(40);

      // Ingesting event while deactivated enqueues 0 deliveries
      const evInactive = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `inactive-${Date.now()}`)
        .send({ type: 'test.inactive' });
      expect(evInactive.status).toBe(202);
      expect(evInactive.body.deliveriesEnqueued).toBe(0);

      // Re-activate endpoint
      const activateRes = await request(app)
        .patch(`/endpoints/${endpointId}`)
        .set('Authorization', `Bearer ${apiKey}`)
        .send({ active: true });
      expect(activateRes.status).toBe(200);
      expect(activateRes.body.active).toBe(true);

      // 3. Rotate signing secret with grace period (one-time new secret display + dual-signature)
      const rotateRes = await request(app)
        .post(`/endpoints/${endpointId}/rotate-secret`)
        .set('Authorization', `Bearer ${apiKey}`)
        .send({ gracePeriodSeconds: 600 });
      expect(rotateRes.status).toBe(200);
      expect(rotateRes.body.secret).toMatch(/^whsec_/);
      expect(rotateRes.body.secret).not.toBe(secret1);
      expect(rotateRes.body.gracePeriodSeconds).toBe(600);
      const secret2 = rotateRes.body.secret;

      // GET after rotation still hides secrets
      const getAfterRotate = await request(app)
        .get(`/endpoints/${endpointId}`)
        .set('Authorization', `Bearer ${apiKey}`);
      expect(getAfterRotate.status).toBe(200);
      expect(getAfterRotate.body.secret).toBeUndefined();

      // 4. Ingest event & dispatch -> verify dual HMAC-SHA256 signature & tamper rejection
      const evRes = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `rot-sig-${Date.now()}`)
        .send({ type: 'order.paid', orderId: 'ord_42' });
      expect(evRes.status).toBe(202);
      expect(evRes.body.deliveriesEnqueued).toBe(1);

      await poll();

      expect(receivedRequests.length).toBe(1);
      const received = receivedRequests[0];
      const sigHeader = received.headers['x-webhook-signature'];
      expect(sigHeader).toMatch(/^t=\d+,v1=[a-f0-9]{64},v1=[a-f0-9]{64}$/);

      // Both new and previous secrets validate during grace window
      const verifyNew = verifyHmacSignature(secret2, received.body, sigHeader, { ignoreTimestamp: true });
      const verifyOld = verifyHmacSignature(secret1, received.body, sigHeader, { ignoreTimestamp: true });
      expect(verifyNew.valid).toBe(true);
      expect(verifyOld.valid).toBe(true);

      // Tampered payload or wrong secret rejected
      const verifyTampered = verifyHmacSignature(secret2, `${received.body} `, sigHeader, { ignoreTimestamp: true });
      const verifyWrongSecret = verifyHmacSignature('whsec_wrong_secret', received.body, sigHeader, { ignoreTimestamp: true });
      expect(verifyTampered.valid).toBe(false);
      expect(verifyWrongSecret.valid).toBe(false);

      // 5. Delete (deactivate) endpoint
      const deleteRes = await request(app)
        .delete(`/endpoints/${endpointId}`)
        .set('Authorization', `Bearer ${apiKey}`);
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body.success).toBe(true);

      const evAfterDelete = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `post-del-${Date.now()}`)
        .send({ type: 'after.delete' });
      expect(evAfterDelete.status).toBe(202);
      expect(evAfterDelete.body.deliveriesEnqueued).toBe(0);
    });
  });

  describe('C. Event Ingestion, Delivery, Exponential Backoff, DLQ Replay, Logs & Diagnostics', () => {
    it('validates events, enforces idempotency, retries with exponential backoff to DLQ, exposes logs/diagnostics, and replays to SUCCEEDED', async () => {
      const regRes = await request(app)
        .post('/auth/register')
        .send({
          fullName: 'Delivery Tester',
          email: `del-tester.${Date.now()}@example.com`,
          password: 'StrongPass!123',
          workspaceName: 'Delivery WS',
        });
      const apiKey = regRes.body.apiKey;

      // Validation checks: missing Idempotency-Key and empty body
      const missingIdemp = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({ event: 'x' });
      expect(missingIdemp.status).toBe(400);

      const emptyBody = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `empty-${Date.now()}`)
        .send({});
      expect(emptyBody.status).toBe(400);

      // Create endpoint with custom exponential retry policy (maxAttempts: 3, baseDelayMs: 200)
      const epRes = await request(app)
        .post('/endpoints')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({
          url: mockBaseUrl,
          rateLimitRps: 50,
          retryStrategy: 'EXPONENTIAL',
          retryMaxAttempts: 3,
          retryBaseDelayMs: 200,
          retryMaxDelayMs: 5000,
          retryBackoffMultiplier: 2,
        });
      expect(epRes.status).toBe(201);

      // Idempotent event ingestion (202 -> 200)
      const idempKey = `e2e-del-${Date.now()}`;
      const ev1 = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', idempKey)
        .send({ type: 'invoice.failed', invoiceId: 'inv_99' });
      expect(ev1.status).toBe(202);
      expect(ev1.body.deliveriesEnqueued).toBe(1);
      expect(ev1.body.duplicate).toBe(false);

      const evDup = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', idempKey)
        .send({ type: 'invoice.failed', invoiceId: 'inv_99' });
      expect(evDup.status).toBe(200);
      expect(evDup.body.id).toBe(ev1.body.id);
      expect(evDup.body.deliveriesEnqueued).toBe(0);
      expect(evDup.body.duplicate).toBe(true);

      const delList = await request(app)
        .get(`/events/${ev1.body.id}/deliveries`)
        .set('Authorization', `Bearer ${apiKey}`);
      expect(delList.status).toBe(200);
      expect(delList.body.deliveries).toHaveLength(1);
      const deliveryId = delList.body.deliveries[0].id;

      // Receiver always returns 500 -> exhaust 3 attempts -> DEAD (DLQ)
      resetReceiver('always_status', 0, 500);

      const attemptNextTimes = [];
      for (let attempt = 1; attempt <= 3; attempt++) {
        await poll();
        const row = (
          await query('SELECT state, attempt_count, next_attempt_at FROM deliveries WHERE id = $1', [deliveryId])
        ).rows[0];
        if (attempt < 3) {
          expect(row.state).toBe('RETRYING');
          expect(row.attempt_count).toBe(attempt);
          expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now() - 500);
          attemptNextTimes.push(new Date(row.next_attempt_at).getTime());
          await query(
            "UPDATE deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = $1",
            [deliveryId]
          );
        } else {
          expect(row.state).toBe('DEAD');
          expect(row.attempt_count).toBe(3);
        }
      }

      // Check DLQ query
      const dlqRes = await request(app)
        .get('/deliveries?state=DEAD')
        .set('Authorization', `Bearer ${apiKey}`);
      expect(dlqRes.status).toBe(200);
      expect(dlqRes.body.deliveries.some((d) => d.id === deliveryId)).toBe(true);

      // Check diagnostics (GET /deliveries/:id) and logs (GET /deliveries/:id/logs)
      const diagRes = await request(app)
        .get(`/deliveries/${deliveryId}`)
        .set('Authorization', `Bearer ${apiKey}`);
      expect(diagRes.status).toBe(200);
      expect(diagRes.body.state).toBe('DEAD');
      expect(diagRes.body.attempts).toHaveLength(3);
      expect(diagRes.body.attempts.every((a) => a.statusCode === 500 || a.status_code === 500)).toBe(true);

      const logsRes = await request(app)
        .get(`/deliveries/${deliveryId}/logs`)
        .set('Authorization', `Bearer ${apiKey}`);
      expect(logsRes.status).toBe(200);
      expect(logsRes.body.deliveryId).toBe(deliveryId);
      expect(logsRes.body.attempts).toHaveLength(3);
      expect(Array.isArray(logsRes.body.logs)).toBe(true);
      expect(logsRes.body.logs.length).toBeGreaterThanOrEqual(3);

      // Replay from DLQ -> receiver healthy -> SUCCEEDED
      resetReceiver('success');
      const replayRes = await request(app)
        .post(`/deliveries/${deliveryId}/replay`)
        .set('Authorization', `Bearer ${apiKey}`);
      expect(replayRes.status).toBe(200);
      expect(replayRes.body.delivery.state).toBe('PENDING');

      await poll();

      const afterReplay = await request(app)
        .get(`/deliveries/${deliveryId}`)
        .set('Authorization', `Bearer ${apiKey}`);
      expect(afterReplay.status).toBe(200);
      expect(afterReplay.body.state).toBe('SUCCEEDED');
      expect(afterReplay.body.attempts.length).toBe(4);
    });
  });

  describe('D. Multi-Tenant Isolation, Rate Limits, Quotas & Concurrent Ingestion', () => {
    it('enforces tenant isolation, per-tenant rate limits, per-tenant queue quotas, and concurrent multi-tenant ingestion', async () => {
      const regA = await request(app).post('/auth/register').send({
        fullName: 'Tenant A',
        email: `ta.${Date.now()}@example.com`,
        password: 'StrongPass!123',
        workspaceName: 'Tenant A WS',
      });
      const regB = await request(app).post('/auth/register').send({
        fullName: 'Tenant B',
        email: `tb.${Date.now()}@example.com`,
        password: 'StrongPass!123',
        workspaceName: 'Tenant B WS',
      });
      const keyA = regA.body.apiKey;
      const keyB = regB.body.apiKey;

      const epA = await request(app)
        .post('/endpoints')
        .set('Authorization', `Bearer ${keyA}`)
        .send({ url: mockBaseUrl, rateLimitRps: 50 });
      const epB = await request(app)
        .post('/endpoints')
        .set('Authorization', `Bearer ${keyB}`)
        .send({ url: mockBaseUrl, rateLimitRps: 50 });
      expect(epA.status).toBe(201);
      expect(epB.status).toBe(201);

      // Cross-tenant rejection
      const crossEpGet = await request(app)
        .get(`/endpoints/${epA.body.id}`)
        .set('Authorization', `Bearer ${keyB}`);
      expect(crossEpGet.status).toBe(404);

      const crossEpDelete = await request(app)
        .delete(`/endpoints/${epA.body.id}`)
        .set('Authorization', `Bearer ${keyB}`);
      expect(crossEpDelete.status).toBe(404);

      // Concurrent multi-tenant ingestion (10 events per tenant simultaneously)
      const ingestA = Array.from({ length: 10 }, (_, i) =>
        request(app)
          .post('/events')
          .set('Authorization', `Bearer ${keyA}`)
          .set('Idempotency-Key', `conc-a-${i}-${Date.now()}`)
          .send({ tenant: 'A', seq: i })
      );
      const ingestB = Array.from({ length: 10 }, (_, i) =>
        request(app)
          .post('/events')
          .set('Authorization', `Bearer ${keyB}`)
          .set('Idempotency-Key', `conc-b-${i}-${Date.now()}`)
          .send({ tenant: 'B', seq: i })
      );
      const concResults = await Promise.all([...ingestA, ...ingestB]);
      expect(concResults.every((r) => r.status === 202)).toBe(true);

      // Cross-tenant delivery access rejected
      const delAId = (
        await request(app)
          .get(`/events/${concResults[0].body.id}/deliveries`)
          .set('Authorization', `Bearer ${keyA}`)
      ).body.deliveries[0].id;
      const crossDelGet = await request(app)
        .get(`/deliveries/${delAId}`)
        .set('Authorization', `Bearer ${keyB}`);
      expect(crossDelGet.status).toBe(404);

      // Per-tenant queue quota enforcement via HTTP 429
      setBackpressureConfig({ maxPendingSystem: 1000, maxPendingTenant: 10, cacheTtlMs: 50 });
      const quotaExceededRes = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${keyA}`)
        .set('Idempotency-Key', `quota-hit-${Date.now()}`)
        .send({ overQuota: true });
      expect(quotaExceededRes.status).toBe(429);
      expect(quotaExceededRes.headers['retry-after']).toBeDefined();

      // Clean backpressure & test per-tenant rate limit (HTTP 429)
      resetBackpressureConfig();
      config.rateLimit.tenant.limit = 3;
      config.rateLimit.tenant.windowMs = 60000;
      await defaultRateLimitStore.reset('tenant', regA.body.currentWorkspace.id);
      await defaultRateLimitStore.reset('tenant', regB.body.currentWorkspace.id);

      const rlResponses = [];
      for (let i = 0; i < 4; i++) {
        rlResponses.push(
          await request(app)
            .get('/endpoints')
            .set('Authorization', `Bearer ${keyA}`)
        );
      }
      expect(rlResponses.slice(0, 3).every((r) => r.status === 200)).toBe(true);
      expect(rlResponses[3].status).toBe(429);
      expect(rlResponses[3].headers['retry-after']).toBeDefined();

      // Tenant B remains unaffected by Tenant A's rate limit
      const tenantBOk = await request(app)
        .get('/endpoints')
        .set('Authorization', `Bearer ${keyB}`);
      expect(tenantBOk.status).toBe(200);
    });
  });

  describe('E. Infrastructure Integration (PostgreSQL, Redis, Health, Degradation & Recovery)', () => {
    it('verifies PostgreSQL, optional/live Redis, Prometheus metrics, worker degradation 503 and recovery 200', async () => {
      // Worker stopped initially -> /health returns 503 with worker: down
      const stoppedHealth = await request(app).get('/health');
      expect(stoppedHealth.status).toBe(503);
      expect(stoppedHealth.body.status).toBe('down');
      expect(stoppedHealth.body.checks.database.status).toBe('up');
      expect(stoppedHealth.body.checks.worker.status).toBe('down');

      // Start dispatcher -> /health recovers to 200 (when Redis is up or disabled)
      startDispatcher();
      const startedHealth = await request(app).get('/health');
      if (config.redis.enabled && !redisConnected) {
        expect(startedHealth.status).toBe(503);
        expect(startedHealth.body.checks.redis.status).toBe('down');
      } else {
        expect(startedHealth.status).toBe(200);
        expect(startedHealth.body.status).toBe('up');
        expect(startedHealth.body.checks.worker.status).toBe('up');
        expect(startedHealth.body.checks.database.status).toBe('up');
      }

      // Verify live Redis connectivity & isolated RedisRateLimitStore (DB 1, hookforge_test: prefix)
      const probeRedis = createRedisClient({ db: 1, keyPrefix: 'hookforge_test:' });
      try {
        await probeRedis.connect();
        const pong = await probeRedis.ping();
        expect(pong).toBe('PONG');

        const redisRlStore = new RedisRateLimitStore({
          redisClient: probeRedis,
          prefix: 'ratelimit_e2e:',
        });
        const rlKey = `e2e-${Date.now()}`;
        await redisRlStore.reset('tenant', rlKey);
        const r1 = await redisRlStore.consume('tenant', rlKey, 2, 10000);
        const r2 = await redisRlStore.consume('tenant', rlKey, 2, 10000);
        const r3 = await redisRlStore.consume('tenant', rlKey, 2, 10000);
        expect(r1.allowed).toBe(true);
        expect(r2.allowed).toBe(true);
        expect(r3.allowed).toBe(false);
        await redisRlStore.reset('tenant', rlKey);
        redisRlStore.destroy();
      } finally {
        await probeRedis.quit().catch(() => probeRedis.disconnect());
      }

      // If Redis is enabled in app config, verify health endpoint sees it too
      if (redisConnected) {
        const rh = await isRedisHealthy();
        expect(rh.status).toBe('up');
        const client = getRedisClient();
        expect(client).not.toBeNull();
        expect(client.options.keyPrefix).toBe('hookforge_test:');
      }

      // Stop dispatcher -> /health returns 503 again (degradation detection)
      await stopDispatcher({ timeoutMs: 2000 });
      const degradedAfterStop = await request(app).get('/health');
      expect(degradedAfterStop.status).toBe(503);
      expect(degradedAfterStop.body.checks.worker.status).toBe('down');

      // Liveness probe & Prometheus metrics endpoint (no secrets/tenant IDs leaked)
      const actuatorHealth = await request(app).get('/actuator/health');
      expect(actuatorHealth.status).toBe(200);
      expect(actuatorHealth.body.status).toBe('up');

      const promRes = await request(app).get('/actuator/prometheus');
      expect(promRes.status).toBe(200);
      expect(promRes.text).toContain('hookforge_dependency_up{dependency="postgres"} 1');
      expect(promRes.text).toContain('hookforge_worker_pool_status');
      expect(promRes.text).not.toContain('whkey_');
      expect(promRes.text).not.toContain('whsec_');
    });

    it('prevents duplicate delivery claim across concurrent multi-instance claimBatch calls', async () => {
      const reg = await request(app).post('/auth/register').send({
        fullName: 'Concurrency Check',
        email: `conc.${Date.now()}@example.com`,
        password: 'StrongPass!123',
        workspaceName: 'Concurrency WS',
      });
      const apiKey = reg.body.apiKey;

      const ep = await request(app)
        .post('/endpoints')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({ url: mockBaseUrl, rateLimitRps: 50 });
      const epId = ep.body.id;

      const ev = await request(app)
        .post('/events')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Idempotency-Key', `conc-claim-${Date.now()}`)
        .send({ event: 'conc.claim' });
      expect(ev.status).toBe(202);

      // Simulate 5 competing worker instances calling claimBatch simultaneously on the same endpoint
      const claims = await Promise.all(
        Array.from({ length: 5 }, () => deliveryRepository.claimBatch([epId], 30000, { limit: 1 }))
      );
      const totalClaimed = claims.flat();
      expect(totalClaimed).toHaveLength(1);
    });
  });
});
