/**
 * Tests for configuration loader and strict environment validation
 */

import crypto from 'crypto';
import { describe, it, expect } from 'vitest';
import config, {
  loadConfig,
  parseBoolean,
  parseDatabaseSsl,
  parseDuration,
  parseNodeEnv,
  parsePort,
  parsePositiveSafeInt,
} from '../src/config/index.js';

const STRONG_KEY_B64 = crypto.randomBytes(32).toString('base64');

function validProductionEnv(overrides = {}) {
  return {
    NODE_ENV: 'production',
    PORT: '8080',
    DATABASE_HOST: 'db.internal',
    DATABASE_PORT: '5432',
    DATABASE_USER: 'hookforge_app',
    DATABASE_PASSWORD: 'StrongProdDbPassword!987',
    DATABASE_NAME: 'hookforge_prod',
    REDIS_ENABLED: 'true',
    REDIS_HOST: 'redis.internal',
    REDIS_PORT: '6379',
    REDIS_PASSWORD: 'StrongProdRedisPassword!987',
    WEBHOOK_SECRET_ENCRYPTION_KEY: STRONG_KEY_B64,
    ALLOWED_ORIGINS: 'https://app.hookforge.example',
    ...overrides,
  };
}

describe('Configuration', () => {
  it('should have valid server configuration', () => {
    expect(config.port).toBeGreaterThan(0);
    expect(config.port).toBeLessThan(65536);
    expect(config.nodeEnv).toBeDefined();
  });

  it('should have valid database configuration', () => {
    expect(config.database.host).toBeDefined();
    expect(config.database.port).toBeGreaterThan(0);
    expect(config.database.user).toBeDefined();
    expect(config.database.database).toBeDefined();
    expect(config.database.poolMax).toBeGreaterThan(0);
  });

  it('should have valid retry configuration', () => {
    expect(config.retry.maxAttempts).toBeGreaterThanOrEqual(1);
    expect(config.retry.baseDelayMs).toBeGreaterThanOrEqual(0);
    expect(config.retry.maxDelayMs).toBeGreaterThanOrEqual(0);
    expect(config.retry.maxDelayMs).toBeGreaterThanOrEqual(config.retry.baseDelayMs);
  });

  it('should have valid dispatcher configuration', () => {
    expect(config.dispatcher.batchSize).toBeGreaterThanOrEqual(1);
    expect(config.dispatcher.workerConcurrency).toBeGreaterThanOrEqual(1);
    expect(config.dispatcher.pollIntervalMs).toBeGreaterThan(0);
    expect(config.dispatcher.leaseMarginMs).toBeGreaterThan(0);
    expect(config.dispatcher.reaperIntervalMs).toBeGreaterThan(0);
  });

  it('should have valid circuit breaker configuration', () => {
    expect(config.circuit.failureThreshold).toBeGreaterThanOrEqual(1);
    expect(config.circuit.openDurationMs).toBeGreaterThan(0);
  });

  it('should have valid HTTP configuration', () => {
    expect(config.http.connectTimeoutMs).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.http.connectTimeoutMs)).toBe(true);
    expect(config.http.readTimeoutMs).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.http.readTimeoutMs)).toBe(true);
    expect(config.http.maxResponseBytes).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.http.maxResponseBytes)).toBe(true);
  });

  it('should have valid ingest configuration', () => {
    expect(config.ingest.maxPayloadBytes).toBeGreaterThan(0);
    expect(Number.isInteger(config.ingest.maxPayloadBytes)).toBe(true);
    expect(Number.isSafeInteger(config.ingest.maxPayloadBytes)).toBe(true);
  });

  it('should have valid CORS configuration', () => {
    expect(config.cors).toBeDefined();
    expect(Array.isArray(config.cors.allowedOrigins)).toBe(true);
  });

  it('should have valid rate limit configuration', () => {
    expect(config.rateLimit).toBeDefined();

    // authFail
    expect(config.rateLimit.authFail.limit).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.rateLimit.authFail.limit)).toBe(true);
    expect(config.rateLimit.authFail.windowMs).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.rateLimit.authFail.windowMs)).toBe(true);

    // tenant
    expect(config.rateLimit.tenant.limit).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.rateLimit.tenant.limit)).toBe(true);
    expect(config.rateLimit.tenant.windowMs).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.rateLimit.tenant.windowMs)).toBe(true);

    // health
    expect(config.rateLimit.health.limit).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.rateLimit.health.limit)).toBe(true);
    expect(config.rateLimit.health.windowMs).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.rateLimit.health.windowMs)).toBe(true);
  });

  it('should have valid trust proxy configuration', () => {
    expect(config.trustProxy !== undefined).toBe(true);
  });

  it('should have valid auth cache configuration', () => {
    expect(config.authCache).toBeDefined();
    expect(typeof config.authCache.enabled).toBe('boolean');
    expect(config.authCache.ttlMs).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.authCache.ttlMs)).toBe(true);
    expect(config.authCache.maxEntries).toBeGreaterThan(0);
    expect(Number.isSafeInteger(config.authCache.maxEntries)).toBe(true);
  });
});

