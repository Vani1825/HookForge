/**
 * Tests for OutcomeHandler.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleOutcome } from '../../../src/services/delivery/outcomeHandler.js';
import deliveryRepository from '../../../src/repositories/jdbc/deliveryRepository.js';
import { saveCircuit, deactivate } from '../../../src/repositories/jdbc/endpointRepository.js';
import { deliveryOutcome } from '../../../src/domain/deliveryOutcome.js';
import { deliveryState } from '../../../src/domain/deliveryState.js';
import { circuitState } from '../../../src/domain/circuitState.js';
import exponentialJitterRetryPolicy from '../../../src/services/resilience/exponentialJitterRetryPolicy.js';
import thresholdCircuitBreaker from '../../../src/services/resilience/thresholdCircuitBreaker.js';

// Mock dependencies
vi.mock('../../../src/config/database.js', () => ({
  transaction: vi.fn((fn) => fn(null)),
}));
vi.mock('../../../src/repositories/jdbc/deliveryRepository.js');
vi.mock('../../../src/repositories/jdbc/endpointRepository.js');
vi.mock('../../../src/services/resilience/exponentialJitterRetryPolicy.js');
vi.mock('../../../src/services/resilience/thresholdCircuitBreaker.js');

describe('OutcomeHandler', () => {
  const mockDelivery = {
    id: 'delivery-1',
    eventId: 'event-1',
    endpointId: 'endpoint-1',
    seq: 1,
    state: deliveryState.IN_FLIGHT,
    attemptCount: 0,
  };

  const mockEndpoint = {
    id: 'endpoint-1',
    circuitState: circuitState.CLOSED,
    circuitUntil: null,
    consecutiveFailures: 0,
  };

  const mockAttempt = {
    startedAt: new Date().toISOString(),
    statusCode: 200,
    latencyMs: 100,
    error: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    deliveryRepository.markTerminal.mockResolvedValue({
      id: 'delivery-1',
      state: deliveryState.SUCCEEDED,
    });
    deliveryRepository.releaseLease.mockResolvedValue({
      id: 'delivery-1',
      state: deliveryState.RETRYING,
    });
  });

  describe('handleOutcome with SUCCESS', () => {
    it('should mark delivery as SUCCEEDED with combined attempt increment', async () => {
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(null);
      thresholdCircuitBreaker.recordResult.mockResolvedValue({
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 0,
      });

      await handleOutcome(mockDelivery, deliveryOutcome.SUCCESS, mockAttempt, mockEndpoint);

      expect(deliveryRepository.recordAttempt).toHaveBeenCalledWith({
        deliveryId: 'delivery-1',
        attemptNo: 1,
        startedAt: mockAttempt.startedAt,
        statusCode: mockAttempt.statusCode,
        latencyMs: mockAttempt.latencyMs,
        error: mockAttempt.error,
        responseBody: null,
        responseHeaders: null,
        requestHeaders: null,
      });
      expect(deliveryRepository.incrementAttemptCount).not.toHaveBeenCalled();
      expect(deliveryRepository.markTerminal).toHaveBeenCalledWith(
        'delivery-1',
        deliveryState.SUCCEEDED,
        { incrementAttempt: true, requireInFlight: true, expectedAttemptCount: 0 }
      );
    });

    it('should pass captured response body and headers to deliveryRepository.recordAttempt', async () => {
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(null);
      thresholdCircuitBreaker.recordResult.mockResolvedValue({
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 0,
      });

      const attemptWithMetadata = {
        ...mockAttempt,
        responseBody: '{"success":true}',
        responseHeaders: { 'content-type': 'application/json' },
        requestHeaders: { 'X-Webhook-Id': 'delivery-1', 'X-Webhook-Signature': '[REDACTED]' },
      };

      await handleOutcome(mockDelivery, deliveryOutcome.SUCCESS, attemptWithMetadata, mockEndpoint);

      expect(deliveryRepository.recordAttempt).toHaveBeenCalledWith({
        deliveryId: 'delivery-1',
        attemptNo: 1,
        startedAt: mockAttempt.startedAt,
        statusCode: mockAttempt.statusCode,
        latencyMs: mockAttempt.latencyMs,
        error: mockAttempt.error,
        responseBody: '{"success":true}',
        responseHeaders: { 'content-type': 'application/json' },
        requestHeaders: { 'X-Webhook-Id': 'delivery-1', 'X-Webhook-Signature': '[REDACTED]' },
      });
    });

    it('should reject stale worker and return null without recording attempt if markTerminal fails', async () => {
      deliveryRepository.markTerminal.mockResolvedValue(null);

      const result = await handleOutcome(mockDelivery, deliveryOutcome.SUCCESS, mockAttempt, mockEndpoint);

      expect(result).toBeNull();
      expect(deliveryRepository.recordAttempt).not.toHaveBeenCalled();
      expect(thresholdCircuitBreaker.recordResult).not.toHaveBeenCalled();
      expect(saveCircuit).not.toHaveBeenCalled();
    });

    it('should update circuit breaker on success', async () => {
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(null);
      thresholdCircuitBreaker.recordResult.mockResolvedValue({
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 0,
      });

      await handleOutcome(mockDelivery, deliveryOutcome.SUCCESS, mockAttempt, mockEndpoint);

      expect(thresholdCircuitBreaker.recordResult).toHaveBeenCalledWith(
        'endpoint-1',
        deliveryOutcome.SUCCESS,
        mockEndpoint,
        expect.any(Number)
      );
      expect(saveCircuit).toHaveBeenCalledWith('endpoint-1', {
        circuitState: circuitState.CLOSED,
        circuitUntil: null,
        consecutiveFailures: 0,
      });
    });
  });

  describe('handleOutcome with ENDPOINT_GONE', () => {
    it('should mark delivery as DEAD, deactivate endpoint, and record attempt when lease fencing succeeds', async () => {
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(null);
      thresholdCircuitBreaker.recordResult.mockResolvedValue(null);

      await handleOutcome(mockDelivery, deliveryOutcome.ENDPOINT_GONE, mockAttempt, mockEndpoint);

      expect(deliveryRepository.incrementAttemptCount).not.toHaveBeenCalled();
      expect(deliveryRepository.markTerminal).toHaveBeenCalledWith(
        'delivery-1',
        deliveryState.DEAD,
        { incrementAttempt: true, requireInFlight: true, expectedAttemptCount: 0 }
      );
      expect(deliveryRepository.recordAttempt).toHaveBeenCalledTimes(1);
      expect(deactivate).toHaveBeenCalledWith('endpoint-1');
    });

    it('should reject stale worker on ENDPOINT_GONE without recording attempt or deactivating endpoint', async () => {
      deliveryRepository.markTerminal.mockResolvedValue(null);

      const result = await handleOutcome(mockDelivery, deliveryOutcome.ENDPOINT_GONE, mockAttempt, mockEndpoint);

      expect(result).toBeNull();
      expect(deliveryRepository.recordAttempt).not.toHaveBeenCalled();
      expect(deactivate).not.toHaveBeenCalled();
      expect(thresholdCircuitBreaker.recordResult).not.toHaveBeenCalled();
    });
  });

  describe('handleOutcome with retryable failure', () => {
    it('should schedule retry when delay available with combined attempt increment', async () => {
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(5000);
      thresholdCircuitBreaker.recordResult.mockResolvedValue(null);

      await handleOutcome(mockDelivery, deliveryOutcome.RETRY, mockAttempt, mockEndpoint);

      expect(deliveryRepository.incrementAttemptCount).not.toHaveBeenCalled();
      expect(deliveryRepository.releaseLease).toHaveBeenCalledWith(
        'delivery-1',
        deliveryState.RETRYING,
        expect.any(String),
        'Retryable failure',
        { incrementAttempt: true, requireInFlight: true, expectedAttemptCount: 0 }
      );
    });

    it('should reject stale worker and return null without recording attempt if releaseLease returns null', async () => {
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(5000);
      deliveryRepository.releaseLease.mockResolvedValue(null);

      const result = await handleOutcome(mockDelivery, deliveryOutcome.RETRY, mockAttempt, mockEndpoint);

      expect(result).toBeNull();
      expect(deliveryRepository.recordAttempt).not.toHaveBeenCalled();
      expect(thresholdCircuitBreaker.recordResult).not.toHaveBeenCalled();
    });

    it('should mark as DEAD when retry limit exceeded', async () => {
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(null);
      thresholdCircuitBreaker.recordResult.mockResolvedValue(null);

      await handleOutcome(mockDelivery, deliveryOutcome.RETRY, mockAttempt, mockEndpoint);

      expect(deliveryRepository.incrementAttemptCount).not.toHaveBeenCalled();
      expect(deliveryRepository.markTerminal).toHaveBeenCalledWith(
        'delivery-1',
        deliveryState.DEAD,
        { incrementAttempt: true, requireInFlight: true, expectedAttemptCount: 0 }
      );
    });
  });

  describe('handleOutcome with RATE_LIMITED', () => {
    it('should schedule retry with delay and combined attempt increment', async () => {
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(1000);
      thresholdCircuitBreaker.recordResult.mockResolvedValue(null);

      await handleOutcome(mockDelivery, deliveryOutcome.RATE_LIMITED, mockAttempt, mockEndpoint);

      expect(deliveryRepository.incrementAttemptCount).not.toHaveBeenCalled();
      expect(deliveryRepository.releaseLease).toHaveBeenCalledWith(
        'delivery-1',
        deliveryState.RETRYING,
        expect.any(String),
        'Retryable failure',
        { incrementAttempt: true, requireInFlight: true, expectedAttemptCount: 0 }
      );
    });

    it('should honor numeric Retry-After header when larger than policy delay', async () => {
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(100);
      thresholdCircuitBreaker.recordResult.mockResolvedValue(null);
      const fixedNow = 1_700_000_000_000;
      const fixedClock = { now: () => fixedNow };

      await handleOutcome(
        mockDelivery,
        deliveryOutcome.RATE_LIMITED,
        { ...mockAttempt, statusCode: 429, responseHeaders: { 'Retry-After': '15' } },
        mockEndpoint,
        null,
        fixedClock
      );

      expect(deliveryRepository.releaseLease).toHaveBeenCalledWith(
        'delivery-1',
        deliveryState.RETRYING,
        new Date(fixedNow + 15000).toISOString(),
        'Retryable failure',
        { incrementAttempt: true, requireInFlight: true, expectedAttemptCount: 0 }
      );
    });

    it('should honor HTTP-date Retry-After header and cap to max delay', async () => {
      const config = (await import('../../../src/config/index.js')).default;
      const originalMaxDelay = config.retry.maxDelayMs;
      config.retry.maxDelayMs = 10000;
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(100);
      thresholdCircuitBreaker.recordResult.mockResolvedValue(null);
      const fixedNow = 1_700_000_000_000;
      const fixedClock = { now: () => fixedNow };
      const retryDate = new Date(fixedNow + 30000).toUTCString();

      try {
        await handleOutcome(
          mockDelivery,
          deliveryOutcome.RATE_LIMITED,
          { ...mockAttempt, statusCode: 429, responseHeaders: { 'retry-after': retryDate } },
          mockEndpoint,
          null,
          fixedClock
        );

        expect(deliveryRepository.releaseLease).toHaveBeenCalledWith(
          'delivery-1',
          deliveryState.RETRYING,
          new Date(fixedNow + 10000).toISOString(),
          'Retryable failure',
          { incrementAttempt: true, requireInFlight: true, expectedAttemptCount: 0 }
        );
      } finally {
        config.retry.maxDelayMs = originalMaxDelay;
      }
    });
  });

  describe('handleOutcome with RETRY_LIMITED', () => {
    it('should respect RETRY_LIMITED max attempts (3)', async () => {
      const deliveryWithAttempts = { ...mockDelivery, attemptCount: 2 };
      
      exponentialJitterRetryPolicy.nextDelay.mockResolvedValue(null);
      thresholdCircuitBreaker.recordResult.mockResolvedValue(null);

      await handleOutcome(deliveryWithAttempts, deliveryOutcome.RETRY_LIMITED, mockAttempt, mockEndpoint);

      expect(deliveryRepository.incrementAttemptCount).not.toHaveBeenCalled();
      expect(deliveryRepository.markTerminal).toHaveBeenCalledWith(
        'delivery-1',
        deliveryState.DEAD,
        { incrementAttempt: true, requireInFlight: true, expectedAttemptCount: 2 }
      );
    });
  });
});
