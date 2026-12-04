/**
 * Reliability Tests: Graceful Shutdown for Dispatcher & Server.
 * Verifies:
 * 1. Repeated SIGTERM / SIGINT signals are idempotent.
 * 2. Active polling, lease reaper passes, and in-flight workers are tracked and drained.
 * 3. New workers are prevented from launching once shutdown begins, and mid-poll claims release leases cleanly.
 * 4. Shutdown timeouts return remaining worker counts safely without hanging.
 * 5. PostgreSQL pool and Redis connections are NEVER closed before dispatcher shutdown/timeout completes.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  poll,
  start,
  stop,
  resetWorkerPool,
  getCurrentlyProcessing,
  LEASE_REAPER_INTERVAL_MS,
} from '../../../src/services/delivery/dispatcher.js';
import { getActiveDeliveryAbortSignal } from '../../../src/services/delivery/deliveryAbortContext.js';
import { createGracefulShutdown } from '../../../src/server.js';
import deliveryRepository from '../../../src/repositories/jdbc/deliveryRepository.js';
import * as endpointRepo from '../../../src/repositories/jdbc/endpointRepository.js';
import attemptExecutor from '../../../src/services/delivery/attemptExecutor.js';
import { handleOutcome } from '../../../src/services/delivery/outcomeHandler.js';
import { shouldAttempt } from '../../../src/services/resilience/thresholdCircuitBreaker.js';
import { tryAcquire } from '../../../src/services/resilience/tokenBucketRateLimiter.js';
import { recoverExpiredLeases } from '../../../src/services/resilience/leaseReaper.js';
import { circuitState } from '../../../src/domain/circuitState.js';
import { deliveryState } from '../../../src/domain/deliveryState.js';

vi.mock('../../../src/repositories/jdbc/deliveryRepository.js', () => ({
  default: {
    claim: vi.fn(),
    claimBatch: vi.fn(),
    releaseLease: vi.fn(),
    promoteDueScheduled: vi.fn(),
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
  recoverExpiredLeases: vi.fn(),
}));

describe('Graceful Shutdown Reliability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWorkerPool();
    shouldAttempt.mockResolvedValue(true);
    tryAcquire.mockResolvedValue(true);
    attemptExecutor.execute.mockResolvedValue({ outcome: 'SUCCESS' });
    handleOutcome.mockResolvedValue({ id: 'd1', state: deliveryState.SUCCEEDED });
    deliveryRepository.releaseLease.mockResolvedValue({ id: 'd1', state: deliveryState.PENDING });
    deliveryRepository.promoteDueScheduled.mockResolvedValue(0);
    recoverExpiredLeases.mockResolvedValue(0);
  });

  afterEach(() => {
    resetWorkerPool();
    vi.useRealTimers();
  });

  describe('Dispatcher graceful drain', () => {
    it('should be idempotent when stop() is called multiple times concurrently during drain', async () => {
      let resolveWorker;
      attemptExecutor.execute.mockImplementation(
        () => new Promise((resolve) => { resolveWorker = resolve; })
      );
      endpointRepo.findDueEndpoints.mockResolvedValue([
        { id: 'ep-1', url: 'https://example.com', rateLimitRps: 10, circuitState: circuitState.CLOSED },
      ]);
      deliveryRepository.claimBatch.mockResolvedValue([
        { id: 'del-1', endpointId: 'ep-1', attemptCount: 0, state: deliveryState.IN_FLIGHT },
      ]);

      start();
      await new Promise((r) => setTimeout(r, 15));
      expect(getCurrentlyProcessing()).toBe(1);

      let resolvedCount = 0;
      const p1 = stop({ timeoutMs: 1000 }).then((r) => { resolvedCount++; return r; });
      const p2 = stop({ timeoutMs: 1000 }).then((r) => { resolvedCount++; return r; });

      await new Promise((r) => setTimeout(r, 15));
      expect(resolvedCount).toBe(0);

      resolveWorker({ outcome: 'SUCCESS', statusCode: 200 });
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(resolvedCount).toBe(2);
      expect(r1).toEqual({ stopped: true, remainingWorkers: 0, timedOut: false });
      expect(r2).toEqual(r1);
    });

    it('should await active poll, abort before launching new workers, and release newly claimed leases cleanly', async () => {
      let resolveClaimBatch;
      endpointRepo.findDueEndpoints.mockResolvedValue([
        { id: 'ep-1', url: 'https://example.com', rateLimitRps: 10, circuitState: circuitState.CLOSED },
      ]);
      deliveryRepository.claimBatch.mockImplementation(
        () => new Promise((resolve) => { resolveClaimBatch = resolve; })
      );

      start();
      await new Promise((r) => setTimeout(r, 10));

      let stopFinished = false;
      const stopPromise = stop({ timeoutMs: 1000 }).then((res) => {
        stopFinished = true;
        return res;
      });

      // While claimBatch is still pending, stop() must NOT resolve yet
      await new Promise((r) => setTimeout(r, 15));
      expect(stopFinished).toBe(false);

      // Now claimBatch finishes after shutdown began
      resolveClaimBatch([
        { id: 'del-1', endpointId: 'ep-1', attemptCount: 0, state: deliveryState.IN_FLIGHT },
      ]);

      const result = await stopPromise;
      expect(result.stopped).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(attemptExecutor.execute).not.toHaveBeenCalled();
      expect(deliveryRepository.releaseLease).toHaveBeenCalledWith(
        'del-1',
        deliveryState.PENDING,
        expect.any(String),
        'Dispatcher shutting down',
        { requireInFlight: true, expectedAttemptCount: 0 }
      );
    });

    it('should track and await an in-flight lease reaper pass before stop() resolves', async () => {
      vi.useFakeTimers();
      let resolveReaper;
      endpointRepo.findDueEndpoints.mockResolvedValue([]);
      recoverExpiredLeases.mockImplementation(
        () => new Promise((resolve) => { resolveReaper = resolve; })
      );

      start();
      await vi.advanceTimersByTimeAsync(LEASE_REAPER_INTERVAL_MS);
      expect(recoverExpiredLeases).toHaveBeenCalledTimes(1);

      let stopped = false;
      const stopPromise = stop({ timeoutMs: 1000 }).then((res) => {
        stopped = true;
        return res;
      });

      await Promise.resolve();
      expect(stopped).toBe(false);

      resolveReaper(2);
      const result = await stopPromise;
      expect(result).toEqual({ stopped: true, remainingWorkers: 0, timedOut: false });
    });

    it('should handle worker drain timeout safely and report remainingWorkers', async () => {
      attemptExecutor.execute.mockImplementation(() => new Promise(() => {}));
      endpointRepo.findDueEndpoints.mockResolvedValue([
        { id: 'ep-1', url: 'https://example.com', rateLimitRps: 10, circuitState: circuitState.CLOSED },
      ]);
      deliveryRepository.claimBatch.mockResolvedValue([
        { id: 'del-stuck', endpointId: 'ep-1', attemptCount: 0, state: deliveryState.IN_FLIGHT },
      ]);

      start();
      await new Promise((r) => setTimeout(r, 15));
      expect(getCurrentlyProcessing()).toBe(1);

      const res = await stop({ timeoutMs: 40 });
      expect(res.stopped).toBe(true);
      expect(res.timedOut).toBe(true);
      expect(res.remainingWorkers).toBe(1);

      // Subsequent poll must be ignored until explicitly restarted
      const directRes = await poll();
      expect(directRes).toEqual([]);
    });

    it('should propagate shutdown AbortSignal to active worker and cleanly release fenced lease without charging attempt', async () => {
      attemptExecutor.execute.mockImplementation(
        () =>
          new Promise((resolve) => {
            const signal = getActiveDeliveryAbortSignal();
            signal.addEventListener(
              'abort',
              () => resolve({ statusCode: null, error: 'Aborted during shutdown', outcome: 'RETRY' }),
              { once: true }
            );
          })
      );
      endpointRepo.findDueEndpoints.mockResolvedValue([
        { id: 'ep-1', url: 'https://example.com', rateLimitRps: 10, circuitState: circuitState.CLOSED },
      ]);
      deliveryRepository.claimBatch.mockResolvedValue([
        { id: 'del-abort', endpointId: 'ep-1', attemptCount: 0, state: deliveryState.IN_FLIGHT },
      ]);

      start();
      await new Promise((r) => setTimeout(r, 15));
      expect(getCurrentlyProcessing()).toBe(1);

      const res = await stop({ timeoutMs: 300, abortAfterMs: 30 });
      expect(res).toEqual({ stopped: true, remainingWorkers: 0, timedOut: false });
      expect(handleOutcome).not.toHaveBeenCalled();
      expect(deliveryRepository.releaseLease).toHaveBeenCalledWith(
        'del-abort',
        deliveryState.PENDING,
        expect.any(String),
        'Dispatcher shutting down',
        { requireInFlight: true, expectedAttemptCount: 0 }
      );
    });
  });

  describe('Server gracefulShutdown handler ordering & idempotency', () => {
    it('should be idempotent across repeated SIGTERM/SIGINT signals and await dispatcher before closing DB/Redis', async () => {
      const events = [];
      let resolveDispatcherStop;

      const mockHttpServer = {
        close: vi.fn((cb) => {
          events.push('http.close.called');
          setTimeout(() => {
            events.push('http.closed');
            cb();
          }, 5);
        }),
        closeIdleConnections: vi.fn(() => events.push('http.closeIdleConnections')),
      };

      const stopDispatcherFn = vi.fn(() => {
        events.push('dispatcher.stop.start');
        return new Promise((resolve) => {
          resolveDispatcherStop = () => {
            events.push('dispatcher.stop.done');
            resolve({ stopped: true, remainingWorkers: 0, timedOut: false });
          };
        });
      });

      const closePoolFn = vi.fn(async () => {
        events.push('db.close');
      });
      const closeRedisFn = vi.fn(async () => {
        events.push('redis.close');
      });
      const exitFn = vi.fn((code) => {
        events.push(`exit:${code}`);
      });

      const handleShutdown = createGracefulShutdown({
        getServer: () => mockHttpServer,
        stopDispatcherFn,
        closePoolFn,
        closeRedisFn,
        exitFn,
        dispatcherTimeoutMs: 5000,
        forceTimeoutMs: 10000,
      });

      const p1 = handleShutdown('SIGTERM');
      const p2 = handleShutdown('SIGINT');
      expect(p2).toBe(p1);

      // Even after HTTP server finishes closing, DB and Redis must STILL wait for dispatcher
      await new Promise((r) => setTimeout(r, 25));
      expect(events).toContain('http.closed');
      expect(closePoolFn).not.toHaveBeenCalled();
      expect(closeRedisFn).not.toHaveBeenCalled();

      resolveDispatcherStop();
      await Promise.all([p1, p2]);

      expect(stopDispatcherFn).toHaveBeenCalledTimes(1);
      expect(mockHttpServer.close).toHaveBeenCalledTimes(1);
      expect(mockHttpServer.closeIdleConnections).toHaveBeenCalledTimes(1);
      expect(closePoolFn).toHaveBeenCalledTimes(1);
      expect(closeRedisFn).toHaveBeenCalledTimes(1);
      expect(exitFn).toHaveBeenCalledWith(0);

      const dispDoneIdx = events.indexOf('dispatcher.stop.done');
      const httpClosedIdx = events.indexOf('http.closed');
      const dbCloseIdx = events.indexOf('db.close');
      const redisCloseIdx = events.indexOf('redis.close');
      expect(dbCloseIdx).toBeGreaterThan(dispDoneIdx);
      expect(dbCloseIdx).toBeGreaterThan(httpClosedIdx);
      expect(redisCloseIdx).toBeGreaterThan(dbCloseIdx);
    });

    it('should exit cleanly after dispatcher timeout handling completes before closing DB/Redis', async () => {
      const order = [];
      const stopDispatcherFn = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push('dispatcher.timedOutDone');
        return { stopped: true, remainingWorkers: 2, timedOut: true };
      });
      const closePoolFn = vi.fn(async () => order.push('db.close'));
      const closeRedisFn = vi.fn(async () => order.push('redis.close'));
      const exitFn = vi.fn((code) => order.push(`exit:${code}`));

      const handleShutdown = createGracefulShutdown({
        getServer: () => null,
        stopDispatcherFn,
        closePoolFn,
        closeRedisFn,
        exitFn,
        dispatcherTimeoutMs: 15,
        forceTimeoutMs: 1000,
      });

      await handleShutdown('SIGTERM');
      expect(order).toEqual(['dispatcher.timedOutDone', 'db.close', 'redis.close', 'exit:0']);
    });
  });
});
