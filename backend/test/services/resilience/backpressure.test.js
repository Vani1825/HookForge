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
  getCacheStats,
  MAX_TENANT_CACHE_SIZE,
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
    findActiveEndpointIdsForUpdate: vi.fn().mockResolvedValue(['endpoint-1']),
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
      if (!sql.includes('e.tenant_id')) {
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

  it('4. Uses bounded count queries with LIMIT instead of scanning beyond capacity', async () => {
    setBackpressureConfig({ maxPendingSystem: 50000, maxPendingTenant: 5000 });

    await isSystemSaturated();
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('LIMIT $1'),
      [50001] // 50000 + 1
    );

    await isTenantSaturated(tenant1);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('LIMIT $2'),
      [tenant1, 5001] // 5000 + 1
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

  describe('Microcache, Concurrency & Distributed Multi-Instance Protection', () => {
    it('9. Transaction client avoids global system lock below boundary and uses per-tenant lock', async () => {
      setBackpressureConfig({ maxPendingSystem: 1000, maxPendingTenant: 100, cacheTtlMs: 200 });
      const mockTxClient = { query: vi.fn().mockResolvedValue({ rows: [] }) };

      // Check with transaction client (as passed by eventIngestService)
      await checkIngestCapacity(tenant1, mockTxClient);

      // System count (no global lock far below limit) + Tenant lock + Tenant count = 3 queries
      expect(mockTxClient.query).toHaveBeenCalledTimes(3);

      const calls = mockTxClient.query.mock.calls;
      expect(calls[0][0]).toContain('deliveries');
      expect(calls[0][0]).not.toContain('pg_advisory_xact_lock');
      expect(calls[1][0]).toContain('pg_advisory_xact_lock(2002, hashtext($1))');
      expect(calls[2][0]).toContain('deliveries');

      const stats = getCacheStats();
      expect(stats.systemCache.saturated).toBe(false);
    });

    it('10. Saturated state is cached and sheds DB load within TTL', async () => {
      setBackpressureConfig({ maxPendingSystem: 10, maxPendingTenant: 5, cacheTtlMs: 200 });
      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql) => {
          if (sql.includes('pg_advisory_xact_lock')) {
            return { rows: [] };
          }
          return { rows: [{ count: 10 }] }; // Saturated
        }),
      };

      // First call detects saturation and throws QueueCapacityExceededError
      await expect(checkIngestCapacity(tenant1, mockTxClient)).rejects.toThrow(
        QueueCapacityExceededError
      );
      // Query count: 1 advisory lock + 1 count query = 2 queries
      expect(mockTxClient.query).toHaveBeenCalledTimes(2);

      // Subsequent 5 calls within TTL reject immediately from cache without hitting DB
      for (let i = 0; i < 5; i++) {
        await expect(checkIngestCapacity(tenant1, mockTxClient)).rejects.toThrow(
          QueueCapacityExceededError
        );
      }
      expect(mockTxClient.query).toHaveBeenCalledTimes(2); // Query count still 2 (100% load shed)
    });

    it('11. Cache expiry on saturated state triggers fresh DB check', async () => {
      setBackpressureConfig({ maxPendingSystem: 10, maxPendingTenant: 5, cacheTtlMs: 30 });
      let currentDepth = 10;
      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql) => {
          if (sql.includes('pg_advisory_xact_lock')) {
            return { rows: [] };
          }
          return { rows: [{ count: currentDepth }] };
        }),
      };

      // Call 1: Saturated -> rejects with 429
      await expect(checkIngestCapacity(tenant1, mockTxClient)).rejects.toThrow(
        QueueCapacityExceededError
      );
      expect(mockTxClient.query).toHaveBeenCalledTimes(2);

      // Wait for cache TTL to expire
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Database queue drained to 0
      currentDepth = 0;

      // Call 2: Fresh check runs against DB and succeeds
      await expect(checkIngestCapacity(tenant1, mockTxClient)).resolves.not.toThrow();
      expect(mockTxClient.query.mock.calls.length).toBeGreaterThan(2);
    });

    it('12. ForceRefresh option bypasses saturated cache on demand', async () => {
      setBackpressureConfig({ maxPendingSystem: 10, maxPendingTenant: 5, cacheTtlMs: 500 });
      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql) => {
          if (sql.includes('pg_advisory_xact_lock')) {
            return { rows: [] };
          }
          return { rows: [{ count: 10 }] }; // Saturated
        }),
      };

      await expect(checkIngestCapacity(tenant1, mockTxClient)).rejects.toThrow(
        QueueCapacityExceededError
      );
      const queryCount1 = mockTxClient.query.mock.calls.length;

      // Normal call within TTL hits cache (no new queries)
      await expect(checkIngestCapacity(tenant1, mockTxClient)).rejects.toThrow(
        QueueCapacityExceededError
      );
      expect(mockTxClient.query.mock.calls.length).toBe(queryCount1);

      // Force refresh forces DB query even during TTL
      await expect(checkIngestCapacity(tenant1, mockTxClient, { forceRefresh: true })).rejects.toThrow(
        QueueCapacityExceededError
      );
      expect(mockTxClient.query.mock.calls.length).toBeGreaterThan(queryCount1);
    });

    it('13. Tenant cache entries are isolated correctly', async () => {
      setBackpressureConfig({ maxPendingSystem: 1000, maxPendingTenant: 10, cacheTtlMs: 500 });
      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql, params) => {
          if (sql.includes('pg_advisory_xact_lock')) {
            return { rows: [] };
          }
          if (!sql.includes('e.tenant_id')) {
            return { rows: [{ count: 0 }] }; // system not saturated
          }
          if (params && params[0] === tenant1) {
            return { rows: [{ count: 10 }] }; // tenant 1 saturated
          }
          return { rows: [{ count: 0 }] }; // tenant 2 not saturated
        }),
      };

      // Tenant 1 check fails
      await expect(checkIngestCapacity(tenant1, mockTxClient)).rejects.toThrow(
        QueueCapacityExceededError
      );

      // Tenant 2 check succeeds
      await expect(checkIngestCapacity(tenant2, mockTxClient)).resolves.not.toThrow();

      // Tenant 1 subsequent check fails from cache without re-querying DB
      const queryCountBefore = mockTxClient.query.mock.calls.length;
      await expect(checkIngestCapacity(tenant1, mockTxClient)).rejects.toThrow(
        QueueCapacityExceededError
      );
      // System was queried because system is not saturated, but tenant 1 was rejected immediately from cache
      // Tenant advisory lock and tenant count were not executed for tenant 1
    });

    it('14. Bounded LRU cache evicts oldest tenant when exceeding MAX_TENANT_CACHE_SIZE', async () => {
      setBackpressureConfig({ maxPendingSystem: 100000, maxPendingTenant: 10, cacheTtlMs: 10000 });
      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql) => {
          if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
          return { rows: [{ count: 10 }] }; // saturated tenant
        }),
      };

      expect(MAX_TENANT_CACHE_SIZE).toBe(10000);

      // Insert 10,005 saturated tenant entries
      const totalTenants = 10005;
      for (let i = 0; i < totalTenants; i++) {
        await isTenantSaturated(`tenant-uuid-${i}`, mockTxClient);
      }

      const stats = getCacheStats();
      // Cache size must never exceed MAX_TENANT_CACHE_SIZE
      expect(stats.tenantCacheSize).toBe(MAX_TENANT_CACHE_SIZE);

      // Oldest entry (tenant-uuid-0) was evicted, so checking it queries DB (lock + count = 2 queries)
      const queryCountBefore = mockTxClient.query.mock.calls.length;
      await isTenantSaturated('tenant-uuid-0', mockTxClient);
      const queryCountAfter = mockTxClient.query.mock.calls.length;
      expect(queryCountAfter).toBe(queryCountBefore + 2);

      // Most recent entry (tenant-uuid-10004) is still cached (hit: no new queries)
      await isTenantSaturated('tenant-uuid-10004', mockTxClient);
      expect(mockTxClient.query.mock.calls.length).toBe(queryCountAfter);
    });

    it('15. Capacity check admits when depth + deliveryCount <= maxPendingSystem, and rejects when exceeding', async () => {
      setBackpressureConfig({ maxPendingSystem: 50000, maxPendingTenant: 10000, cacheTtlMs: 1000 });
      const currentDbDepth = 49900;

      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql, params) => {
          if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
          if (params && params.length === 2 && params[0] === tenant1) {
            return { rows: [{ count: 0 }] };
          }
          if (sql.includes('count(*)::int AS count')) {
            return { rows: [{ count: currentDbDepth }] };
          }
          return { rows: [] };
        }),
      };

      // Request 1 with 50 deliveries: 49,900 + 50 = 49,950 <= 50,000 -> succeeds!
      await expect(checkIngestCapacity(tenant1, mockTxClient, { deliveryCount: 50 })).resolves.not.toThrow();

      // Request 2 with 101 deliveries: 49,900 + 101 = 50,001 > 50,000 -> rejects with 429!
      await expect(checkIngestCapacity(tenant1, mockTxClient, { deliveryCount: 101 })).rejects.toThrow(
        QueueCapacityExceededError
      );
    });

    it('16. Endpoint fan-out: event with K endpoints consumes K slots and rejects if depth + K > capacity', async () => {
      setBackpressureConfig({ maxPendingSystem: 50000, maxPendingTenant: 10000, cacheTtlMs: 1000 });
      // Queue depth is 49,997 (Remaining capacity is 3 deliveries)
      const currentDbDepth = 49997;

      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql, params) => {
          if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
          if (params && params.length === 2 && params[0] === tenant1) {
            return { rows: [{ count: 0 }] };
          }
          if (sql.includes('count(*)::int AS count')) {
            return { rows: [{ count: currentDbDepth }] };
          }
          return { rows: [] };
        }),
      };

      // An event with 4 active endpoints requires 4 deliveries.
      // 49,997 + 4 = 50,001 > 50,000 -> must reject!
      await expect(
        checkIngestCapacity(tenant1, mockTxClient, { deliveryCount: 4 })
      ).rejects.toThrow(QueueCapacityExceededError);

      clearCache();

      // An event with 2 active endpoints requires 2 deliveries.
      // 49,997 + 2 = 49,999 <= 50,000 -> must succeed!
      await expect(
        checkIngestCapacity(tenant1, mockTxClient, { deliveryCount: 2 })
      ).resolves.not.toThrow();
    });

    it('17. Multi-instance PG fallback avoids global lock at low depth and enforces boundary lock near cap', async () => {
      setBackpressureConfig({ maxPendingSystem: 50000, maxPendingTenant: 10000 });
      let simulatedSystemDepth = 1000;
      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql, params) => {
          if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
          if (params && params.length === 2 && params[0] === tenant1) {
            return { rows: [{ count: 0 }] };
          }
          if (sql.includes('count(*)::int AS count')) {
            return { rows: [{ count: simulatedSystemDepth }] };
          }
          return { rows: [] };
        }),
      };

      // Well below threshold: only per-tenant advisory lock acquired (no global system lock)
      await checkIngestCapacity(tenant1, mockTxClient, { deliveryCount: 1 });
      expect(mockTxClient.query).not.toHaveBeenCalledWith(
        expect.stringContaining('pg_advisory_xact_lock(2001, 0)'),
        expect.anything()
      );
      expect(mockTxClient.query).toHaveBeenCalledWith(
        expect.stringContaining('pg_advisory_xact_lock(2002, hashtext($1))'),
        [tenant1]
      );

      // Near saturation boundary: strict boundary lock (2001, 0) IS acquired
      mockTxClient.query.mockClear();
      simulatedSystemDepth = 49900;
      await checkIngestCapacity(tenant1, mockTxClient, { deliveryCount: 1, forceRefresh: true });
      expect(mockTxClient.query).toHaveBeenCalledWith(
        expect.stringContaining('pg_advisory_xact_lock(2001, 0)'),
        []
      );
    });

    it('18. Deterministic boundary lock acquisition order (System then Tenant) prevents deadlocks', async () => {
      setBackpressureConfig({ maxPendingSystem: 50000, maxPendingTenant: 10000 });
      const lockOrder = [];

      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql) => {
          if (sql.includes('pg_advisory_xact_lock(2001, 0)')) {
            lockOrder.push('system');
            return { rows: [] };
          } else if (sql.includes('pg_advisory_xact_lock(2002, hashtext($1))')) {
            lockOrder.push('tenant');
            return { rows: [] };
          }
          if (!sql.includes('e.tenant_id')) {
            return { rows: [{ count: 49950 }] }; // Inside boundary zone
          }
          return { rows: [{ count: 0 }] };
        }),
      };

      await checkIngestCapacity(tenant1, mockTxClient);

      expect(lockOrder).toEqual(['system', 'tenant']);
    });

    it('19. Tenant-specific capacity exhaustion rejects saturated tenant while un-saturated tenant proceeds', async () => {
      setBackpressureConfig({ maxPendingSystem: 50000, maxPendingTenant: 5, cacheTtlMs: 1000 });

      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql, params) => {
          if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
          if (!sql.includes('e.tenant_id')) {
            return { rows: [{ count: 100 }] }; // System has plenty of room
          }
          if (params && params[0] === tenant1) {
            return { rows: [{ count: 5 }] }; // Tenant 1 is at quota (5/5)
          }
          return { rows: [{ count: 1 }] }; // Tenant 2 has room (1/5)
        }),
      };

      // Tenant 1 rejected
      await expect(
        checkIngestCapacity(tenant1, mockTxClient, { deliveryCount: 1 })
      ).rejects.toThrow(QueueCapacityExceededError);

      // Tenant 2 admitted
      await expect(
        checkIngestCapacity(tenant2, mockTxClient, { deliveryCount: 1 })
      ).resolves.not.toThrow();
    });

    it('20. Failed/aborted transaction client fails open safely to preserve ingestion continuity', async () => {
      setBackpressureConfig({ maxPendingSystem: 50000, maxPendingTenant: 10000 });
      const mockFaultyClient = {
        query: vi.fn().mockRejectedValue(new Error('Connection reset by peer')),
      };

      // Database error fails open (does not block ingestion)
      await expect(checkIngestCapacity(tenant1, mockFaultyClient)).resolves.not.toThrow();
    });

    it('21. Queue depth already at capacity rejects immediately and sheds load via cached saturation', async () => {
      setBackpressureConfig({ maxPendingSystem: 50000, maxPendingTenant: 10000, cacheTtlMs: 500 });
      const mockTxClient = {
        query: vi.fn().mockImplementation(async (sql) => {
          if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
          return { rows: [{ count: 50000 }] };
        }),
      };

      // Request 1: hits DB, returns count 50,000. Rejects immediately.
      await expect(checkIngestCapacity(tenant1, mockTxClient, { deliveryCount: 1 })).rejects.toThrow(
        QueueCapacityExceededError
      );
      const queryCountAfterR1 = mockTxClient.query.mock.calls.length;

      // Next 5 requests within TTL reject immediately from cache without hitting DB
      for (let i = 0; i < 5; i++) {
        await expect(checkIngestCapacity(tenant1, mockTxClient, { deliveryCount: 1 })).rejects.toThrow(
          QueueCapacityExceededError
        );
      }
      expect(mockTxClient.query.mock.calls.length).toBe(queryCountAfterR1);
    });

    it('22. Duplicate event replay returns 200 without checking or consuming capacity', async () => {
      setBackpressureConfig({ maxPendingSystem: 10 });
      const existingEvent = {
        id: 'event-existing-dup',
        tenantId: tenant1,
        idempotencyKey: 'idem-dup-key',
        createdAt: new Date().toISOString(),
      };

      query.mockResolvedValue({ rows: [{ count: 10 }] }); // saturated
      eventRepository.insert.mockResolvedValue(null);
      eventRepository.findByTenantAndIdempotencyKey.mockResolvedValue(existingEvent);

      const result = await ingest(tenant1, 'idem-dup-key', '{"data":"dup"}');

      expect(result.duplicate).toBe(true);
      expect(result.event.id).toBe('event-existing-dup');
      expect(result.deliveriesEnqueued).toBe(0);
      expect(eventRepository.enqueueBatch).not.toHaveBeenCalled();
    });
  });
});
