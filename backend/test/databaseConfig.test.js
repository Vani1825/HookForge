/**
 * Unit tests for PostgreSQL configuration builder and pool lifecycle guards.
 */

import { describe, it, expect, vi } from 'vitest';
import { buildPoolConfig } from '../src/config/database.js';
import { loadConfig, parseServiceRole } from '../src/config/index.js';
import { sortAndValidateMigrationFiles } from '../scripts/migrate.js';
import { assertIsolatedTestDatabase, resolveTestDbEnv } from './setup/testDbEnv.js';

describe('Database Pool Configuration (buildPoolConfig)', () => {
  it('prefers connectionString when url is provided and preserves SSL & pool limits', () => {
    const cfg = buildPoolConfig({
      url: 'postgresql://appuser:strongpass@pg.internal:5432/hookforge',
      host: 'ignored',
      port: 5434,
      database: 'ignored',
      user: 'ignored',
      password: 'ignored',
      poolMax: 25,
      ssl: { rejectUnauthorized: true },
    });

    expect(cfg.connectionString).toBe('postgresql://appuser:strongpass@pg.internal:5432/hookforge');
    expect(cfg.max).toBe(25);
    expect(cfg.ssl).toEqual({ rejectUnauthorized: true });
    expect(cfg.idleTimeoutMillis).toBe(30000);
    expect(cfg.connectionTimeoutMillis).toBe(10000);
    expect(cfg.host).toBeUndefined();
  });

  it('uses discrete connection parameters when url is empty', () => {
    const cfg = buildPoolConfig({
      url: '',
      host: 'postgres',
      port: 5432,
      database: 'webhooks',
      user: 'webhooks',
      password: 'dev-password',
      poolMax: 15,
      ssl: false,
    });

    expect(cfg.connectionString).toBeUndefined();
    expect(cfg.host).toBe('postgres');
    expect(cfg.port).toBe(5432);
    expect(cfg.database).toBe('webhooks');
    expect(cfg.user).toBe('webhooks');
    expect(cfg.password).toBe('dev-password');
    expect(cfg.max).toBe(15);
    expect(cfg.ssl).toBeUndefined();
  });
});

describe('Test Database Isolation Env (resolveTestDbEnv)', () => {
  it('defaults to webhooks_test when no database name or url is set', () => {
    expect(resolveTestDbEnv({})).toEqual({ DATABASE_NAME: 'webhooks_test' });
  });

  it('redirects dev database name "webhooks" to webhooks_test', () => {
    expect(resolveTestDbEnv({ DATABASE_NAME: 'webhooks' })).toEqual({
      DATABASE_NAME: 'webhooks_test',
    });
  });

  it('redirects DATABASE_URL pointing at /webhooks to webhooks_test', () => {
    expect(
      resolveTestDbEnv({ DATABASE_URL: 'postgresql://webhooks:pass@localhost:5434/webhooks' })
    ).toEqual({
      DATABASE_URL: 'postgresql://webhooks:pass@localhost:5434/webhooks_test',
      DATABASE_NAME: 'webhooks_test',
    });
  });

  it('preserves explicit non-dev test database URL and TEST_DATABASE_URL/TEST_DATABASE_NAME overrides', () => {
    expect(
      resolveTestDbEnv({
        DATABASE_URL: 'postgresql://webhooks:webhooks@localhost:5432/webhooks_test',
        DATABASE_NAME: 'webhooks_test',
      })
    ).toEqual({ DATABASE_NAME: 'webhooks_test' });

    expect(
      resolveTestDbEnv({
        DATABASE_URL: 'postgresql://webhooks:pass@localhost:5434/webhooks',
        TEST_DATABASE_URL: 'postgresql://webhooks:pass@localhost:5434/custom_test',
      })
    ).toEqual({
      DATABASE_URL: 'postgresql://webhooks:pass@localhost:5434/custom_test',
      DATABASE_NAME: 'custom_test',
    });

    expect(
      resolveTestDbEnv({
        DATABASE_URL: 'postgresql://webhooks:pass@localhost:5434/webhooks_test',
        TEST_DATABASE_NAME: 'custom_suite_db',
      })
    ).toEqual({
      DATABASE_URL: 'postgresql://webhooks:pass@localhost:5434/custom_suite_db',
      DATABASE_NAME: 'custom_suite_db',
    });
  });

  it('refuses TEST_DATABASE_URL or TEST_DATABASE_NAME targeting dev database "webhooks"', () => {
    expect(() =>
      resolveTestDbEnv({ TEST_DATABASE_NAME: 'webhooks' })
    ).toThrow('Refusing to target development database "webhooks"');
    expect(() =>
      resolveTestDbEnv({ TEST_DATABASE_URL: 'postgresql://webhooks:pass@localhost:5434/webhooks' })
    ).toThrow('Refusing to target development database "webhooks"');
  });

  it('assertIsolatedTestDatabase rejects "webhooks" and returns isolated test DB name', async () => {
    await expect(
      assertIsolatedTestDatabase(vi.fn().mockResolvedValue({ rows: [{ db: 'webhooks' }] }))
    ).rejects.toThrow('Refusing destructive test operation against database "webhooks"');

    await expect(
      assertIsolatedTestDatabase(vi.fn().mockResolvedValue({ rows: [{ db: 'webhooks_test' }] }))
    ).resolves.toBe('webhooks_test');
  });
});

