/**
 * Tests for ThresholdCircuitBreaker.
 */

import { describe, it, expect, afterEach } from 'vitest';
import {
  shouldAttempt,
  recordResult,
  releaseProbe,
  clear,
} from '../../../src/services/resilience/thresholdCircuitBreaker.js';
import { circuitState } from '../../../src/domain/circuitState.js';
import { deliveryOutcome } from '../../../src/domain/deliveryOutcome.js';

describe('ThresholdCircuitBreaker', () => {
  afterEach(() => {
    clear();
  });

  describe('shouldAttempt', () => {
    it('should allow attempts when circuit is CLOSED', async () => {
      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 0,
      };

      const allowed = await shouldAttempt('endpoint-1', endpoint, Date.now());
      expect(allowed).toBe(true);
    });

    it('should block attempts when circuit is OPEN and timeout not reached', async () => {
      const now = Date.now();
      const futureCircuitUntil = new Date(now + 60000).toISOString();

      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.OPEN,
        circuitUntil: futureCircuitUntil,
        consecutiveFailures: 5,
      };

      const allowed = await shouldAttempt('endpoint-1', endpoint, now);
      expect(allowed).toBe(false);
    });

    it('should allow probe when circuit is OPEN and timeout reached', async () => {
      const now = Date.now();
      const pastCircuitUntil = new Date(now - 1000).toISOString();

      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.OPEN,
        circuitUntil: pastCircuitUntil,
        consecutiveFailures: 5,
      };

      const allowed = await shouldAttempt('endpoint-1', endpoint, now);
      expect(allowed).toBe(true);
    });

    it('should allow attempts when circuit is HALF_OPEN', async () => {
      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.HALF_OPEN,
        circuitUntil: null,
        consecutiveFailures: 5,
      };

      const allowed = await shouldAttempt('endpoint-1', endpoint, Date.now());
      expect(allowed).toBe(true);
    });
  });

  describe('recordResult', () => {
    it('should reset to CLOSED on success', async () => {
      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.OPEN,
        circuitUntil: new Date(Date.now() + 60000).toISOString(),
        consecutiveFailures: 5,
      };

      const update = await recordResult('endpoint-1', deliveryOutcome.SUCCESS, endpoint, Date.now());

      expect(update).toEqual({
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 0,
      });
    });

    it('should increment failures and stay CLOSED below threshold', async () => {
      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 3,
      };

      const update = await recordResult('endpoint-1', deliveryOutcome.RETRY, endpoint, Date.now());

      expect(update).toEqual({
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 4,
      });
    });

    it('should open circuit when failures reach threshold', async () => {
      const now = Date.now();
      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 4,
      };

      const update = await recordResult('endpoint-1', deliveryOutcome.RETRY, endpoint, now);

      expect(update.circuitState).toBe(circuitState.OPEN);
      expect(update.consecutiveFailures).toBe(5);
      expect(update.circuitUntil).toBeTruthy();
    });

    it('should keep circuit open on failure in HALF_OPEN', async () => {
      const now = Date.now();
      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.HALF_OPEN,
        circuitUntil: null,
        consecutiveFailures: 5,
      };

      const update = await recordResult('endpoint-1', deliveryOutcome.RETRY, endpoint, now);

      expect(update.circuitState).toBe(circuitState.OPEN);
      expect(update.consecutiveFailures).toBe(6);
      expect(update.circuitUntil).toBeTruthy();
    });

    it('should not change circuit on RATE_LIMITED', async () => {
      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 0,
      };

      const update = await recordResult('endpoint-1', deliveryOutcome.RATE_LIMITED, endpoint, Date.now());

      expect(update).toBeNull();
    });

    it('should not change circuit on RETRY_LIMITED', async () => {
      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 0,
      };

      const update = await recordResult('endpoint-1', deliveryOutcome.RETRY_LIMITED, endpoint, Date.now());

      expect(update).toBeNull();
    });

    it('should only count RETRY as endpoint failure', async () => {
      const endpoint = {
        id: 'endpoint-1',
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 0,
      };

      // RATE_LIMITED should not count
      let update = await recordResult('endpoint-1', deliveryOutcome.RATE_LIMITED, endpoint, Date.now());
      expect(update).toBeNull();

      // RETRY should count
      update = await recordResult('endpoint-1', deliveryOutcome.RETRY, endpoint, Date.now());
      expect(update.consecutiveFailures).toBe(1);
    });
  });

  describe('concurrency, single-probe enforcement, and lock release', () => {
    it('should allow only one recovery probe at a time when OPEN timeout expires', async () => {
      const now = 1_000_000;
      const endpoint = {
        id: 'endpoint-probe-1',
        circuitState: circuitState.OPEN,
        circuitUntil: new Date(now - 500).toISOString(),
        consecutiveFailures: 5,
      };

      const first = await shouldAttempt(endpoint.id, endpoint, now);
      const second = await shouldAttempt(endpoint.id, endpoint, now + 10);
      const third = await shouldAttempt(endpoint.id, endpoint, now + 20);

      expect(first).toBe(true);
      expect(second).toBe(false);
      expect(third).toBe(false);
    });

    it('should allow only one local probe in HALF_OPEN and block unexpired external HALF_OPEN leases', async () => {
      const now = 2_000_000;
      const unleasedHalfOpen = {
        id: 'endpoint-half-1',
        circuitState: circuitState.HALF_OPEN,
        circuitUntil: null,
        consecutiveFailures: 5,
      };

      expect(await shouldAttempt(unleasedHalfOpen.id, unleasedHalfOpen, now)).toBe(true);
      expect(await shouldAttempt(unleasedHalfOpen.id, unleasedHalfOpen, now + 5)).toBe(false);

      // Separate endpoint whose DB row shows an unexpired HALF_OPEN lease held by another instance
      const externallyLeased = {
        id: 'endpoint-half-2',
        circuitState: circuitState.HALF_OPEN,
        circuitUntil: new Date(now + 15000).toISOString(),
        consecutiveFailures: 5,
      };
      expect(await shouldAttempt(externallyLeased.id, externallyLeased, now)).toBe(false);
    });

    it('should release probe lock via recordResult on success, failure, rate limit, or endpoint gone', async () => {
      const now = 3_000_000;
      const expiredOpen = {
        id: 'endpoint-lock-release',
        circuitState: circuitState.OPEN,
        circuitUntil: new Date(now - 100).toISOString(),
        consecutiveFailures: 5,
      };

      for (const outcome of [
        deliveryOutcome.SUCCESS,
        deliveryOutcome.RETRY,
        deliveryOutcome.RATE_LIMITED,
        deliveryOutcome.RETRY_LIMITED,
        deliveryOutcome.ENDPOINT_GONE,
      ]) {
        expect(await shouldAttempt(expiredOpen.id, expiredOpen, now)).toBe(true);
        expect(await shouldAttempt(expiredOpen.id, expiredOpen, now + 1)).toBe(false);

        await recordResult(expiredOpen.id, outcome, expiredOpen, now + 2);
        expect(await shouldAttempt(expiredOpen.id, expiredOpen, now + 3)).toBe(true);
        releaseProbe(expiredOpen.id);
      }
    });

    it('should release probe lock explicitly via releaseProbe after cancellation or error, and expire stuck leases', async () => {
      const now = 4_000_000;
      const endpoint = {
        id: 'endpoint-cancel',
        circuitState: circuitState.OPEN,
        circuitUntil: new Date(now - 100).toISOString(),
        consecutiveFailures: 5,
      };

      expect(await shouldAttempt(endpoint.id, endpoint, now)).toBe(true);
      expect(await shouldAttempt(endpoint.id, endpoint, now + 1)).toBe(false);

      // Explicit release on error/cancellation unlocks immediately
      releaseProbe(endpoint.id);
      expect(await shouldAttempt(endpoint.id, endpoint, now + 2)).toBe(true);

      // After lease TTL (30s+), a hung probe lock expires safely for recovery
      expect(await shouldAttempt(endpoint.id, endpoint, now + 2000)).toBe(false);
      expect(await shouldAttempt(endpoint.id, endpoint, now + 31000)).toBe(true);
    });
  });
});
