/**
 * Tests for TokenBucketRateLimiter.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { tryAcquire, clear } from '../../../src/services/resilience/tokenBucketRateLimiter.js';
import clock from '../../../src/utils/clock.js';

describe('TokenBucketRateLimiter', () => {
  afterEach(() => {
    clear();
  });

  describe('tryAcquire', () => {
    it('should allow first request for new endpoint', async () => {
      const allowed = await tryAcquire('endpoint-1', 10);
      expect(allowed).toBe(true);
    });

    it('should allow requests up to rate limit', async () => {
      const endpointId = 'endpoint-1';
      const rateLimit = 5;

      // Should allow 5 requests in burst
      for (let i = 0; i < 5; i++) {
        const allowed = await tryAcquire(endpointId, rateLimit);
        expect(allowed).toBe(true);
      }

      // 6th request should be denied
      const allowed = await tryAcquire(endpointId, rateLimit);
      expect(allowed).toBe(false);
    });

    it('should refill tokens over time', async () => {
      const endpointId = 'endpoint-1';
      const rateLimit = 10;
      const testClock = clock.test(Date.now());

      // Exhaust the bucket
      for (let i = 0; i < 10; i++) {
        await tryAcquire(endpointId, rateLimit, testClock);
      }

      // Should be denied
      let allowed = await tryAcquire(endpointId, rateLimit, testClock);
      expect(allowed).toBe(false);

      // Advance time by 1 second (should refill 10 tokens)
      testClock.advanceTime(1000);

      // Should be allowed again
      allowed = await tryAcquire(endpointId, rateLimit, testClock);
      expect(allowed).toBe(true);
    });

    it('should handle multiple endpoints independently', async () => {
      const endpoint1 = 'endpoint-1';
      const endpoint2 = 'endpoint-2';
      const rateLimit = 2;

      // Exhaust endpoint1
      await tryAcquire(endpoint1, rateLimit);
      await tryAcquire(endpoint1, rateLimit);
      let allowed = await tryAcquire(endpoint1, rateLimit);
      expect(allowed).toBe(false);

      // endpoint2 should still have tokens
      allowed = await tryAcquire(endpoint2, rateLimit);
      expect(allowed).toBe(true);
    });

    it('should allow fractional token refill', async () => {
      const endpointId = 'endpoint-1';
      const rateLimit = 10;
      const testClock = clock.test(Date.now());

      // Exhaust the bucket
      for (let i = 0; i < 10; i++) {
        await tryAcquire(endpointId, rateLimit, testClock);
      }

      // Advance time by 0.5 seconds (should refill 5 tokens)
      testClock.advanceTime(500);

      // Should allow 5 requests
      for (let i = 0; i < 5; i++) {
        const allowed = await tryAcquire(endpointId, rateLimit, testClock);
        expect(allowed).toBe(true);
      }

      // 6th should be denied
      const allowed = await tryAcquire(endpointId, rateLimit, testClock);
      expect(allowed).toBe(false);
    });

    it('should not exceed capacity after refill', async () => {
      const endpointId = 'endpoint-1';
      const rateLimit = 10;
      const testClock = clock.test(Date.now());

      // Use 1 token
      await tryAcquire(endpointId, rateLimit, testClock);

      // Advance time by 10 seconds (would refill 100 tokens, but cap at 10)
      testClock.advanceTime(10000);

      // Should still only allow 10 requests (burst capacity)
      for (let i = 0; i < 10; i++) {
        const allowed = await tryAcquire(endpointId, rateLimit, testClock);
        expect(allowed).toBe(true);
      }

      const allowed = await tryAcquire(endpointId, rateLimit, testClock);
      expect(allowed).toBe(false);
    });

    it('should accumulate fractional refill accurately across rapid polling calls without starving', async () => {
      const endpointId = 'endpoint-rapid';
      const rateLimit = 10; // 1 token per 100ms
      const testClock = clock.test(1_000_000);

      // Exhaust initial burst of 10
      for (let i = 0; i < 10; i++) {
        expect(await tryAcquire(endpointId, rateLimit, testClock)).toBe(true);
      }
      expect(await tryAcquire(endpointId, rateLimit, testClock)).toBe(false);

      // Poll every 50ms (0.5 tokens per call). Every 2nd tick should acquire 1 token.
      let acquiredCount = 0;
      for (let tick = 1; tick <= 10; tick++) {
        testClock.advanceTime(50);
        if (await tryAcquire(endpointId, rateLimit, testClock)) {
          acquiredCount++;
        }
      }

      // 500ms at 10 req/s = 5 tokens
      expect(acquiredCount).toBe(5);
    });

    it('should support fractional sub-1 rates such as 0.5 requests/second', async () => {
      const endpointId = 'endpoint-sub-one';
      const rateLimit = 0.5; // 1 request per 2000ms
      const testClock = clock.test(1_000_000);

      // First request consumes initial burst capacity of 1 token
      expect(await tryAcquire(endpointId, rateLimit, testClock)).toBe(true);
      expect(await tryAcquire(endpointId, rateLimit, testClock)).toBe(false);

      // After 1000ms: only 0.5 token accumulated -> denied
      testClock.advanceTime(1000);
      expect(await tryAcquire(endpointId, rateLimit, testClock)).toBe(false);

      // After another 1000ms (2000ms total): 1.0 token -> allowed
      testClock.advanceTime(1000);
      expect(await tryAcquire(endpointId, rateLimit, testClock)).toBe(true);

      // Immediately after: 0 tokens -> denied
      expect(await tryAcquire(endpointId, rateLimit, testClock)).toBe(false);

      // Another 2000ms in 400ms increments -> allowed once at 2000ms
      for (let i = 0; i < 4; i++) {
        testClock.advanceTime(400);
        expect(await tryAcquire(endpointId, rateLimit, testClock)).toBe(false);
      }
      testClock.advanceTime(400);
      expect(await tryAcquire(endpointId, rateLimit, testClock)).toBe(true);
    });

    it('should safely deny invalid or non-positive rate limits', async () => {
      const testClock = clock.test(1_000_000);

      expect(await tryAcquire('ep-zero', 0, testClock)).toBe(false);
      expect(await tryAcquire('ep-neg', -5, testClock)).toBe(false);
      expect(await tryAcquire('ep-nan', Number.NaN, testClock)).toBe(false);
      expect(await tryAcquire('ep-inf', Number.POSITIVE_INFINITY, testClock)).toBe(false);
      expect(await tryAcquire('ep-null', null, testClock)).toBe(false);
    });

    it('should not drain tokens or lose refill state on backward clock skew', async () => {
      const endpointId = 'endpoint-skew';
      const rateLimit = 2; // capacity = 2
      let currentMs = 5_000_000;
      const skewClock = { now: () => currentMs };

      // Consume 1 token -> 1 token left
      expect(await tryAcquire(endpointId, rateLimit, skewClock)).toBe(true);

      // Backward clock jump of -500ms -> should NOT subtract tokens, still 1 left
      currentMs -= 500;
      expect(await tryAcquire(endpointId, rateLimit, skewClock)).toBe(true);
      // Now empty
      expect(await tryAcquire(endpointId, rateLimit, skewClock)).toBe(false);

      // Jump back forward to original baseline + 500ms (from recorded 5_000_000) -> 1 token refilled
      currentMs = 5_000_500;
      expect(await tryAcquire(endpointId, rateLimit, skewClock)).toBe(true);
    });
  });
});
