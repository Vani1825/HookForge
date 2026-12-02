/**
 * Unit tests for PostgreSQL configuration builder and pool lifecycle guards.
 */

import { describe, it, expect, vi } from 'vitest';
import { buildPoolConfig } from '../src/config/database.js';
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
