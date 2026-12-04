/**
 * Integration Unit Tests: Circuit Breaker Probe Cleanup on Cancellation & Unexpected Errors.
 * Uses real ThresholdCircuitBreaker state and claim/release probe helpers with mocked repo/executor.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { processDelivery } from '../../../src/services/delivery/dispatcher.js';
import deliveryRepository from '../../../src/repositories/jdbc/deliveryRepository.js';
import * as endpointRepo from '../../../src/repositories/jdbc/endpointRepository.js';
import attemptExecutor from '../../../src/services/delivery/attemptExecutor.js';
import { handleOutcome } from '../../../src/services/delivery/outcomeHandler.js';
import { tryAcquire } from '../../../src/services/resilience/tokenBucketRateLimiter.js';
import {
  shouldAttempt,
  clear as clearCircuitBreaker,
} from '../../../src/services/resilience/thresholdCircuitBreaker.js';
import { circuitState } from '../../../src/domain/circuitState.js';
import { deliveryState } from '../../../src/domain/deliveryState.js';

vi.mock('../../../src/repositories/jdbc/deliveryRepository.js', () => ({
  default: {
    releaseLease: vi.fn(),
  },
}));

vi.mock('../../../src/repositories/jdbc/endpointRepository.js', () => ({
  findDueEndpoints: vi.fn(),
  claimCircuitProbe: vi.fn(),
  releaseCircuitProbe: vi.fn(),
}));

vi.mock('../../../src/services/delivery/attemptExecutor.js', () => ({
  default: {
    execute: vi.fn(),
  },
}));

vi.mock('../../../src/services/delivery/outcomeHandler.js', () => ({
  handleOutcome: vi.fn(),
}));

vi.mock('../../../src/services/resilience/tokenBucketRateLimiter.js', () => ({
  tryAcquire: vi.fn(),
}));

describe('Circuit Probe Cleanup on Cancellation and Unexpected Errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCircuitBreaker();
    deliveryRepository.releaseLease.mockResolvedValue({ id: 'd1', state: deliveryState.RETRYING });
    endpointRepo.releaseCircuitProbe.mockResolvedValue({ id: 'ep-1', circuitState: circuitState.OPEN });
  });

  afterEach(() => {
    clearCircuitBreaker();
  });

  it('releases both local and DB probe locks when rate limiter cancels a recovery probe', async () => {
    const expiredOpenEndpoint = {
      id: 'ep-probe-cancel',
      rateLimitRps: 10,
      circuitState: circuitState.OPEN,
      circuitUntil: new Date(Date.now() - 1000).toISOString(),
      consecutiveFailures: 5,
    };
    const claimedHalfOpenEndpoint = {
      ...expiredOpenEndpoint,
      circuitState: circuitState.HALF_OPEN,
      circuitUntil: new Date(Date.now() + 30000).toISOString(),
    };

    endpointRepo.claimCircuitProbe.mockResolvedValue(claimedHalfOpenEndpoint);
    tryAcquire.mockResolvedValue(false); // cancelled due to rate limit

    await processDelivery(
      { id: 'del-1', endpointId: expiredOpenEndpoint.id, attemptCount: 1 },
      expiredOpenEndpoint
    );

    expect(endpointRepo.claimCircuitProbe).toHaveBeenCalledTimes(1);
    expect(attemptExecutor.execute).not.toHaveBeenCalled();
    expect(endpointRepo.releaseCircuitProbe).toHaveBeenCalledWith(
      expiredOpenEndpoint.id,
      claimedHalfOpenEndpoint.circuitUntil,
      expect.any(String)
    );

    // Local probe lock must now be free for the next attempt
    expect(await shouldAttempt(expiredOpenEndpoint.id, expiredOpenEndpoint, Date.now())).toBe(true);
  });

  it('releases both local and DB probe locks when attemptExecutor throws an unexpected error', async () => {
    const expiredOpenEndpoint = {
      id: 'ep-probe-error',
      rateLimitRps: 10,
      circuitState: circuitState.OPEN,
      circuitUntil: new Date(Date.now() - 1000).toISOString(),
      consecutiveFailures: 5,
    };
    const claimedHalfOpenEndpoint = {
      ...expiredOpenEndpoint,
      circuitState: circuitState.HALF_OPEN,
      circuitUntil: new Date(Date.now() + 30000).toISOString(),
    };

    endpointRepo.claimCircuitProbe.mockResolvedValue(claimedHalfOpenEndpoint);
    tryAcquire.mockResolvedValue(true);
    attemptExecutor.execute.mockRejectedValue(new Error('Unexpected ECONNRESET'));

    await processDelivery(
      { id: 'del-2', endpointId: expiredOpenEndpoint.id, attemptCount: 1 },
      expiredOpenEndpoint
    );

    expect(handleOutcome).not.toHaveBeenCalled();
    expect(endpointRepo.releaseCircuitProbe).toHaveBeenCalledWith(
      expiredOpenEndpoint.id,
      claimedHalfOpenEndpoint.circuitUntil,
      expect.any(String)
    );

    // Local probe lock must also be released
    expect(await shouldAttempt(expiredOpenEndpoint.id, expiredOpenEndpoint, Date.now())).toBe(true);
  });
});
