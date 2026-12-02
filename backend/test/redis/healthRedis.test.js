/**
 * Tests for health check endpoint Redis observability.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import healthRouter, { deriveOverallHealthStatus } from '../../src/routes/health.js';
import pool from '../../src/config/database.js';
import * as redisModule from '../../src/config/redis.js';
import * as dispatcherModule from '../../src/services/delivery/dispatcher.js';

vi.mock('../../src/config/database.js', () => ({
  default: {
    query: vi.fn(),
  },
}));

describe('Health Check Redis & Dependency Observability', () => {
  let app;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(dispatcherModule, 'getWorkerStatus').mockReturnValue({
      status: 'up',
      isRunning: true,
      isStale: false,
      staleWorkersCount: 0,
      activeWorkers: 50,
      currentlyProcessing: 0,
      concurrencyLimit: 50,
      availableSlots: 50,
      lastHeartbeat: new Date().toISOString(),
      heartbeatAgeMs: 100,
      startedAt: new Date().toISOString(),
      uptimeSeconds: 60,
      totalProcessed: 10,
      successfulJobs: 10,
      failedJobs: 0,
    });
    app = express();
    app.use('/health', healthRouter);
  });

  it('reports database up and redis up when all dependencies are healthy', async () => {
    pool.query.mockResolvedValue({ rows: [{ now: new Date() }] });
    vi.spyOn(redisModule, 'isRedisHealthy').mockResolvedValue({
      status: 'up',
      latencyMs: 2,
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('up');
    expect(res.body.checks.database.status).toBe('up');
    expect(res.body.checks.worker.status).toBe('up');
    expect(res.body.checks.worker.isRunning).toBe(true);
    expect(res.body.checks.redis.status).toBe('up');
    expect(res.body.checks.redis.latencyMs).toBe(2);
  });

  it('keeps overall status up when optional redis is intentionally disabled', async () => {
    pool.query.mockResolvedValue({ rows: [{ now: new Date() }] });
    vi.spyOn(redisModule, 'isRedisHealthy').mockResolvedValue({
      status: 'disabled',
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('up');
    expect(res.body.checks.database.status).toBe('up');
    expect(res.body.checks.redis.status).toBe('disabled');
  });

  it('returns degraded status when configured redis is down while database and worker remain up', async () => {
    pool.query.mockResolvedValue({ rows: [{ now: new Date() }] });
    vi.spyOn(redisModule, 'isRedisHealthy').mockResolvedValue({
      status: 'down',
      error: 'ECONNREFUSED 127.0.0.1:6379',
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.database.status).toBe('up');
    expect(res.body.checks.redis.status).toBe('down');
    expect(res.body.checks.redis.error).toContain('ECONNREFUSED');
  });

  it('returns degraded status when worker dispatcher is stopped', async () => {
    pool.query.mockResolvedValue({ rows: [{ now: new Date() }] });
    vi.spyOn(redisModule, 'isRedisHealthy').mockResolvedValue({
      status: 'up',
      latencyMs: 1,
    });
    vi.spyOn(dispatcherModule, 'getWorkerStatus').mockReturnValue({
      status: 'down',
      isRunning: false,
      isStale: false,
      staleWorkersCount: 0,
      activeWorkers: 0,
      currentlyProcessing: 0,
      lastHeartbeat: null,
      uptimeSeconds: 0,
      successfulJobs: 0,
      failedJobs: 0,
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.database.status).toBe('up');
    expect(res.body.checks.worker.status).toBe('down');
    expect(res.body.checks.worker.isRunning).toBe(false);
  });

  it('returns degraded status when running worker has stale heartbeat or stale leases', async () => {
    pool.query.mockResolvedValue({ rows: [{ now: new Date() }] });
    vi.spyOn(redisModule, 'isRedisHealthy').mockResolvedValue({
      status: 'disabled',
    });
    vi.spyOn(dispatcherModule, 'getWorkerStatus').mockReturnValue({
      status: 'degraded',
      isRunning: true,
      isStale: true,
      staleWorkersCount: 1,
      activeWorkers: 50,
      currentlyProcessing: 1,
      lastHeartbeat: new Date(Date.now() - 60000).toISOString(),
      uptimeSeconds: 120,
      successfulJobs: 5,
      failedJobs: 1,
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.worker.status).toBe('degraded');
    expect(res.body.checks.worker.isStale).toBe(true);
    expect(res.body.checks.worker.staleWorkersCount).toBe(1);
  });

  it('returns 503 down when database query returns no rows', async () => {
    pool.query.mockResolvedValue({ rows: [] });
    vi.spyOn(redisModule, 'isRedisHealthy').mockResolvedValue({
      status: 'up',
      latencyMs: 1,
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('down');
    expect(res.body.checks.database.status).toBe('down');
    expect(res.body.checks.worker.status).toBe('down');
    expect(res.body.checks.redis.status).toBe('up');
  });

  it('returns 503 when primary database query rejects and preserves redis status', async () => {
    pool.query.mockRejectedValue(new Error('PostgreSQL connection terminated'));
    vi.spyOn(redisModule, 'isRedisHealthy').mockResolvedValue({
      status: 'up',
      latencyMs: 1,
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('down');
    expect(res.body.checks.database.status).toBe('down');
    expect(res.body.checks.redis).toBeDefined();
    expect(res.body.checks.redis.status).toBe('up');
  });

  it('deriveOverallHealthStatus handles all dependency combinations consistently', () => {
    expect(deriveOverallHealthStatus({ databaseStatus: 'up', workerStatus: 'up', redisStatus: 'up' })).toBe('up');
    expect(deriveOverallHealthStatus({ databaseStatus: 'up', workerStatus: 'up', redisStatus: 'disabled' })).toBe('up');
    expect(deriveOverallHealthStatus({ databaseStatus: 'up', workerStatus: 'up', redisStatus: 'down' })).toBe('degraded');
    expect(deriveOverallHealthStatus({ databaseStatus: 'up', workerStatus: 'degraded', redisStatus: 'up' })).toBe('degraded');
    expect(deriveOverallHealthStatus({ databaseStatus: 'up', workerStatus: 'down', redisStatus: 'disabled' })).toBe('degraded');
    expect(deriveOverallHealthStatus({ databaseStatus: 'down', workerStatus: 'up', redisStatus: 'up' })).toBe('down');
  });
});
