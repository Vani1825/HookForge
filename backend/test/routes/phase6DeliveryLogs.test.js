import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import deliveriesRouter from '../../src/routes/deliveries.js';
import deliveryService from '../../src/services/delivery/deliveryService.js';
import deliveryRepository from '../../src/repositories/jdbc/deliveryRepository.js';
import eventRepository from '../../src/repositories/jdbc/eventRepository.js';
import endpointRepository from '../../src/repositories/jdbc/endpointRepository.js';

vi.mock('../../src/repositories/jdbc/deliveryRepository.js', () => ({
  default: {
    findByIdAndTenant: vi.fn(),
    findAttemptsByDeliveryId: vi.fn(),
  },
}));

vi.mock('../../src/repositories/jdbc/eventRepository.js', () => ({
  default: {
    findById: vi.fn(),
  },
}));

vi.mock('../../src/repositories/jdbc/endpointRepository.js', () => ({
  default: {
    findByIdAndTenant: vi.fn(),
  },
}));

describe('Phase 6 Stage 1: Delivery Logs Contract (GET /deliveries/:id/logs)', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const deliveryId = '22222222-2222-4222-8222-222222222222';
  const eventId = '33333333-3333-4333-8333-333333333333';
  const endpointId = '44444444-4444-4444-8444-444444444444';

  let app;

  beforeEach(() => {
    vi.resetAllMocks();
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.tenantId = tenantId;
      next();
    });
    app.use('/deliveries', deliveriesRouter);
  });

  it('returns structured logs and attemptCount = 0 for a pending delivery with zero attempts', async () => {
    deliveryRepository.findByIdAndTenant.mockResolvedValue({
      id: deliveryId,
      eventId,
      endpointId,
      seq: 1,
      state: 'PENDING',
      attemptCount: 0,
      nextAttemptAt: '2026-12-02T09:00:00.000Z',
      createdAt: '2026-12-02T09:00:00.000Z',
      updatedAt: '2026-12-02T09:00:00.000Z',
    });
    deliveryRepository.findAttemptsByDeliveryId.mockResolvedValue([]);
    eventRepository.findById.mockResolvedValue({
      id: eventId,
      idempotencyKey: 'ik-zero',
      createdAt: '2026-12-02T08:59:59.000Z',
      payloadJson: JSON.stringify({ event_type: 'order.created', amount: 42 }),
    });
    endpointRepository.findByIdAndTenant.mockResolvedValue({
      id: endpointId,
      url: 'https://hooks.example.com/orders',
      active: true,
      rateLimitRps: 10,
      circuitState: 'CLOSED',
    });

    const res = await request(app).get(`/deliveries/${deliveryId}/logs`);
    expect(res.status).toBe(200);
    expect(res.body.deliveryId).toBe(deliveryId);
    expect(res.body.state).toBe('PENDING');
    expect(res.body.attemptCount).toBe(0);
    expect(res.body.attempts).toEqual([]);
    expect(res.body.logs).toHaveLength(1);
    expect(res.body.logs[0].event).toBe('DELIVERY_CREATED');
    expect(res.body.logs[0].level).toBe('INFO');
    expect(res.body.lifecycle).toBeDefined();
    expect(res.body.diagnostics).toBeDefined();
  });

  it('returns structured logs for a single successful attempt while preserving backward-compatible fields', async () => {
    deliveryRepository.findByIdAndTenant.mockResolvedValue({
      id: deliveryId,
      eventId,
      endpointId,
      seq: 2,
      state: 'SUCCEEDED',
      attemptCount: 1,
      createdAt: '2026-12-02T09:00:00.000Z',
      updatedAt: '2026-12-02T09:00:01.000Z',
    });
    deliveryRepository.findAttemptsByDeliveryId.mockResolvedValue([
      {
        id: 'att-1',
        deliveryId,
        attemptNo: 1,
        startedAt: '2026-12-02T09:00:00.500Z',
        statusCode: 200,
        latencyMs: 112,
        error: null,
        responseBody: '{"received":true}',
        responseHeaders: { 'content-type': 'application/json' },
        requestHeaders: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': 't=123,v1=real-secret-hmac',
        },
      },
    ]);
    eventRepository.findById.mockResolvedValue({
      id: eventId,
      idempotencyKey: 'ik-one',
      createdAt: '2026-12-02T08:59:59.000Z',
      payloadJson: JSON.stringify({ eventType: 'invoice.paid', secret: 'top-secret' }),
    });
    endpointRepository.findByIdAndTenant.mockResolvedValue({
      id: endpointId,
      url: 'https://hooks.example.com/webhooks',
      active: true,
    });

    const res = await request(app).get(`/deliveries/${deliveryId}/logs`);
    expect(res.status).toBe(200);
    expect(res.body.attemptCount).toBe(1);
    expect(res.body.attempts).toHaveLength(1);
    expect(res.body.attempts[0].requestHeaders['X-Webhook-Signature']).toBe('[REDACTED]');
    expect(res.body.event.payload.secret).toBe('[REDACTED]');
    expect(res.body.logs.map((l) => l.event)).toEqual([
      'DELIVERY_CREATED',
      'DISPATCH_ATTEMPT_SUCCEEDED',
      'DELIVERY_SUCCEEDED',
    ]);
    expect(res.body.logs[1].attemptNumber).toBe(1);
    expect(res.body.logs[1].statusCode).toBe(200);
    expect(res.body.logs[1].latencyMs).toBe(112);
  });

  it('orders multiple attempts chronologically and emits RETRY_SCHEDULED for RETRYING state', async () => {
    const detailed = await deliveryService.getDeliveryLogs(deliveryId, tenantId);
    expect(detailed).toBeNull();

    deliveryRepository.findByIdAndTenant.mockResolvedValue({
      id: deliveryId,
      eventId,
      endpointId,
      seq: 3,
      state: 'RETRYING',
      attemptCount: 2,
      nextAttemptAt: '2026-12-02T09:05:00.000Z',
      lastError: 'HTTP 503 Service Unavailable',
      lastStatusCode: 503,
      createdAt: '2026-12-02T09:00:00.000Z',
      updatedAt: '2026-12-02T09:01:00.000Z',
    });
    deliveryRepository.findAttemptsByDeliveryId.mockResolvedValue([
      {
        id: 'att-2',
        deliveryId,
        attemptNo: 2,
        startedAt: '2026-12-02T09:01:00.000Z',
        statusCode: 503,
        latencyMs: 250,
        error: 'Service Unavailable',
      },
      {
        id: 'att-1',
        deliveryId,
        attemptNo: 1,
        startedAt: '2026-12-02T09:00:05.000Z',
        statusCode: 502,
        latencyMs: 180,
        error: 'Bad Gateway',
      },
    ]);
    eventRepository.findById.mockResolvedValue(null);
    endpointRepository.findByIdAndTenant.mockResolvedValue({
      id: endpointId,
      url: 'https://hooks.example.com/retry',
      active: true,
    });

    const res = await request(app).get(`/deliveries/${deliveryId}/logs`);
    expect(res.status).toBe(200);
    expect(res.body.attemptCount).toBe(2);
    expect(res.body.logs.map((l) => l.event)).toEqual([
      'DELIVERY_CREATED',
      'DISPATCH_ATTEMPT_FAILED',
      'DISPATCH_ATTEMPT_FAILED',
      'RETRY_SCHEDULED',
    ]);
    expect(res.body.logs[1].attemptNumber).toBe(1);
    expect(res.body.logs[2].attemptNumber).toBe(2);
    expect(res.body.logs[3].level).toBe('WARN');
    expect(res.body.logs[3].message).toContain('2026-12-02T09:05:00.000Z');
  });

  it('sanitizes secrets in URL query parameters and error messages on DEAD deliveries', async () => {
    deliveryRepository.findByIdAndTenant.mockResolvedValue({
      id: deliveryId,
      eventId,
      endpointId,
      seq: 4,
      state: 'DEAD',
      attemptCount: 3,
      lastError: 'Connect failed for postgresql://admin:supersecret@db.internal/hookforge?token=abc',
      lastStatusCode: null,
      createdAt: '2026-12-02T09:00:00.000Z',
      updatedAt: '2026-12-02T09:10:00.000Z',
    });
    deliveryRepository.findAttemptsByDeliveryId.mockResolvedValue([
      {
        id: 'att-3',
        deliveryId,
        attemptNo: 3,
        startedAt: '2026-12-02T09:09:59.000Z',
        statusCode: null,
        latencyMs: 3000,
        error: 'ECONNREFUSED Bearer my-secret-jwt-token',
      },
    ]);
    eventRepository.findById.mockResolvedValue(null);
    endpointRepository.findByIdAndTenant.mockResolvedValue({
      id: endpointId,
      url: 'https://hooks.example.com/ingest?api_key=live_secret_123&mode=strict',
      active: true,
    });

    const res = await request(app).get(`/deliveries/${deliveryId}/logs`);
    expect(res.status).toBe(200);
    expect(res.body.attemptCount).toBe(3);
    expect(res.body.diagnostics.category).toBeDefined();
    const serializedLogs = JSON.stringify(res.body.logs);
    expect(serializedLogs).not.toContain('live_secret_123');
    expect(serializedLogs).not.toContain('supersecret');
    expect(serializedLogs).not.toContain('my-secret-jwt-token');
    expect(res.body.logs[res.body.logs.length - 1].event).toBe('DELIVERY_DEAD');
    expect(res.body.logs[res.body.logs.length - 1].level).toBe('ERROR');
  });
});