describe('Phase 9 Pool Timeouts, Service Role & Migration Guard', () => {
  it('configures statement_timeout, query_timeout, and application_name in buildPoolConfig', () => {
    const cfg = buildPoolConfig({
      url: 'postgresql://appuser:strongpass@pg.internal:5432/hookforge',
      poolMax: 20,
      statementTimeoutMs: 12000,
      queryTimeoutMs: 18000,
      applicationName: 'hookforge-worker',
      ssl: false,
    });
    expect(cfg.statement_timeout).toBe(12000);
    expect(cfg.query_timeout).toBe(18000);
    expect(cfg.application_name).toBe('hookforge-worker');
  });

  it('validates SERVICE_ROLE values strictly', () => {
    expect(parseServiceRole(undefined)).toBe('all');
    expect(parseServiceRole('api')).toBe('api');
    expect(parseServiceRole('WORKER')).toBe('worker');
    expect(() => parseServiceRole('scheduler')).toThrow('SERVICE_ROLE must be one of');
  });

  it('sorts V10+ migrations numerically after V9 while preserving legacy V9 pair and rejecting duplicate V10+', () => {
    const sorted = sortAndValidateMigrationFiles([
      'V10__indexes.sql',
      'V2__encrypted.sql',
      'V9__rbac.sql',
      'V1__init.sql',
      'V9__endpoint_rotation.sql',
      'V11__future.sql',
    ]);
    expect(sorted).toEqual([
      'V1__init.sql',
      'V2__encrypted.sql',
      'V9__endpoint_rotation.sql',
      'V9__rbac.sql',
      'V10__indexes.sql',
      'V11__future.sql',
    ]);

    expect(() =>
      sortAndValidateMigrationFiles(['V10__a.sql', 'V10__b.sql'])
    ).toThrow('Duplicate migration version prefix V10 detected');
  });

  it('rejects SSRF_ALLOW_TEST_HOSTS in production mode', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://appuser:StrongProdPass99@pg.internal:5432/hookforge',
        REDIS_ENABLED: 'true',
        REDIS_HOST: 'redis.internal',
        REDIS_PASSWORD: 'StrongRedisPass99',
        WEBHOOK_SECRET_ENCRYPTION_KEY: 'xtjJgOfow8xiWAGfiGe6t0aS9tD2ml8WQyA+524ki7A=',
        ALLOWED_ORIGINS: 'https://app.hookforge.example',
        SSRF_ALLOW_TEST_HOSTS: 'mock-receiver',
      })
    ).toThrow('SSRF_ALLOW_TEST_HOSTS must not be enabled in production');
  });
});
