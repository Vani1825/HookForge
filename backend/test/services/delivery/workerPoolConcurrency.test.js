/**
 * Tests for Continuous Slot-Based Worker Pool Concurrency & Head-of-Line Blocking Elimination.
 * Verifies:
 * 1. Multiple workers process deliveries concurrently.
 * 2. A slow delivery does NOT block free worker slots (no Head-of-Line blocking).
 * 3. Worker failures do not stop other workers.
 * 4. Concurrency never exceeds the configured maximum.
 * 5. Graceful shutdown preserves in-flight deliveries and halts polling.
 * 6. Deduplication prevents concurrent processing of the same delivery.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  poll,
  start,
  stop,
  setConcurrency,
  getConcurrency,
  getCurrentlyProcessing,
  resetWorkerPool,
  processDelivery,
} from '../../../src/services/delivery/dispatcher.js';
import deliveryRepository from '../../../src/repositories/jdbc/deliveryRepository.js';
import { findDueEndpoints } from '../../../src/repositories/jdbc/endpointRepository.js';
import attemptExecutor from '../../../src/services/delivery/attemptExecutor.js';
import { handleOutcome } from '../../../src/services/delivery/outcomeHandler.js';
import { shouldAttempt } from '../../../src/services/resilience/thresholdCircuitBreaker.js';
import { tryAcquire } from '../../../src/services/resilience/tokenBucketRateLimiter.js';
import { deliveryState } from '../../../src/domain/deliveryState.js';

vi.mock('../../../src/repositories/jdbc/deliveryRepository.js', () => ({
  default: {
    claim: vi.fn(),
    claimBatch: vi.fn(),
    releaseLease: vi.fn(),
    promoteDueScheduled: vi.fn().mockResolvedValue(0),
  },
}));

vi.mock('../../../src/repositories/jdbc/endpointRepository.js', () => ({
  findDueEndpoints: vi.fn(),
}));

vi.mock('../../../src/services/delivery/attemptExecutor.js', () => ({
  default: {
    execute: vi.fn(),
  },
}));

vi.mock('../../../src/services/delivery/outcomeHandler.js', () => ({
  handleOutcome: vi.fn(),
}));

vi.mock('../../../src/services/resilience/thresholdCircuitBreaker.js', () => ({
  shouldAttempt: vi.fn(),
}));

vi.mock('../../../src/services/resilience/tokenBucketRateLimiter.js', () => ({
  tryAcquire: vi.fn(),
}));

vi.mock('../../../src/services/resilience/leaseReaper.js', () => ({
  recoverExpiredLeases: vi.fn().mockResolvedValue(0),
}));

describe('Continuous Slot-Based Worker Pool Concurrency & HoL Blocking Elimination', () => {
  const createMockEndpoint = (id) => ({
    id: `endpoint-${id}`,
    tenantId: 'tenant-1',
    url: `https://example.com/webhook-${id}`,
    secret: 'whsec_test',
    rateLimitRps: 100,
    circuitState: 'CLOSED',
  });

  const createMockDelivery = (id, endpointId) => ({
    id: `delivery-${id}`,
    eventId: `event-${id}`,
    endpointId: `endpoint-${endpointId}`,
    seq: id,
    state: deliveryState.IN_FLIGHT,
    attemptCount: 0,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetWorkerPool();
    deliveryRepository.claimBatch = undefined;
    shouldAttempt.mockResolvedValue(true);
    tryAcquire.mockResolvedValue(true);
    attemptExecutor.execute.mockResolvedValue({ outcome: 'SUCCESS', statusCode: 200 });
    handleOutcome.mockResolvedValue();
    deliveryRepository.releaseLease.mockResolvedValue();
    deliveryRepository.promoteDueScheduled.mockResolvedValue(0);
  });

  afterEach(async () => {
    await stop({ timeoutMs: 100 });
    resetWorkerPool();
  });

  it('1. Multiple workers process deliveries concurrently up to available slots', async () => {
    setConcurrency(4);
    const endpoints = [1, 2, 3, 4].map(createMockEndpoint);
    const deliveries = [1, 2, 3, 4].map((id) => createMockDelivery(id, id));

    findDueEndpoints.mockResolvedValue(endpoints);
    deliveryRepository.claim.mockImplementation(async (endpointId) => {
      const idx = endpoints.findIndex((e) => e.id === endpointId);
      return idx >= 0 ? deliveries[idx] : null;
    });

    let concurrentExecutions = 0;
    let maxObservedConcurrency = 0;

    attemptExecutor.execute.mockImplementation(async () => {
      concurrentExecutions++;
      if (concurrentExecutions > maxObservedConcurrency) {
        maxObservedConcurrency = concurrentExecutions;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      concurrentExecutions--;
      return { outcome: 'SUCCESS', statusCode: 200 };
    });

    await poll();

    expect(findDueEndpoints).toHaveBeenCalledWith(4);
    expect(deliveryRepository.claim).toHaveBeenCalledTimes(4);
    expect(attemptExecutor.execute).toHaveBeenCalledTimes(4);
    expect(maxObservedConcurrency).toBeGreaterThanOrEqual(2);
    expect(getCurrentlyProcessing()).toBe(0);
  });

  it('2. A slow delivery does NOT block free worker slots (Head-of-Line blocking eliminated)', async () => {
    // Concurrency is 2.
    // Endpoint 1 has a slow delivery (takes 180ms).
    // Endpoint 2 has a fast delivery (takes 15ms).
    // Endpoint 3 has another fast delivery (takes 15ms).
    // While Endpoint 1 is still in flight, Endpoint 2 finishes, replenishes its slot,
    // and Endpoint 3 starts & finishes BEFORE Endpoint 1 finishes.
    setConcurrency(2);

    const ep1 = createMockEndpoint(1);
    const ep2 = createMockEndpoint(2);
    const ep3 = createMockEndpoint(3);

    const del1 = createMockDelivery(1, 1);
    const del2 = createMockDelivery(2, 2);
    const del3 = createMockDelivery(3, 3);

    let del2Finished = false;
    let del3Claimed = false;

    findDueEndpoints.mockImplementation(async (limit) => {
      if (!del2Finished) {
        return [ep1, ep2];
      }
      if (!del3Claimed) {
        return [ep3];
      }
      return [];
    });

    deliveryRepository.claim.mockImplementation(async (endpointId) => {
      if (endpointId === 'endpoint-1') return del1;
      if (endpointId === 'endpoint-2') return del2;
      if (endpointId === 'endpoint-3') {
        del3Claimed = true;
        return del3;
      }
      return null;
    });

    const executionLog = [];

    attemptExecutor.execute.mockImplementation(async (delivery) => {
      if (delivery.id === 'delivery-1') {
        executionLog.push('start-del-1 (slow)');
        await new Promise((resolve) => setTimeout(resolve, 250));
        executionLog.push('finish-del-1 (slow)');
        return { outcome: 'SUCCESS', statusCode: 200 };
      } else if (delivery.id === 'delivery-2') {
        executionLog.push('start-del-2 (fast)');
        await new Promise((resolve) => setTimeout(resolve, 15));
        del2Finished = true;
        executionLog.push('finish-del-2 (fast)');
        return { outcome: 'SUCCESS', statusCode: 200 };
      } else if (delivery.id === 'delivery-3') {
        executionLog.push('start-del-3 (replenished)');
        await new Promise((resolve) => setTimeout(resolve, 15));
        executionLog.push('finish-del-3 (replenished)');
        return { outcome: 'SUCCESS', statusCode: 200 };
      }
      return { outcome: 'SUCCESS', statusCode: 200 };
    });

    // Start continuous dispatcher worker loop
    start();

    // Wait 110ms: del-2 and del-3 should have started and finished, while del-1 is still running (250ms)
    await new Promise((resolve) => setTimeout(resolve, 110));

    expect(executionLog).toContain('finish-del-2 (fast)');
    expect(executionLog).toContain('start-del-3 (replenished)');
    expect(executionLog).toContain('finish-del-3 (replenished)');
    expect(executionLog).not.toContain('finish-del-1 (slow)');

    // Await completion of del-1
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(executionLog).toContain('finish-del-1 (slow)');

    await stop();
  });

  it('3. Worker failures do not stop other workers or halt the pool', async () => {
    setConcurrency(3);
    const ep1 = createMockEndpoint(1);
    const ep2 = createMockEndpoint(2);
    const del1 = createMockDelivery(1, 1);
    const del2 = createMockDelivery(2, 2);

    findDueEndpoints.mockResolvedValue([ep1, ep2]);
    deliveryRepository.claim.mockImplementation(async (endpointId) => {
      if (endpointId === 'endpoint-1') return del1;
      if (endpointId === 'endpoint-2') return del2;
      return null;
    });

    attemptExecutor.execute.mockImplementation(async (delivery) => {
      if (delivery.id === 'delivery-1') {
        throw new Error('Downstream host unreachable EHOSTUNREACH');
      }
      return { outcome: 'SUCCESS', statusCode: 200 };
    });

    await poll();

    // del1 failed -> lease released with error
    expect(deliveryRepository.releaseLease).toHaveBeenCalledWith(
      'delivery-1',
      deliveryState.RETRYING,
      expect.any(String),
      'Downstream host unreachable EHOSTUNREACH',
      expect.objectContaining({ requireInFlight: true })
    );

    // del2 succeeded -> handleOutcome called
    expect(handleOutcome).toHaveBeenCalledWith(
      del2,
      'SUCCESS',
      expect.objectContaining({ outcome: 'SUCCESS' }),
      ep2
    );

    // In-flight count returns to 0
    expect(getCurrentlyProcessing()).toBe(0);
  });

  it('4. Concurrency never exceeds the configured maximum', async () => {
    const MAX_CONCURRENCY = 3;
    setConcurrency(MAX_CONCURRENCY);

    const endpoints = Array.from({ length: 8 }, (_, i) => createMockEndpoint(i + 1));
    const deliveries = Array.from({ length: 8 }, (_, i) => createMockDelivery(i + 1, i + 1));

    findDueEndpoints.mockResolvedValue(endpoints);
    deliveryRepository.claim.mockImplementation(async (endpointId) => {
      const idx = endpoints.findIndex((e) => e.id === endpointId);
      return idx >= 0 ? deliveries[idx] : null;
    });

    let maxObservedInFlight = 0;
    attemptExecutor.execute.mockImplementation(async () => {
      const current = getCurrentlyProcessing();
      if (current > maxObservedInFlight) {
        maxObservedInFlight = current;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { outcome: 'SUCCESS', statusCode: 200 };
    });

    await poll();

    expect(findDueEndpoints).toHaveBeenCalledWith(MAX_CONCURRENCY);
    expect(maxObservedInFlight).toBeLessThanOrEqual(MAX_CONCURRENCY);
    expect(deliveryRepository.claim).toHaveBeenCalledTimes(MAX_CONCURRENCY);
  });

  it('5. Graceful shutdown halts polling and awaits in-flight deliveries', async () => {
    setConcurrency(2);
    const ep1 = createMockEndpoint(1);
    const del1 = createMockDelivery(1, 1);

    findDueEndpoints.mockResolvedValue([ep1]);
    deliveryRepository.claim.mockResolvedValue(del1);

    let deliveryFinished = false;
    attemptExecutor.execute.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      deliveryFinished = true;
      return { outcome: 'SUCCESS', statusCode: 200 };
    });

    start();
    // Allow delivery to start
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(getCurrentlyProcessing()).toBe(1);

    // Stop with graceful timeout
    const stopResult = await stop({ timeoutMs: 500 });

    expect(stopResult.stopped).toBe(true);
    expect(deliveryFinished).toBe(true);
    expect(getCurrentlyProcessing()).toBe(0);
  });

  it('6. Deduplication prevents concurrent processing of the same delivery in local pool', async () => {
    setConcurrency(2);
    const ep1 = createMockEndpoint(1);
    const ep2 = createMockEndpoint(2);
    const del1 = createMockDelivery(1, 1);

    findDueEndpoints.mockResolvedValue([ep1, ep2]);
    // Both endpoints return the same delivery ID
    deliveryRepository.claim
      .mockResolvedValueOnce(del1)
      .mockResolvedValueOnce(del1);

    await poll();

    // attemptExecutor should only be called ONCE for del1
    expect(attemptExecutor.execute).toHaveBeenCalledTimes(1);
    expect(attemptExecutor.execute).toHaveBeenCalledWith(del1, ep1);
  });

  it('7. Uses atomic claimBatch when available to claim across multiple candidate endpoints in a single query', async () => {
    setConcurrency(5);
    const ep1 = createMockEndpoint(1);
    const ep2 = createMockEndpoint(2);
    const del1 = createMockDelivery(1, 1);
    const del2 = createMockDelivery(2, 2);

    findDueEndpoints.mockResolvedValue([ep1, ep2]);
    deliveryRepository.claimBatch = vi.fn().mockResolvedValue([del1, del2]);

    await poll();

    expect(findDueEndpoints).toHaveBeenCalledWith(5);
    expect(deliveryRepository.claimBatch).toHaveBeenCalledWith(
      ['endpoint-1', 'endpoint-2'],
      expect.any(Number),
      { limit: 5 }
    );
    expect(deliveryRepository.claim).not.toHaveBeenCalled();
    expect(attemptExecutor.execute).toHaveBeenCalledTimes(2);
    expect(attemptExecutor.execute).toHaveBeenCalledWith(del1, ep1);
    expect(attemptExecutor.execute).toHaveBeenCalledWith(del2, ep2);
  });
});
