/**
 * Tests for Webhook Signing-Secret Generation, Encryption at Rest, Verification,
 * Grace-Period Dual-Signing, and Secret Rotation API.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';
import request from 'supertest';
import express from 'express';
import {
  sign,
  signWithRotation,
  verify,
} from '../../../src/services/delivery/hmacSha256Signer.js';
import { encryptSecret } from '../../../src/utils/secretEncryption.js';

describe('Webhook Signing-Secret Lifecycle & Rotation', () => {
  describe('HMAC-SHA256 Signer & Dual-Signature Verification', () => {
    const primarySecret = 'whsec_primary_secret_value_123456';
    const previousSecret = 'whsec_previous_secret_value_abcdef';
    const payload = JSON.stringify({ event: 'invoice.paid', amount: 4200 });
    const nowTs = 1760000000;

    it('signs and verifies payload with a single secret using timing-safe comparison', () => {
      const header = sign(primarySecret, payload, nowTs);
      expect(header).toMatch(/^t=1760000000,v1=[0-9a-f]{64}$/);

      const ok = verify(primarySecret, payload, header, { nowSeconds: nowTs + 10 });
      expect(ok.valid).toBe(true);
      expect(ok.timestamp).toBe(nowTs);
      expect(ok.matchedSecretIndex).toBe(0);

      const wrongSecret = verify(previousSecret, payload, header, { nowSeconds: nowTs + 10 });
      expect(wrongSecret.valid).toBe(false);
      expect(wrongSecret.reason).toBe('Signature mismatch');

      const tamperedBody = verify(primarySecret, '{"event":"tampered"}', header, {
        nowSeconds: nowTs + 10,
      });
      expect(tamperedBody.valid).toBe(false);
    });

    it('rejects signatures outside timestamp replay tolerance window', () => {
      const header = sign(primarySecret, payload, nowTs);
      const expired = verify(primarySecret, payload, header, {
        nowSeconds: nowTs + 600,
        toleranceSeconds: 300,
      });
      expect(expired.valid).toBe(false);
      expect(expired.reason).toMatch(/tolerance/i);
    });

    it('emits dual v1 signatures during grace period so both old and new secrets verify', () => {
      const dualHeader = signWithRotation(primarySecret, payload, nowTs, previousSecret);
      const v1Matches = dualHeader.match(/v1=[0-9a-f]{64}/g);
      expect(v1Matches).toHaveLength(2);

      // Receiver already updated to new primary secret succeeds
      const verifyNew = verify(primarySecret, payload, dualHeader, { nowSeconds: nowTs + 5 });
      expect(verifyNew.valid).toBe(true);

      // Receiver still using previous secret during grace period succeeds
      const verifyOld = verify(previousSecret, payload, dualHeader, { nowSeconds: nowTs + 5 });
      expect(verifyOld.valid).toBe(true);

      // Unrelated third secret fails
      const verifyWrong = verify('whsec_unrelated', payload, dualHeader, { nowSeconds: nowTs + 5 });
      expect(verifyWrong.valid).toBe(false);
    });
  });

  describe('Repository AES-256-GCM Rotation Storage', () => {
    beforeEach(() => {
      vi.resetModules();
    });

    it('encrypts rotated new secret and optional previous secret cleanly at rest', async () => {
      const mockQuery = vi.fn();
      vi.doMock('../../../src/config/database.js', () => ({
        query: mockQuery,
      }));

      const repo = (await import('../../../src/repositories/jdbc/endpointRepository.js')).default;
      const oldSecret = 'whsec_old_secret_for_grace_window';
      const newSecret = 'whsec_new_rotated_secret_987654';
      const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
      const rotatedAt = new Date().toISOString();

      const encNew = encryptSecret(newSecret);
      const encPrev = encryptSecret(oldSecret);

      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: '987e6543-e89b-12d3-a456-426614174999',
            tenant_id: '123e4567-e89b-12d3-a456-426614174000',
            url: 'https://hooks.example.com/events',
            secret: null,
            secret_ciphertext: encNew.ciphertext,
            secret_iv: encNew.iv,
            secret_tag: encNew.tag,
            secret_version: encNew.version,
            previous_secret_ciphertext: encPrev.ciphertext,
            previous_secret_iv: encPrev.iv,
            previous_secret_tag: encPrev.tag,
            previous_secret_version: encPrev.version,
            previous_secret_expires_at: expiresAt,
            secret_rotated_at: rotatedAt,
            active: true,
            rate_limit_rps: 10,
            next_seq: 1,
            circuit_state: 'CLOSED',
            consecutive_failures: 0,
            created_at: new Date(),
          },
        ],
      });

      const updated = await repo.rotateSecret(
        '987e6543-e89b-12d3-a456-426614174999',
        '123e4567-e89b-12d3-a456-426614174000',
        newSecret,
        oldSecret,
        expiresAt
      );

      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('SET secret = NULL'),
        expect.arrayContaining([
          expect.any(String), // secret_ciphertext
          expect.any(String), // secret_iv
          expect.any(String), // secret_tag
          1,
          expect.any(String), // previous_secret_ciphertext
          expect.any(String), // previous_secret_iv
          expect.any(String), // previous_secret_tag
          1,
          expiresAt,
          '987e6543-e89b-12d3-a456-426614174999',
          '123e4567-e89b-12d3-a456-426614174000',
        ])
      );

      // Verify neither plaintext secret appears in SQL params
      const sqlParams = mockQuery.mock.calls[0][1];
      expect(sqlParams).not.toContain(newSecret);
      expect(sqlParams).not.toContain(oldSecret);

      expect(updated.secret).toBe(newSecret);
      expect(updated.previousSecret).toBe(oldSecret);
      expect(updated.previousSecretExpiresAt).toBe(expiresAt);
      expect(updated.secretRotatedAt).toBe(rotatedAt);
    });

    it('clears previous secret columns immediately when grace period is omitted/null', async () => {
      const mockQuery = vi.fn();
      vi.doMock('../../../src/config/database.js', () => ({
        query: mockQuery,
      }));

      const repo = (await import('../../../src/repositories/jdbc/endpointRepository.js')).default;
      const newSecret = 'whsec_immediate_new_secret_112233';
      const encNew = encryptSecret(newSecret);

      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: '987e6543-e89b-12d3-a456-426614174999',
            tenant_id: '123e4567-e89b-12d3-a456-426614174000',
            url: 'https://hooks.example.com/events',
            secret: null,
            secret_ciphertext: encNew.ciphertext,
            secret_iv: encNew.iv,
            secret_tag: encNew.tag,
            secret_version: encNew.version,
            previous_secret_ciphertext: null,
            previous_secret_iv: null,
            previous_secret_tag: null,
            previous_secret_version: null,
            previous_secret_expires_at: null,
            secret_rotated_at: new Date(),
            active: true,
            rate_limit_rps: 10,
            next_seq: 1,
            circuit_state: 'CLOSED',
            consecutive_failures: 0,
            created_at: new Date(),
          },
        ],
      });

      const updated = await repo.rotateSecret(
        '987e6543-e89b-12d3-a456-426614174999',
        '123e4567-e89b-12d3-a456-426614174000',
        newSecret,
        null,
        null
      );

      const sqlParams = mockQuery.mock.calls[0][1];
      expect(sqlParams[4]).toBeNull();
      expect(sqlParams[5]).toBeNull();
      expect(sqlParams[6]).toBeNull();
      expect(sqlParams[7]).toBeNull();
      expect(sqlParams[8]).toBeNull();
      expect(updated.secret).toBe(newSecret);
      expect(updated.previousSecret).toBeNull();
    });
  });

  describe('AttemptExecutor Dual-Signing During Rotation Grace Period', () => {
    beforeEach(() => {
      vi.resetModules();
    });

    it('signs delivery with both primary and active previous secret until grace expiry', async () => {
      const sentHeaders = [];
      vi.doMock('../../../src/repositories/jdbc/eventRepository.js', () => ({
        findById: vi.fn(async () => ({
          id: 'event-1',
          tenantId: 'tenant-1',
          payloadJson: '{"orderId":101}',
        })),
      }));
      vi.doMock('../../../src/services/delivery/httpWebhookSender.js', () => ({
        default: {
          send: vi.fn(async (_url, _body, headers) => {
            sentHeaders.push(headers);
            return { statusCode: 200, latencyMs: 12, error: null };
          }),
        },
      }));

      const attemptExecutor = (await import('../../../src/services/delivery/attemptExecutor.js')).default;
      const newSecret = 'whsec_new_active_secret';
      const prevSecret = 'whsec_prev_active_secret';

      // 1. Active grace period -> dual signature
      await attemptExecutor.execute(
        { id: 'del-1', eventId: 'event-1', attemptCount: 0 },
        {
          id: 'ep-1',
          url: 'https://example.com/hook',
          secret: newSecret,
          previousSecret: prevSecret,
          previousSecretExpiresAt: new Date(Date.now() + 60000).toISOString(),
        }
      );

      const sigDuringGrace = sentHeaders[0]['X-Webhook-Signature'];
      expect(verify(newSecret, '{"orderId":101}', sigDuringGrace).valid).toBe(true);
      expect(verify(prevSecret, '{"orderId":101}', sigDuringGrace).valid).toBe(true);

      // 2. Expired grace period -> primary secret only
      await attemptExecutor.execute(
        { id: 'del-2', eventId: 'event-1', attemptCount: 0 },
        {
          id: 'ep-1',
          url: 'https://example.com/hook',
          secret: newSecret,
          previousSecret: prevSecret,
          previousSecretExpiresAt: new Date(Date.now() - 60000).toISOString(),
        }
      );

      const sigAfterExpiry = sentHeaders[1]['X-Webhook-Signature'];
      expect(verify(newSecret, '{"orderId":101}', sigAfterExpiry).valid).toBe(true);
      expect(verify(prevSecret, '{"orderId":101}', sigAfterExpiry).valid).toBe(false);
    });
  });

  describe('EndpointService & Route POST /endpoints/:id/rotate-secret', () => {
    const tenantId = '123e4567-e89b-12d3-a456-426614174000';
    const endpointId = '987e6543-e89b-12d3-a456-426614174999';

    beforeEach(() => {
      vi.resetModules();
    });

    it('rotates signing secret with grace period, invalidates cache, and excludes secret on GET', async () => {
      const oldSecret = 'whsec_original_secret_12345';
      const mockRepo = {
        findByIdAndTenant: vi.fn(),
        rotateSecret: vi.fn(),
        findAllByTenant: vi.fn(),
        insert: vi.fn(),
        update: vi.fn(),
        deactivate: vi.fn(),
      };
      const mockCacheDel = vi.fn().mockResolvedValue(true);

      vi.doMock('../../../src/repositories/jdbc/endpointRepository.js', () => ({
        default: mockRepo,
      }));
      vi.doMock('../../../src/services/cache/cacheService.js', () => ({
        default: {
          get: vi.fn().mockResolvedValue(null),
          set: vi.fn().mockResolvedValue(true),
          del: mockCacheDel,
        },
      }));
      vi.doMock('../../../src/middleware/auth.js', () => ({
        apiKeyAuth: (req, _res, next) => {
          req.tenantId = tenantId;
          next();
        },
        TENANT_ID_ATTRIBUTE: 'tenantId',
      }));

      let storedEndpoint = {
        id: endpointId,
        tenantId,
        url: 'https://hooks.example.com/events',
        secret: oldSecret,
        previousSecret: null,
        previousSecretExpiresAt: null,
        secretRotatedAt: null,
        active: true,
        rateLimitRps: 10,
        circuitState: 'CLOSED',
        consecutiveFailures: 0,
        createdAt: new Date().toISOString(),
      };

      mockRepo.findByIdAndTenant.mockImplementation(async (id, tid) =>
        id === endpointId && tid === tenantId ? storedEndpoint : null
      );

      mockRepo.rotateSecret.mockImplementation(
        async (_id, _tid, newSec, prevSec, prevExp) => {
          storedEndpoint = {
            ...storedEndpoint,
            secret: newSec,
            previousSecret: prevSec,
            previousSecretExpiresAt: prevExp,
            secretRotatedAt: new Date().toISOString(),
          };
          return storedEndpoint;
        }
      );

      const endpointsRouter = (await import('../../../src/routes/endpoints.js')).default;
      const app = express();
      app.use(express.json());
      app.use('/endpoints', endpointsRouter);

      // 1. Rotate with custom 1-hour grace period
      const rotateRes = await request(app)
        .post(`/endpoints/${endpointId}/rotate-secret`)
        .send({ gracePeriodSeconds: 3600 })
        .expect(200);

      expect(rotateRes.body.id).toBe(endpointId);
      expect(rotateRes.body.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
      expect(rotateRes.body.secret).not.toBe(oldSecret);
      expect(rotateRes.body.gracePeriodSeconds).toBe(3600);
      expect(rotateRes.body.secretRotatedAt).toBeTruthy();
      expect(rotateRes.body.previousSecretExpiresAt).toBeTruthy();
      expect(mockCacheDel).toHaveBeenCalledWith(`tenant:${tenantId}:endpoint:${endpointId}`);
      expect(mockCacheDel).toHaveBeenCalledWith(`tenant:${tenantId}:endpoints:list`);

      // 2. Subsequent GET /endpoints/:id must NEVER expose secret or previousSecret
      const getRes = await request(app)
        .get(`/endpoints/${endpointId}`)
        .expect(200);

      expect(getRes.body.secret).toBeUndefined();
      expect(getRes.body.previousSecret).toBeUndefined();
      expect(getRes.body.secretRotatedAt).toBeTruthy();

      // 3. Immediate rotation (gracePeriodSeconds = 0)
      const immediateRes = await request(app)
        .post(`/endpoints/${endpointId}/rotate-secret`)
        .send({ gracePeriodSeconds: 0 })
        .expect(200);

      expect(immediateRes.body.gracePeriodSeconds).toBe(0);
      expect(immediateRes.body.previousSecretExpiresAt).toBeNull();
      expect(immediateRes.body.secret).not.toBe(rotateRes.body.secret);

      // 4. Reject invalid gracePeriodSeconds and unknown endpoint IDs
      await request(app)
        .post(`/endpoints/${endpointId}/rotate-secret`)
        .send({ gracePeriodSeconds: -10 })
        .expect(400);

      await request(app)
        .post(`/endpoints/${endpointId}/rotate-secret`)
        .send({ gracePeriodSeconds: 9999999 })
        .expect(400);

      await request(app)
        .post(`/endpoints/${crypto.randomUUID()}/rotate-secret`)
        .send({})
        .expect(404);
    });
  });
});
