import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import { csrfProtection } from '../../src/middleware/csrfProtection.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { SESSION_COOKIE_NAME } from '../../src/middleware/sessionAuth.js';
import config from '../../src/config/index.js';
import deliveriesRouter from '../../src/routes/deliveries.js';
import eventsRouter from '../../src/routes/events.js';

vi.mock('../../src/services/delivery/deliveryService.js', () => ({
  default: {
    getDeliveryById: vi.fn(),
    getDeliveryLogs: vi.fn(),
    cancelDelivery: vi.fn(),
    replayDelivery: vi.fn(),
  },
}));

vi.mock('../../src/services/ingestion/ingestionService.js', () => ({
  default: {
    ingestEvent: vi.fn(),
  },
}));

vi.mock('../../src/repositories/jdbc/eventRepository.js', () => ({
  default: {
    findById: vi.fn(),
  },
}));

describe('Phase 6 Group 1: CSRF Protection & Validation Error Standardization', () => {
  describe('csrfProtection middleware', () => {
    let app;

    beforeEach(() => {
      config.nodeEnv = 'development';
      app = express();
      app.use(cookieParser());
      app.use(express.json());
      app.use(express.urlencoded({ extended: false }));
      app.use(csrfProtection);
      app.get('/ping', (_req, res) => res.json({ ok: true }));
      app.post('/mutate', (_req, res) => res.json({ mutated: true }));
      app.use(errorHandler);
    });

    it('blocks cookie-authenticated POST from untrusted Origin with 403', async () => {
      const res = await request(app)
        .post('/mutate')
        .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
        .set('Origin', 'https://evil.example.com')
        .send({ action: 'delete' });

      expect(res.status).toBe(403);
      expect(res.body.error.type).toBe('forbidden');
      expect(res.body.error.message).toMatch(/untrusted request origin/i);
    });

    it('blocks cookie-authenticated POST with Sec-Fetch-Site: cross-site', async () => {
      const res = await request(app)
        .post('/mutate')
        .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
        .set('Sec-Fetch-Site', 'cross-site')
        .set('Origin', 'http://localhost:5173')
        .send({ action: 'delete' });

      expect(res.status).toBe(403);
      expect(res.body.error.message).toMatch(/cross-site request blocked/i);
    });

    it('blocks cookie-authenticated POST with untrusted Referer header', async () => {
      const res = await request(app)
        .post('/mutate')
        .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
        .set('Referer', 'https://attacker.example/phish')
        .send({ action: 'delete' });

      expect(res.status).toBe(403);
      expect(res.body.error.message).toMatch(/untrusted request referer/i);
    });

    it('blocks cookie-authenticated POST using simple form content-type', async () => {
      const res = await request(app)
        .post('/mutate')
        .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
        .set('Origin', 'http://localhost:5173')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send('action=delete');

      expect(res.status).toBe(403);
      expect(res.body.error.message).toMatch(/unsupported content type/i);
    });

    it('allows cookie-authenticated POST from allowed dev origin with application/json', async () => {
      const res = await request(app)
        .post('/mutate')
        .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
        .set('Origin', 'http://localhost:5173')
        .set('Sec-Fetch-Site', 'same-site')
        .send({ ok: true });

      expect(res.status).toBe(200);
      expect(res.body.mutated).toBe(true);
    });

    it('allows cookie-authenticated POST targeting same host', async () => {
      const res = await request(app)
        .post('/mutate')
        .set('Host', 'app.hookforge.test')
        .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
        .set('Origin', 'https://app.hookforge.test')
        .send({ ok: true });

      expect(res.status).toBe(200);
      expect(res.body.mutated).toBe(true);
    });

    it('bypasses CSRF checks for explicit API key and Bearer requests', async () => {
      const resApiKey = await request(app)
        .post('/mutate')
        .set('X-Api-Key', 'hf_test_key')
        .set('Origin', 'https://external-client.example')
        .send({ ok: true });
      expect(resApiKey.status).toBe(200);

      const resBearer = await request(app)
        .post('/mutate')
        .set('Authorization', 'Bearer hf_test_key')
        .set('Origin', 'https://external-client.example')
        .send({ ok: true });
      expect(resBearer.status).toBe(200);
    });

    it('allows safe GET requests with cookies and cross-site headers', async () => {
      const res = await request(app)
        .get('/ping')
        .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
        .set('Sec-Fetch-Site', 'cross-site');

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    });

    it('allows non-cookie mutations (non-browser CLI/test callers)', async () => {
      const res = await request(app)
        .post('/mutate')
        .send({ ok: true });

      expect(res.status).toBe(200);
      expect(res.body.mutated).toBe(true);
    });

    it('allows trusted cross-site JSON mutations only when COOKIE_SAME_SITE=none and Origin is allowed', async () => {
      const originalNodeEnv = config.nodeEnv;
      const originalCookie = { ...config.cookie };
      const originalOrigins = [...config.cors.allowedOrigins];

      config.nodeEnv = 'production';
      config.cookie.sameSite = 'none';
      config.cookie.secure = true;
      config.cors.allowedOrigins = ['https://hookforge-ui.onrender.com'];

      try {
        const allowedRes = await request(app)
          .post('/mutate')
          .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
          .set('Sec-Fetch-Site', 'cross-site')
          .set('Origin', 'https://hookforge-ui.onrender.com')
          .send({ ok: true });

        expect(allowedRes.status).toBe(200);
        expect(allowedRes.body.mutated).toBe(true);

        const untrustedOriginRes = await request(app)
          .post('/mutate')
          .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
          .set('Sec-Fetch-Site', 'cross-site')
          .set('Origin', 'https://attacker.example.com')
          .send({ ok: true });

        expect(untrustedOriginRes.status).toBe(403);

        const missingOriginRes = await request(app)
          .post('/mutate')
          .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
          .set('Sec-Fetch-Site', 'cross-site')
          .send({ ok: true });

        expect(missingOriginRes.status).toBe(403);

        const simpleFormRes = await request(app)
          .post('/mutate')
          .set('Cookie', [`${SESSION_COOKIE_NAME}=sess_abc123`])
          .set('Sec-Fetch-Site', 'cross-site')
          .set('Origin', 'https://hookforge-ui.onrender.com')
          .set('Content-Type', 'application/x-www-form-urlencoded')
          .send('ok=true');

        expect(simpleFormRes.status).toBe(403);
      } finally {
        config.nodeEnv = originalNodeEnv;
        config.cookie.sameSite = originalCookie.sameSite;
        config.cookie.secure = originalCookie.secure;
        config.cors.allowedOrigins = originalOrigins;
      }
    });
  });

  describe('Standardized 400 Validation Error Responses', () => {
    let app;

    beforeEach(() => {
      app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.tenantId = '123e4567-e89b-12d3-a456-426614174000';
        next();
      });
      app.use('/deliveries', deliveriesRouter);
      app.use('/events', eventsRouter);
      app.use(errorHandler);
    });

    it.each([
      ['get', '/deliveries/not-a-uuid'],
      ['get', '/deliveries/not-a-uuid/logs'],
      ['post', '/deliveries/not-a-uuid/cancel'],
      ['post', '/deliveries/not-a-uuid/replay'],
      ['get', '/events/not-a-uuid'],
      ['get', '/events/not-a-uuid/deliveries'],
    ])('returns standardized Validation Error envelope for %s %s', async (method, path) => {
      const res = await request(app)[method](path);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Validation Error');
      expect(typeof res.body.message).toBe('string');
      expect(res.body.message.length).toBeGreaterThan(0);
      expect(Array.isArray(res.body.errors)).toBe(true);
      expect(res.body.errors.length).toBeGreaterThan(0);
    });
  });
});
