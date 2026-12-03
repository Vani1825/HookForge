/**
 * Tests for health endpoint (requires running isolated PostgreSQL test database).
 * Excluded from unit test runs (`npm run test:unit`); executed via `npm run test:integration`.
 */

import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import config from '../src/config/index.js';
import { query } from '../src/config/database.js';
import { assertIsolatedTestDatabase } from './setup/testDbEnv.js';

describe('Health Endpoint', () => {
  it('should return 200 and health status connected to isolated test database', async () => {
    const activeDb = await assertIsolatedTestDatabase(query);
    expect(activeDb).toBe(config.database.database);
    expect(activeDb).not.toBe('webhooks');

    const response = await request(app).get('/health');

    expect(response.status).toBe(response.body.status === 'up' ? 200 : 503);
    expect(['up', 'degraded', 'down']).toContain(response.body.status);
    expect(response.body.timestamp).toBeDefined();
    expect(response.body.checks).toBeDefined();
    expect(response.body.checks.database).toBeDefined();
    expect(response.body.checks.database.status).toBe('up');
  });

  it('should return 404 for unknown paths', async () => {
    const response = await request(app).get('/unknown');
    expect(response.status).toBe(404);
    expect(response.body.error).toBeDefined();
    expect(response.body.error.type).toBe('not_found');
  });
});
