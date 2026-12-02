import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { query } from '../../src/config/database.js';
import deliveriesRouter from '../../src/routes/deliveries.js';
import eventsRouter from '../../src/routes/events.js';
import endpointsRouter from '../../src/routes/endpoints.js';
import deliveryRepository from '../../src/repositories/jdbc/deliveryRepository.js';
import eventRepository from '../../src/repositories/jdbc/eventRepository.js';
import endpointRepository from '../../src/repositories/jdbc/endpointRepository.js';
import metricsRepository from '../../src/repositories/jdbc/metricsRepository.js';
import { createEndpoint } from '../../src/domain/models/endpoint.js';

vi.mock('../../src/config/database.js', () => ({
  query: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('../../src/middleware/auth.js', () => ({
  apiKeyAuth: (req, _res, next) => {
    req.tenantId = '11111111-1111-4111-8111-111111111111';
    next();
  },
  TENANT_ID_ATTRIBUTE: 'tenantId',
}));

vi.mock('../../src/services/cache/cacheService.js', () => ({
  default: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(true),
    del: vi.fn().mockResolvedValue(true),
  },
}));

vi.mock('../../src/services/security/auditService.js', () => ({
  recordAuditEvent: vi.fn().mockResolvedValue(true),
  AUDIT_ACTIONS: {
    ENDPOINT_CREATED: 'ENDPOINT_CREATED',
    ENDPOINT_UPDATED: 'ENDPOINT_UPDATED',
    ENDPOINT_DELETED: 'ENDPOINT_DELETED',
    ENDPOINT_SECRET_ROTATED: 'ENDPOINT_SECRET_ROTATED',
    DELIVERY_REPLAY_TRIGGERED: 'DELIVERY_REPLAY_TRIGGERED',
  },
}));

vi.mock('../../src/utils/ssrf.js', () => ({
  validateUrl: vi.fn().mockResolvedValue(true),
  sanitizeUrlForLogging: vi.fn((u) => u),
  assertUrlNotPrivateOrReserved: vi.fn().mockResolvedValue(true),
  isPrivateOrReservedIp: vi.fn().mockReturnValue(false),
}));

vi.mock('../../src/repositories/jdbc/deliveryRepository.js', () => ({
  default: {
    findWithFilters: vi.fn(),
    findScheduledWithFilters: vi.fn(),
    findByIdAndTenant: vi.fn(),
    findAttemptsByDeliveryId: vi.fn(),
  },
}));

vi.mock('../../src/repositories/jdbc/eventRepository.js', () => ({
  default: {
    findWithFilters: vi.fn(),
    findById: vi.fn(),
  },
}));

vi.mock('../../src/repositories/jdbc/endpointRepository.js', () => ({
  default: {
    insert: vi.fn(),
    findAllByTenant: vi.fn(),
    findByIdAndTenant: vi.fn(),
    update: vi.fn(),
    rotateSecret: vi.fn(),
    deleteByIdAndTenant: vi.fn(),
  },
}));

describe('Phase 6 Stage 8: Backend Contract Alignment Suite', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const endpointId = '22222222-2222-4222-8222-222222222222';
  const eventId = '33333333-3333-4333-8333-333333333333';

  let app;

  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.tenantId = tenantId;
      next();
    });
    app.use('/deliveries', deliveriesRouter);
    app.use('/events', eventsRouter);
    app.use('/endpoints', endpointsRouter);
  });

  it('paginates 25+ dead-letter deliveries across pages without silent truncation', async () => {
    const allDead = Array.from({ length: 25 }, (_, i) => ({
      id: `dead-${String(i + 1).padStart(2, '0')}`,
      eventId,
      endpointId,
      endpointUrl: 'https://hooks.example.com/dlq',
      seq: i + 1,
      state: 'DEAD',
      attemptCount: 5,
      nextAttemptAt: null,
      lastError: 'HTTP 500 Internal Server Error',
      lastStatusCode: 500,
      createdAt: '2026-12-02T09:00:00.000Z',
      updatedAt: '2026-12-02T09:05:00.000Z',
    }));

    deliveryRepository.findWithFilters.mockImplementation(async (_t, _filters, pag) => {
      const page = pag.page || 1;
      const size = pag.pageSize || 20;
      const start = (page - 1) * size;
      return {
        deliveries: allDead.slice(start, start + size),
        totalRecords: allDead.length,
      };
    });

    const page1 = await request(app).get('/deliveries?state=DEAD&page=1&pageSize=20');
    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(20);
    expect(page1.body.pagination.totalRecords).toBe(25);
    expect(page1.body.pagination.totalPages).toBe(2);
    expect(page1.body.pagination.hasNext).toBe(true);

    const page2 = await request(app).get('/deliveries?state=DEAD&page=2&pageSize=20');
    expect(page2.status).toBe(200);
    expect(page2.body.data).toHaveLength(5);
    expect(page2.body.data[4].id).toBe('dead-25');
    expect(page2.body.data[4].nextAttemptAt).toBeNull();
    expect(page2.body.pagination.hasNext).toBe(false);
    expect(page2.body.pagination.hasPrev).toBe(true);
  });

  it('forwards endpointId, search, from, and to filters cleanly on GET /deliveries/scheduled', async () => {
    deliveryRepository.findWithFilters.mockResolvedValue({
      deliveries: [],
      totalRecords: 0,
    });

    const res = await request(app).get('/deliveries/scheduled').query({
      endpointId,
      search: 'invoice',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-31T23:59:59.999Z',
      page: 1,
      pageSize: 25,
    });

    expect(res.status).toBe(200);
    expect(deliveryRepository.findWithFilters).toHaveBeenCalledWith(
      tenantId,
      {
        endpoint_id: endpointId,
        event_id: null,
        created_after: '2026-12-01T00:00:00.000Z',
        created_before: '2026-12-31T23:59:59.999Z',
        q: 'invoice',
        state: 'SCHEDULED',
      },
      { page: 1, pageSize: 25 }
    );
  });

  it('extracts eventType and event_type across GET /events and GET /events/:id without fabricating missing types', async () => {
    const evtWithSnake = {
      id: eventId,
      tenantId,
      idempotencyKey: 'ik-1',
      payloadJson: JSON.stringify({ event_type: 'order.paid', total: 100 }),
      createdAt: '2026-12-02T10:00:00.000Z',
    };
    const evtWithType = {
      id: '44444444-4444-4444-8444-444444444444',
      tenantId,
      idempotencyKey: 'ik-2',
      payloadJson: JSON.stringify({ type: 'customer.updated' }),
      createdAt: '2026-12-02T10:01:00.000Z',
    };
    const evtMissingType = {
      id: '55555555-5555-4555-8555-555555555555',
      tenantId,
      idempotencyKey: 'ik-3',
      payloadJson: JSON.stringify({ orderId: 99 }),
      createdAt: '2026-12-02T10:02:00.000Z',
    };

    eventRepository.findWithFilters.mockResolvedValue({
      events: [evtWithSnake, evtWithType, evtMissingType],
      totalRecords: 3,
    });

    const listRes = await request(app).get('/events?q=ik-');
    expect(listRes.status).toBe(200);
    expect(listRes.body.data[0].event_type).toBe('order.paid');
    expect(listRes.body.data[0].eventType).toBe('order.paid');
    expect(listRes.body.data[1].event_type).toBe('customer.updated');
    expect(listRes.body.data[2].event_type).toBeNull();
    expect(listRes.body.data[2].eventType).toBeNull();

    eventRepository.findById.mockResolvedValue(evtWithSnake);
    const singleRes = await request(app).get(`/events/${eventId}`);
    expect(singleRes.status).toBe(200);
    expect(singleRes.body.eventType).toBe('order.paid');
    expect(singleRes.body.event_type).toBe('order.paid');
  });

  it('aligns endpoint create/get/update/rotate-secret contracts and never exposes secrets after create or rotate', async () => {
    const createdModel = createEndpoint({
      id: endpointId,
      tenantId,
      url: 'https://webhooks.example.com/events',
      secret: 'whsec_initial_only_once',
      active: true,
      rateLimitRps: 25,
      nextSeq: 1,
      circuitState: 'CLOSED',
      consecutiveFailures: 0,
      createdAt: '2026-12-02T10:00:00.000Z',
    });

    endpointRepository.insert.mockResolvedValue(createdModel);
    const createRes = await request(app)
      .post('/endpoints')
      .send({ url: 'https://webhooks.example.com/events', rateLimitRps: 25 });

    expect(createRes.status).toBe(201);
    expect(createRes.body.secret).toBe('whsec_initial_only_once');
    expect(createRes.body.nextSeq).toBe(1);
    expect(createRes.body.secretRotatedAt).toBeNull();
    expect(createRes.body.previousSecretExpiresAt).toBeNull();
    expect(createRes.body.tenantId).toBeUndefined();
    expect(createRes.body.description).toBeUndefined();

    endpointRepository.findByIdAndTenant.mockResolvedValue(createdModel);
    const getRes = await request(app).get(`/endpoints/${endpointId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.secret).toBeUndefined();
    expect(getRes.body.previousSecret).toBeUndefined();

    const rotatedAt = '2026-12-02T11:00:00.000Z';
    const expiresAt = '2026-12-03T11:00:00.000Z';
    endpointRepository.rotateSecret.mockResolvedValue({
      ...createdModel,
      secretRotatedAt: rotatedAt,
      previousSecretExpiresAt: expiresAt,
    });

    const rotateRes = await request(app)
      .post(`/endpoints/${endpointId}/rotate-secret`)
      .send({ gracePeriodSeconds: 86400 });

    expect(rotateRes.status).toBe(200);
    expect(rotateRes.body.secret).toMatch(/^whsec_/);
    expect(rotateRes.body.secretRotatedAt).toBe(rotatedAt);
    expect(rotateRes.body.previousSecretExpiresAt).toBe(expiresAt);

    endpointRepository.findAllByTenant.mockResolvedValue([
      {
        ...createdModel,
        secretRotatedAt: rotatedAt,
        previousSecretExpiresAt: expiresAt,
      },
    ]);
    const listRes = await request(app).get('/endpoints');
    expect(listRes.status).toBe(200);
    expect(listRes.body[0].secret).toBeUndefined();
    expect(listRes.body[0].secretRotatedAt).toBe(rotatedAt);
    expect(listRes.body[0].previousSecretExpiresAt).toBe(expiresAt);
  });

  it('returns canonical status distribution buckets from metricsRepository.getStatusDistribution', async () => {
    query.mockResolvedValue({
      rows: [
        { state: 'SUCCEEDED', count: 14 },
        { state: 'RETRYING', count: 2 },
        { state: 'DEAD', count: 3 },
        { state: 'PENDING', count: 1 },
      ],
    });

    const distribution = await metricsRepository.getStatusDistribution(tenantId);
    expect(distribution).toEqual([
      { name: 'Succeeded', value: 14, color: '#10b981' },
      { name: 'Retrying', value: 2, color: '#f59e0b' },
      { name: 'Dead Letter', value: 3, color: '#ef4444' },
      { name: 'In Flight', value: 0, color: '#6366f1' },
      { name: 'Pending', value: 1, color: '#3b82f6' },
    ]);
  });
});