describe('Strict Configuration Parsers & Production Validation', () => {
  it('parses ports strictly and rejects invalid or out-of-range values', () => {
    expect(parsePort('8080', 3000, 'PORT')).toBe(8080);
    expect(parsePort(undefined, 3000, 'PORT')).toBe(3000);
    expect(() => parsePort('abc', 3000, 'PORT')).toThrow(/PORT/);
    expect(() => parsePort('0', 3000, 'PORT')).toThrow(/PORT/);
    expect(() => parsePort('70000', 3000, 'PORT')).toThrow(/PORT/);
    expect(() => parsePort('80.5', 3000, 'PORT')).toThrow(/PORT/);
  });

  it('parses booleans strictly without silent fallback on garbage strings', () => {
    expect(parseBoolean('true', false, 'FLAG')).toBe(true);
    expect(parseBoolean('1', false, 'FLAG')).toBe(true);
    expect(parseBoolean('false', true, 'FLAG')).toBe(false);
    expect(parseBoolean('0', true, 'FLAG')).toBe(false);
    expect(parseBoolean(undefined, true, 'FLAG')).toBe(true);
    expect(() => parseBoolean('maybe', false, 'FLAG')).toThrow(/boolean/);
  });

  it('parses enums, integers, durations, and SSL modes strictly', () => {
    expect(parseNodeEnv('PRODUCTION')).toBe('production');
    expect(() => parseNodeEnv('producton')).toThrow(/NODE_ENV/);
    expect(() => parsePositiveSafeInt('not-a-num', 10, 'POOL')).toThrow(/POOL/);
    expect(() => parseDuration('invalid', { varName: 'RETRY' })).toThrow(/RETRY/);
    expect(() => parseDuration('0s', { allowZero: false, varName: 'POLL' })).toThrow(/POLL/);
    expect(parseDuration('0s', { allowZero: true, varName: 'BASE' })).toBe(0);
    expect(parseDatabaseSsl('require')).toEqual({ rejectUnauthorized: true });
    expect(parseDatabaseSsl('no-verify')).toEqual({ rejectUnauthorized: false });
    expect(parseDatabaseSsl('false')).toBe(false);
    expect(() => parseDatabaseSsl('invalid-ssl')).toThrow(/DATABASE_SSL/);
  });

  it('accepts a valid hardened production environment', () => {
    const prodCfg = loadConfig(validProductionEnv());
    expect(prodCfg.nodeEnv).toBe('production');
    expect(prodCfg.ssrf.allowLocal).toBe(false);
    expect(prodCfg.cors.allowedOrigins).toEqual(['https://app.hookforge.example']);
  });

  it('rejects missing, placeholder, committed-test, or zero-entropy encryption keys in production', () => {
    expect(() =>
      loadConfig(validProductionEnv({ WEBHOOK_SECRET_ENCRYPTION_KEY: '' }))
    ).toThrow(/WEBHOOK_SECRET_ENCRYPTION_KEY/);

    expect(() =>
      loadConfig(
        validProductionEnv({
          WEBHOOK_SECRET_ENCRYPTION_KEY: 'your-32-byte-base64-encryption-key-here',
        })
      )
    ).toThrow(/WEBHOOK_SECRET_ENCRYPTION_KEY/);

    expect(() =>
      loadConfig(
        validProductionEnv({
          WEBHOOK_SECRET_ENCRYPTION_KEY: 'xtjJgOfow8xiWAGfiGe6t0aS9tD2ml8WQyA+524ki7A=',
        })
      )
    ).toThrow(/committed test key/);

    expect(() =>
      loadConfig(
        validProductionEnv({
          WEBHOOK_SECRET_ENCRYPTION_KEY: Buffer.alloc(32, 0).toString('base64'),
        })
      )
    ).toThrow(/insufficient entropy/);
  });

  it('rejects missing or weak database credentials in production', () => {
    expect(() =>
      loadConfig(validProductionEnv({ DATABASE_PASSWORD: '' }))
    ).toThrow(/DATABASE_PASSWORD/);

    expect(() =>
      loadConfig(validProductionEnv({ DATABASE_PASSWORD: 'webhooks' }))
    ).toThrow(/weak or default/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://webhooks:webhooks@db.internal:5432/hookforge',
        REDIS_ENABLED: 'false',
        WEBHOOK_SECRET_ENCRYPTION_KEY: STRONG_KEY_B64,
      })
    ).toThrow(/weak or default/);
  });

  it('rejects missing or weak Redis password when Redis is enabled in production', () => {
    expect(() =>
      loadConfig(validProductionEnv({ REDIS_PASSWORD: '' }))
    ).toThrow(/REDIS_PASSWORD/);

    expect(() =>
      loadConfig(validProductionEnv({ REDIS_PASSWORD: 'password' }))
    ).toThrow(/weak or default/);

    expect(() =>
      loadConfig(validProductionEnv({ REDIS_ENABLED: 'false', REDIS_PASSWORD: '' }))
    ).not.toThrow();
  });

  it('requires REDIS_ALLOW_UNAUTHENTICATED=true for unauthenticated production Redis (Render Key Value)', () => {
    expect(() =>
      loadConfig(
        validProductionEnv({
          REDIS_HOST: undefined,
          REDIS_PORT: undefined,
          REDIS_PASSWORD: '',
          REDIS_URL: 'redis://red-d0abc123:6379',
        })
      )
    ).toThrow(/REDIS_PASSWORD/);

    expect(() =>
      loadConfig(
        validProductionEnv({
          REDIS_HOST: undefined,
          REDIS_PORT: undefined,
          REDIS_PASSWORD: '',
          REDIS_URL: 'redis://red-d0abc123:6379',
          REDIS_ALLOW_UNAUTHENTICATED: 'false',
        })
      )
    ).toThrow(/REDIS_PASSWORD/);

    const allowedUrlCfg = loadConfig(
      validProductionEnv({
        REDIS_HOST: undefined,
        REDIS_PORT: undefined,
        REDIS_PASSWORD: '   ',
        REDIS_URL: 'redis://red-d0abc123:6379',
        REDIS_ALLOW_UNAUTHENTICATED: 'true',
      })
    );
    expect(allowedUrlCfg.redis.enabled).toBe(true);
    expect(allowedUrlCfg.redis.allowUnauthenticated).toBe(true);
    expect(allowedUrlCfg.redis.url).toBe('redis://red-d0abc123:6379');
    expect(allowedUrlCfg.redis.password).toBeNull();

    const allowedHostCfg = loadConfig(
      validProductionEnv({
        REDIS_HOST: 'red-d0abc123',
        REDIS_PASSWORD: undefined,
        REDIS_ALLOW_UNAUTHENTICATED: 'true',
      })
    );
    expect(allowedHostCfg.redis.enabled).toBe(true);
    expect(allowedHostCfg.redis.allowUnauthenticated).toBe(true);
    expect(allowedHostCfg.redis.password).toBeNull();

    const authUrlCfg = loadConfig(
      validProductionEnv({
        REDIS_HOST: undefined,
        REDIS_PORT: undefined,
        REDIS_PASSWORD: undefined,
        REDIS_URL: 'redis://default:StrongProdRedisPassword!987@red-d0abc123:6379',
      })
    );
    expect(authUrlCfg.redis.enabled).toBe(true);
    expect(authUrlCfg.redis.allowUnauthenticated).toBe(false);

    expect(() =>
      loadConfig(
        validProductionEnv({
          REDIS_URL: 'redis://red-d0abc123:6379',
          REDIS_PASSWORD: 'password',
          REDIS_ALLOW_UNAUTHENTICATED: 'true',
        })
      )
    ).toThrow(/weak or default/);

    expect(() =>
      loadConfig(
        validProductionEnv({
          REDIS_ALLOW_UNAUTHENTICATED: 'maybe',
        })
      )
    ).toThrow(/REDIS_ALLOW_UNAUTHENTICATED/);
  });

  it('rejects wildcard CORS and SSRF_ALLOW_LOCAL in production', () => {
    expect(() =>
      loadConfig(validProductionEnv({ ALLOWED_ORIGINS: '*' }))
    ).toThrow(/ALLOWED_ORIGINS/);

    expect(() =>
      loadConfig(validProductionEnv({ SSRF_ALLOW_LOCAL: 'true' }))
    ).toThrow(/SSRF_ALLOW_LOCAL/);
  });

  it('rejects malformed WEBHOOK_SECRET_ENCRYPTION_KEY in development if explicitly set', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'development',
        WEBHOOK_SECRET_ENCRYPTION_KEY: 'your-32-byte-base64-encryption-key-here',
      })
    ).toThrow(/Invalid encryption key/);
  });

  it('validates REDIS_URL protocol, ALLOWED_ORIGINS URL format, and REDIS_COMMAND_TIMEOUT_MS', () => {
    expect(() =>
      loadConfig(validProductionEnv({ REDIS_URL: 'http://redis.internal:6379' }))
    ).toThrow(/REDIS_URL/);

    expect(() =>
      loadConfig(validProductionEnv({ ALLOWED_ORIGINS: 'not-a-url' }))
    ).toThrow(/ALLOWED_ORIGINS/);

    const cfg = loadConfig(validProductionEnv({ REDIS_COMMAND_TIMEOUT_MS: '4500' }));
    expect(cfg.redis.commandTimeoutMs).toBe(4500);
  });

  it('validates cross-site cookie settings and normalizes ALLOWED_ORIGINS trailing slashes', () => {
    const defaultCfg = loadConfig(validProductionEnv());
    expect(defaultCfg.cookie.sameSite).toBe('lax');
    expect(defaultCfg.cookie.secure).toBe(true);

    const renderCfg = loadConfig(
      validProductionEnv({
        ALLOWED_ORIGINS: 'https://hookforge-ui.onrender.com/',
        COOKIE_SAME_SITE: 'none',
      })
    );
    expect(renderCfg.cookie.sameSite).toBe('none');
    expect(renderCfg.cookie.secure).toBe(true);
    expect(renderCfg.cors.allowedOrigins).toEqual(['https://hookforge-ui.onrender.com']);

    expect(() =>
      loadConfig(validProductionEnv({ COOKIE_SAME_SITE: 'none', COOKIE_SECURE: 'false' }))
    ).toThrow(/COOKIE_SECURE/);

    expect(() =>
      loadConfig(
        validProductionEnv({
          ALLOWED_ORIGINS: '',
          COOKIE_SAME_SITE: 'none',
        })
      )
    ).toThrow(/ALLOWED_ORIGINS/);

    expect(() =>
      loadConfig(validProductionEnv({ COOKIE_SAME_SITE: 'invalid' }))
    ).toThrow(/COOKIE_SAME_SITE/);
  });
});
