/**
 * Tests for Ingestion Backpressure & Queue Depth Safeguards.
 * Verifies:
 * 1. Normal ingestion works below thresholds.
 * 2. System-wide saturation returns HTTP 429 with Retry-After.
 * 3. Per-tenant saturation returns HTTP 429 with Retry-After while other tenants proceed.
 * 4. Idempotency is preserved even when system/tenant queue is saturated.
 * 5. Queue recovery allows ingestion again.
 * 6. Concurrent requests cannot bypass configured limits.
 * 7. Fast bounded checks avoid full-table scans.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import backpressureService, {
  isSystemSaturated,
  isTenantSaturated,
  checkIngestCapacity,
  setBackpressureConfig,
  resetBackpressureConfig,
  clearCache,
} from '../../../src/services/resilience/backpressureService.js';
import { ingest } from '../../../src/services/ingest/eventIngestService.js';
import eventRepository from '../../../src/repositories/jdbc/eventRepository.js';
import { query, transaction } from '../../../src/config/database.js';
import { QueueCapacityExceededError } from '../../../src/middleware/errorHandler.js';

vi.mock('../../../src/config/database.js', () => ({
  query: vi.fn(),
  getClient: vi.fn(),
  transaction: vi.fn(async (cb) => {
    const mockClient = { query: vi.fn((...args) => query(...args)) };
    return await cb(mockClient);
  }),
}));

vi.mock('../../../src/repositories/jdbc/eventRepository.js', () => ({
  default: {
    insert: vi.fn(),
    findByTenantAndIdempotencyKey: vi.fn(),
    enqueueBatch: vi.fn(),
  },
}));

describe('Ingestion Backpressure & Queue Safeguards', () => {
  const tenant1 = '11111111-1111-1111-1111-111111111111';
  const tenant2 = '22222222-2222-2222-2222-222222222222';

  beforeEach(() => {
    vi.clearAllMocks();
    resetBackpressureConfig();
    clearCache();
    query.mockResolvedValue({ rows: [] }); // default: empty queue (not saturated)
  });

  afterEach(() => {
    resetBackpressureConfig();
    clearCache();
  });

  it('1. Normal ingestion works below threshold', async () => {
    setBackpressureConfig({ maxPendingSystem: 100, maxPendingTenant: 10 });
    query.mockResolvedValue({ rows: [] }); // Not saturated

    await expect(checkIngestCapacity(tenant1)).resolves.not.toThrow();
  });

  it('2. System-wide saturation throws QueueCapacityExceededError with Retry-After', async () => {
    setBackpressureConfig({ maxPendingSystem: 100, retryAfterSeconds: 45 });
    // Simulate system queue has >= 100 pending deliveries
    query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });

    let thrownError = null;
    try {
      await checkIngestCapacity(tenant1);
    } catch (err) {
      thrownError = err;
    }

    expect(thrownError).toBeInstanceOf(QueueCapacityExceededError);
    expect(thrownError.statusCode).toBe(429);
    expect(thrownError.retryAfterSeconds).toBe(45);
    expect(thrownError.scope).toBe('system');
    expect(thrownError.message).toContain('System delivery queue saturated');
  });

  it('3. Per-tenant saturation throws QueueCapacityExceededError for saturated tenant while allowing other tenants', async () => {
    setBackpressureConfig({ maxPendingSystem: 1000, maxPendingTenant: 20, retryAfterSeconds: 30 });

    query.mockImplementation(async (sql, params) => {
      // System check: not saturated
      if (sql.includes('SELECT 1 FROM deliveries\n    WHERE state IN')) {
        return { rows: [] };
      }
      // Tenant check: tenant 1 is saturated, tenant 2 is not
      if (params && params[0] === tenant1) {
        return { rows: [{ '?column?': 1 }] }; // tenant 1 saturated
      }
      return { rows: [] }; // tenant 2 under threshold
    });

    // Tenant 1 must be rejected
    await expect(checkIngestCapacity(tenant1)).rejects.toThrow(QueueCapacityExceededError);

    clearCache();

    // Tenant 2 must be admitted
    await expect(checkIngestCapacity(tenant2)).resolves.not.toThrow();
  });

  it('4. Uses bounded OFFSET queries instead of expensive COUNT(*) scans', async () => {
    setBackpressureConfig({ maxPendingSystem: 50000, maxPendingTenant: 5000 });

    await isSystemSaturated();
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('OFFSET $1 LIMIT 1'),
      [49999] // 50000 - 1
    );

    await isTenantSaturated(tenant1);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('OFFSET $2 LIMIT 1'),
      [tenant1, 4999] // 5000 - 1
    );
  });

  it('5. Queue recovery allows ingestion again after saturation clears', async () => {
    setBackpressureConfig({ maxPendingSystem: 50, cacheTtlMs: 10 });

    // Step 1: System saturated
    query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });
    await expect(checkIngestCapacity(tenant1)).rejects.toThrow(QueueCapacityExceededError);

    // Wait for cache TTL to expire
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Step 2: Queue drained below threshold
    query.mockResolvedValueOnce({ rows: [] });
    await expect(checkIngestCapacity(tenant1)).resolves.not.toThrow();
  });

  it('6. Idempotent replay of existing event succeeds even when queue is saturated', async () => {
    setBackpressureConfig({ maxPendingSystem: 10 });

    const existingEvent = {
      id: 'event-existing-1',
      tenantId: tenant1,
      idempotencyKey: 'idem-key-1',
      createdAt: new Date().toISOString(),
    };

    // Database simulates queue saturation
    query.mockResolvedValue({ rows: [{ '?column?': 1 }] });

    // Ingest transaction: insert returns null (conflict), findByTenantAndIdempotencyKey returns existing
    eventRepository.insert.mockResolvedValue(null);
    eventRepository.findByTenantAndIdempotencyKey.mockResolvedValue(existingEvent);

    const result = await ingest(tenant1, 'idem-key-1', '{"test":"payload"}');

    expect(result.duplicate).toBe(true);
    expect(result.event.id).toBe('event-existing-1');
    expect(result.deliveriesEnqueued).toBe(0);
    // enqueueBatch was NOT called (no new deliveries enqueued)
    expect(eventRepository.enqueueBatch).not.toHaveBeenCalled();
  });

  it('7. New event is rejected with 429 when queue is saturated, aborting transaction', async () => {
    setBackpressureConfig({ maxPendingSystem: 10, retryAfterSeconds: 30 });

    // New event (insert succeeds)
    const newEvent = {
      id: 'event-new-1',
      tenantId: tenant1,
      idempotencyKey: 'idem-key-new',
      createdAt: new Date().toISOString(),
    };
    eventRepository.insert.mockResolvedValue(newEvent);

    // System queue check returns saturated
    query.mockResolvedValue({ rows: [{ '?column?': 1 }] });

    await expect(ingest(tenant1, 'idem-key-new', '{"test":"payload"}')).rejects.toThrow(
      QueueCapacityExceededError
    );

    // Enqueue batch must NOT be called
    expect(eventRepository.enqueueBatch).not.toHaveBeenCalled();
  });

  it('8. Concurrent requests are evaluated safely against backpressure', async () => {
    setBackpressureConfig({ maxPendingSystem: 5 });
    query.mockResolvedValue({ rows: [{ '?column?': 1 }] }); // saturated

    const requests = Array.from({ length: 10 }, () => checkIngestCapacity(tenant1));
    const results = await Promise.allSettled(requests);

    // All concurrent requests must be rejected
    const allRejected = results.every(
      (r) => r.status === 'rejected' && r.reason instanceof QueueCapacityExceededError
    );
    expect(allRejected).toBe(true);
  });
});
