/**
 * Tests for Redis configuration, connection lifecycle, and health probing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  calculateRetryDelay,
  sanitizeRedisOptions,
  initRedis,
  isRedisHealthy,
  closeRedis,
  getRedisClient,
  setRedisClientForTesting,
} from '../../src/config/redis.js';
import config from '../../src/config/index.js';

describe('Redis Configuration & Lifecycle', () => {
  beforeEach(() => {
    setRedisClientForTesting(null);
  });

  afterEach(async () => {
    await closeRedis();
  });

  describe('calculateRetryDelay', () => {
    it('uses exponential backoff with jitter capped at reconnectMaxDelayMs', () => {
      // With randomFn=1.0 -> full upper envelope of equal jitter (exact exponential cap)
      expect(calculateRetryDelay(1, { baseDelayMs: 150, maxDelayMs: 30000, randomFn: () => 1 })).toBe(150);
      expect(calculateRetryDelay(2, { baseDelayMs: 150, maxDelayMs: 30000, randomFn: () => 1 })).toBe(300);
      expect(calculateRetryDelay(5, { baseDelayMs: 150, maxDelayMs: 30000, randomFn: () => 1 })).toBe(2400);
      expect(calculateRetryDelay(10, { baseDelayMs: 150, maxDelayMs: 30000, randomFn: () => 1 })).toBe(30000);

      // Equal jitter floor at 0.5x (clamped >= 50ms)
      expect(calculateRetryDelay(5, { baseDelayMs: 150, maxDelayMs: 30000, randomFn: () => 0 })).toBe(1200);
    });

    it('keeps recovering during extended outages without stopping at 10 attempts, but stops on shutdown', () => {
      const attempt11 = calculateRetryDelay(11, { baseDelayMs: 150, maxDelayMs: 30000 });
      const attempt100 = calculateRetryDelay(100, { baseDelayMs: 150, maxDelayMs: 30000 });
      expect(attempt11).toBeGreaterThanOrEqual(15000);
      expect(attempt11).toBeLessThanOrEqual(30000);
      expect(attempt100).toBeGreaterThanOrEqual(15000);
      expect(attempt100).toBeLessThanOrEqual(30000);

      expect(calculateRetryDelay(1, { closed: true })).toBeNull();
    });
  });

  describe('sanitizeRedisOptions', () => {
    it('redacts password from options', () => {
      const opts = { host: 'redis.internal', port: 6379, password: 'superSecretPassword123' };
      const sanitized = sanitizeRedisOptions(opts);
      expect(sanitized.password).toBe('[REDACTED]');
      expect(sanitized.host).toBe('redis.internal');
    });

    it('redacts credentials from connection url', () => {
      const opts = { url: 'redis://default:myPassword123@redis.prod:6379/0' };
      const sanitized = sanitizeRedisOptions(opts);
      expect(sanitized.url).toContain('[REDACTED]@[REDACTED]');
      expect(sanitized.url).not.toContain('myPassword123');
    });

    it('redacts password-only redis URLs and error messages without leaking secrets', async () => {
      const { sanitizeRedisErrorMessage } = await import('../../src/config/redis.js');
      const opts = { url: 'redis://:secretOnlyPass@redis.prod:6379/0' };
      const sanitized = sanitizeRedisOptions(opts);
      expect(sanitized.url).not.toContain('secretOnlyPass');

      const safeErr = sanitizeRedisErrorMessage(
        'Failed connecting to rediss://:secretOnlyPass@redis.prod:6379 with password=topSecret'
      );
      expect(safeErr).not.toContain('secretOnlyPass');
      expect(safeErr).not.toContain('topSecret');
      expect(safeErr).toContain('rediss://[REDACTED]@');
      expect(safeErr).toContain('password=[REDACTED]');
    });
  });

  describe('isRedisHealthy', () => {
    it('reports disabled when Redis is disabled in config', async () => {
      const originalEnabled = config.redis.enabled;
      config.redis.enabled = false;
      try {
        const health = await isRedisHealthy();
        expect(health.status).toBe('disabled');
      } finally {
        config.redis.enabled = originalEnabled;
      }
    });

    it('reports up with latency when ping succeeds', async () => {
      const originalEnabled = config.redis.enabled;
      config.redis.enabled = true;
      try {
        const mockClient = {
          status: 'ready',
          ping: vi.fn().mockResolvedValue('PONG'),
          quit: vi.fn().mockResolvedValue('OK'),
          disconnect: vi.fn(),
        };
        setRedisClientForTesting(mockClient);

        const health = await isRedisHealthy();
        expect(health.status).toBe('up');
        expect(health.latencyMs).toBeGreaterThanOrEqual(0);
      } finally {
        config.redis.enabled = originalEnabled;
      }
    });

    it('reports down with error when ping fails', async () => {
      const originalEnabled = config.redis.enabled;
      config.redis.enabled = true;
      try {
        const mockClient = {
          status: 'ready',
          ping: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
          quit: vi.fn().mockResolvedValue('OK'),
          disconnect: vi.fn(),
        };
        setRedisClientForTesting(mockClient);

        const health = await isRedisHealthy();
        expect(health.status).toBe('down');
        expect(health.error).toContain('ECONNREFUSED');
      } finally {
        config.redis.enabled = originalEnabled;
      }
    });
  });

  describe('initRedis', () => {
    it('returns false when Redis is disabled', async () => {
      const originalEnabled = config.redis.enabled;
      config.redis.enabled = false;
      try {
        const result = await initRedis();
        expect(result).toBe(false);
      } finally {
        config.redis.enabled = originalEnabled;
      }
    });

    it('connects and returns true when ping succeeds', async () => {
      const originalEnabled = config.redis.enabled;
      config.redis.enabled = true;
      try {
        const mockClient = {
          status: 'wait',
          connect: vi.fn().mockResolvedValue(undefined),
          ping: vi.fn().mockResolvedValue('PONG'),
          quit: vi.fn().mockResolvedValue('OK'),
          disconnect: vi.fn(),
        };
        setRedisClientForTesting(mockClient);

        const result = await initRedis();
        expect(result).toBe(true);
        expect(mockClient.connect).toHaveBeenCalled();
        expect(mockClient.ping).toHaveBeenCalled();
      } finally {
        config.redis.enabled = originalEnabled;
      }
    });

    it('gracefully returns false on connection error outside production', async () => {
      const originalEnabled = config.redis.enabled;
      const originalNodeEnv = config.nodeEnv;
      config.redis.enabled = true;
      config.nodeEnv = 'development';
      try {
        const mockClient = {
          status: 'wait',
          connect: vi.fn().mockRejectedValue(new Error('Connection timed out')),
          ping: vi.fn(),
          quit: vi.fn().mockResolvedValue('OK'),
          disconnect: vi.fn(),
        };
        setRedisClientForTesting(mockClient);

        const result = await initRedis();
        expect(result).toBe(false);
      } finally {
        config.redis.enabled = originalEnabled;
        config.nodeEnv = originalNodeEnv;
      }
    });

    it('fails startup when configured Redis is unavailable in production', async () => {
      const originalEnabled = config.redis.enabled;
      const originalNodeEnv = config.nodeEnv;
      config.redis.enabled = true;
      config.nodeEnv = 'production';
      setRedisClientForTesting({
        status: 'wait',
        connect: vi.fn().mockRejectedValue(new Error('Connection timed out')),
        ping: vi.fn(),
        disconnect: vi.fn(),
      });

      try {
        await expect(initRedis()).rejects.toThrow('Redis is required but unavailable in production');
      } finally {
        config.redis.enabled = originalEnabled;
        config.nodeEnv = originalNodeEnv;
      }
    });
  });

  describe('closeRedis', () => {
    it('disconnects and clears client on shutdown', async () => {
      const mockClient = {
        status: 'ready',
        quit: vi.fn().mockResolvedValue('OK'),
        disconnect: vi.fn(),
      };
      setRedisClientForTesting(mockClient);

      await closeRedis();
      expect(mockClient.quit).toHaveBeenCalled();
      expect(getRedisClient()).toBeNull();
    });
  });
});
