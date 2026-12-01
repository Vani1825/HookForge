/**
 * Unit tests for PostgreSQL configuration builder and pool lifecycle guards.
 */

import { describe, it, expect } from 'vitest';
import { buildPoolConfig } from '../src/config/database.js';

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
