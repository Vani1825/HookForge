/**
 * Tests for Tanvi's Phase 3 Work: Worker Health Monitoring & Queue Metrics.
 * Verifies dispatcher health telemetry, heartbeat staleness, job outcome counters,
 * tenant-isolated queue metrics, empty queue handling, and /health integration.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  start,
  stop,
  getWorkerHealth,
  getWorkerStatus,
  recordJobSuccess,
  recordJobFailure,
  resetWorkerStats,
  resetWorkerPool,
  STALE_WORKER_THRESHOLD_MS,
} from '../../../src/services/delivery/dispatcher.js';
import metricsRepository from '../../../src/repositories/jdbc/metricsRepository.js';
import metricsService from '../../../src/services/metrics/metricsService.js';
import { query } from '../../../src/config/database.js';

vi.mock('../../../src/config/database.js', () => ({
  query: vi.fn(),
  default: {
    query: vi.fn(),
  },
}));

vi.mock('../../../src/repositories/jdbc/deliveryRepository.js', () => ({
  default: {
    claim: vi.fn(),
    claimBatch: vi.fn().mockResolvedValue([]),
    releaseLease: vi.fn(),
    promoteDueScheduled: vi.fn().mockResolvedValue(0),
  },
}));

vi.mock('../../../src/repositories/jdbc/endpointRepository.js', () => ({
  findDueEndpoints: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../../src/services/resilience/leaseReaper.js', () => ({
  recoverExpiredLeases: vi.fn().mockResolvedValue(0),
}));

describe('Tanvi Phase 3: Worker Health Monitoring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWorkerPool();
    resetWorkerStats();
  });

  afterEach(async () => {
    await stop({ timeoutMs: 0 });
    resetWorkerPool();
    resetWorkerStats();
  });

  describe('Dispatcher Health & Telemetry State', () => {
    it('reports stopped status when dispatcher is not running', () => {
      const health = getWorkerHealth();

      expect(health.isRunning).toBe(false);
      expect(health.status).toBe('stopped');
      expect(health.isStale).toBe(false);
      expect(health.uptimeSeconds).toBe(0);
      expect(health.activeWorkers).toBe(0);
      expect(health.currentlyProcessing).toBe(0);
      expect(health.availableSlots).toBe(health.concurrencyLimit);
      expect(health.totalProcessed).toBe(0);
      expect(health.successfulJobs).toBe(0);
      expect(health.failedJobs).toBe(0);
    });

    it('reports healthy status, uptime, and lastHeartbeat when started', async () => {
      start();

      const health = getWorkerHealth();
      expect(health.isRunning).toBe(true);
      expect(health.status).toBe('healthy');
      expect(health.isStale).toBe(false);
      expect(health.activeWorkers).toBe(health.concurrencyLimit);
      expect(health.lastHeartbeat).toBeDefined();
      expect(typeof health.uptimeSeconds).toBe('number');
      expect(health.startedAt).toBeDefined();

      await stop({ timeoutMs: 0 });
    });

    it('accurately tracks successful and failed processing operations', () => {
      expect(getWorkerHealth().totalProcessed).toBe(0);

      recordJobSuccess();
      recordJobSuccess();
      recordJobFailure();

      const health = getWorkerHealth();
      expect(health.successfulJobs).toBe(2);
      expect(health.failedJobs).toBe(1);
      expect(health.totalProcessed).toBe(3);

      resetWorkerStats();
      expect(getWorkerHealth().totalProcessed).toBe(0);
    });

    it('detects stale workers when last heartbeat exceeds threshold', async () => {
      start();

      const status = getWorkerStatus();

      // Verify that calculating health with an aged heartbeat flags isStale and unhealthy
      const originalNow = Date.now;
      try {
        Date.now = () => new Date(status.lastHeartbeat).getTime() + STALE_WORKER_THRESHOLD_MS + 2000;
        const staleHealth = getWorkerHealth();
        expect(staleHealth.isStale).toBe(true);
        expect(staleHealth.status).toBe('unhealthy');
        expect(staleHealth.heartbeatAgeMs).toBeGreaterThan(STALE_WORKER_THRESHOLD_MS);
      } finally {
        Date.now = originalNow;
      }

      await stop({ timeoutMs: 0 });
    });

    it('preserves backward-compatible getWorkerStatus output format', () => {
      const status = getWorkerStatus();

      expect(status).toHaveProperty('isRunning');
      expect(status).toHaveProperty('lastHeartbeat');
      expect(status).toHaveProperty('activeWorkers');
      expect(status).toHaveProperty('currentlyProcessing');
      expect(status).toHaveProperty('availableSlots');
      expect(status).toHaveProperty('concurrencyLimit');
      expect(status).toHaveProperty('status');
    });
  });

  describe('MetricsService Worker Health Integration', () => {
    it('retrieves live worker health from dispatcher via service layer', () => {
      const health = metricsService.getWorkerHealth();

      expect(health).toHaveProperty('status');
      expect(health).toHaveProperty('isRunning');
      expect(health).toHaveProperty('concurrencyLimit');
      expect(health).toHaveProperty('currentlyProcessing');
    });
  });
});

describe('Tanvi Phase 3: Queue Metrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const tenantId = '018f23a1-9a72-7c89-a21b-4395018e69d1';

  describe('metricsRepository.getQueueMetrics', () => {
    it('queries and calculates queue metrics with strict tenant isolation', async () => {
      const mockMainRow = {
        total_deliveries: 45,
        pending_count: 15,
        in_flight_count: 5,
        scheduled_count: 4,
        retrying_count: 3,
        dead_letter_count: 2,
        succeeded_count: 20,
        oldest_pending_age_seconds: 75,
        average_waiting_time_ms: 180,
      };

      const mockRateRow = {
        recent_attempts: 150, // 150 attempts in 5 min (300s) = 0.5/s
      };

      query
        .mockResolvedValueOnce({ rows: [mockMainRow] }) // main query
        .mockResolvedValueOnce({ rows: [mockRateRow] }); // rate query

      const result = await metricsRepository.getQueueMetrics(tenantId);

      expect(query).toHaveBeenCalledTimes(2);

      // Verify tenant filter applied to both queries
      expect(query.mock.calls[0][1]).toContain(tenantId);
      expect(query.mock.calls[1][1]).toContain(tenantId);

      expect(result.totalQueued).toBe(45);
      expect(result.totalDeliveries).toBe(45);
      expect(result.pendingCount).toBe(15);
      expect(result.inFlightCount).toBe(5);
      expect(result.scheduledCount).toBe(4);
      expect(result.retryingCount).toBe(3);
      expect(result.deadLetterCount).toBe(2);
      expect(result.succeededCount).toBe(20);
      expect(result.failedCount).toBe(2);
      expect(result.queueBacklog).toBe(18); // 15 pending + 3 retrying
      expect(result.activeQueueLoad).toBe(23); // 18 backlog + 5 in-flight
      expect(result.queueProcessingRate).toBe(0.5);
      expect(result.averageWaitingTimeMs).toBe(180);
      expect(result.oldestPendingAgeSeconds).toBe(75);
      expect(result.timestamp).toBeDefined();
    });

    it('handles an empty queue gracefully with zero values and safe defaults', async () => {
      query
        .mockResolvedValueOnce({ rows: [{}] }) // empty main row
        .mockResolvedValueOnce({ rows: [{ recent_attempts: 0 }] });

      const result = await metricsRepository.getQueueMetrics(tenantId);

      expect(result.totalQueued).toBe(0);
      expect(result.pendingCount).toBe(0);
      expect(result.inFlightCount).toBe(0);
      expect(result.scheduledCount).toBe(0);
      expect(result.retryingCount).toBe(0);
      expect(result.deadLetterCount).toBe(0);
      expect(result.succeededCount).toBe(0);
      expect(result.queueBacklog).toBe(0);
      expect(result.activeQueueLoad).toBe(0);
      expect(result.queueProcessingRate).toBe(0);
      expect(result.averageWaitingTimeMs).toBe(0);
      expect(result.oldestPendingAgeSeconds).toBe(0);
    });

    it('gracefully handles delivery_attempts rate query failure without failing whole request', async () => {
      const mockMainRow = {
        total_deliveries: 10,
        pending_count: 5,
        in_flight_count: 1,
        scheduled_count: 0,
        retrying_count: 0,
        dead_letter_count: 0,
        succeeded_count: 4,
        oldest_pending_age_seconds: 10,
        average_waiting_time_ms: 50,
      };

      query
        .mockResolvedValueOnce({ rows: [mockMainRow] })
        .mockRejectedValueOnce(new Error('Rate query index scan timeout'));

      const result = await metricsRepository.getQueueMetrics(tenantId);

      expect(result.totalQueued).toBe(10);
      expect(result.pendingCount).toBe(5);
      expect(result.queueProcessingRate).toBe(0); // Safely defaulted
    });

    it('propagates error when primary queue query fails', async () => {
      query.mockRejectedValueOnce(new Error('Database offline'));
      query.mockResolvedValueOnce({ rows: [{ recent_attempts: 0 }] });

      await expect(metricsRepository.getQueueMetrics(tenantId)).rejects.toThrow('Database offline');
    });
  });

  describe('metricsService.getQueueMetrics', () => {
    it('enriches repository queue metrics with live dispatcher worker activity', async () => {
      const mockRepoMetrics = {
        totalQueued: 20,
        totalDeliveries: 20,
        pendingCount: 5,
        inFlightCount: 2,
        scheduledCount: 1,
        retryingCount: 1,
        deadLetterCount: 1,
        succeededCount: 11,
        failedCount: 1,
        queueBacklog: 6,
        activeQueueLoad: 8,
        queueProcessingRate: 1.2,
        averageWaitingTimeMs: 45,
        oldestPendingAgeSeconds: 12,
        timestamp: '2026-11-30T10:00:00.000Z',
      };

      vi.spyOn(metricsRepository, 'getQueueMetrics').mockResolvedValue(mockRepoMetrics);

      const result = await metricsService.getQueueMetrics(tenantId);

      expect(result.totalQueued).toBe(20);
      expect(result.queueBacklog).toBe(6);
      expect(result.workerActivity).toBeDefined();
      expect(result.workerActivity).toHaveProperty('status');
      expect(result.workerActivity).toHaveProperty('activeWorkers');
      expect(result.workerActivity).toHaveProperty('currentlyProcessing');
      expect(result.workerActivity).toHaveProperty('availableSlots');
    });
  });
});
