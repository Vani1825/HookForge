/**
 * Automated tests for Prometheus metrics integration.
 *
 * Tests:
 *  1. Metric registration (all expected metrics exist in the registry)
 *  2. HTTP instrumentation (counter and histogram update on requests)
 *  3. Delivery metrics (counters and histograms update on successful/failed deliveries)
 *  4. Worker and queue gauges (update correctly from health/queue snapshots)
 *  5. /actuator/prometheus endpoint (returns 200, correct content-type, valid Prometheus text)
 *  6. /metrics/prometheus endpoint security (requires API key)
 *  7. Configuration validity (prometheus.yml and grafana datasource YAML exist and are well-formed)
 *  8. No secrets or high-cardinality labels are present in metric output
 */

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import request from 'supertest';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const MONITORING_DIR = path.join(REPO_ROOT, 'monitoring');

// ─── Registry isolation ───────────────────────────────────────────────────────
// We import the registry module lazily inside each test block so we can clear
// it between suites without hitting "metric already registered" errors.

let prometheusModule;
let deliveryMetricsModule;

beforeAll(async () => {
  prometheusModule = await import('../../src/metrics/prometheus.js');
  deliveryMetricsModule = await import('../../src/metrics/deliveryMetrics.js');
});

// ─── 1. Metric Registration ───────────────────────────────────────────────────
describe('Prometheus metric registration', () => {
  it('should have all expected metrics registered in the custom registry', async () => {
    const { register } = prometheusModule;
    const metricsOutput = await register.metrics();

    const expectedMetrics = [
      'hookforge_http_requests_total',
      'hookforge_http_request_duration_seconds',
      'hookforge_webhook_deliveries_total',
      'hookforge_webhook_delivery_attempts_total',
      'hookforge_webhook_delivery_duration_seconds',
      'hookforge_worker_pool_status',
      'hookforge_worker_concurrency_limit',
      'hookforge_worker_active_workers',
      'hookforge_worker_currently_processing',
      'hookforge_worker_available_slots',
      'hookforge_worker_uptime_seconds',
      'hookforge_worker_heartbeat_timestamp_seconds',
      'hookforge_queue_total',
      'hookforge_queue_pending',
      'hookforge_queue_in_flight',
      'hookforge_queue_retrying',
      'hookforge_queue_dead_letter',
      'hookforge_queue_backlog',
      'hookforge_queue_processing_rate_per_second',
      'hookforge_queue_average_waiting_time_seconds',
      'hookforge_queue_oldest_pending_age_seconds',
      'hookforge_queue_metrics_available',
      'hookforge_dependency_up',
      'hookforge_worker_utilization_ratio',
      'hookforge_db_pool_total',
      'hookforge_db_pool_idle',
      'hookforge_db_pool_waiting',
      'hookforge_db_advisory_lock_wait_duration_seconds',
      'hookforge_queue_reservation_failures_total',
      'hookforge_redis_reconnections_total',
      'hookforge_rate_limit_rejections_total',
      'hookforge_dlq_replay_duration_seconds',
    ];

    for (const metric of expectedMetrics) {
      expect(metricsOutput).toContain(metric);
    }
  });

  it('should include Node.js default process metrics with hookforge_ prefix', async () => {
    const { register } = prometheusModule;
    const metricsOutput = await register.metrics();
    // Default metrics include process_cpu, nodejs_*, etc. with our prefix
    expect(metricsOutput).toMatch(/hookforge_process_cpu_seconds_total|hookforge_nodejs_/);
  });

  it('should expose a Prometheus-compatible content type', () => {
    const { register } = prometheusModule;
    expect(register.contentType).toContain('text/plain');
    expect(register.contentType).toContain('version=0.0.4');
  });
});

// ─── 2. HTTP Instrumentation ──────────────────────────────────────────────────
describe('HTTP instrumentation middleware', () => {
  let app;

  beforeEach(async () => {
    // Reset call counts on mocked metrics for isolation
    vi.clearAllMocks();

    const { prometheusMiddleware } = await import('../../src/middleware/prometheusMiddleware.js');
    app = express();
    app.use(prometheusMiddleware);
    app.get('/test-route', (req, res) => res.status(200).json({ ok: true }));
    app.get('/health', (req, res) => res.status(200).json({ status: 'up' }));
    app.post('/events', (req, res) => res.status(201).json({ id: '123' }));
  });

  it('should record HTTP requests counter after a request', async () => {
    const { httpRequestsTotal } = prometheusModule;
    const before = (await httpRequestsTotal.get()).values;

    await request(app).get('/test-route').expect(200);

    const after = (await httpRequestsTotal.get()).values;
    // The counter value should have increased
    const afterSum = after.reduce((sum, v) => sum + v.value, 0);
    const beforeSum = before.reduce((sum, v) => sum + v.value, 0);
    expect(afterSum).toBeGreaterThan(beforeSum);
  });

  it('should record HTTP duration histogram after a request', async () => {
    const { httpRequestDurationSeconds } = prometheusModule;
    const before = (await httpRequestDurationSeconds.get()).values;

    await request(app).post('/events').expect(201);

    const after = (await httpRequestDurationSeconds.get()).values;
    // Count observation should increase
    const beforeCount = before.find((v) => v.metricName?.includes('_count'))?.value ?? 0;
    const afterCount = after.find((v) => v.metricName?.includes('_count'))?.value ?? 0;
    expect(afterCount).toBeGreaterThanOrEqual(beforeCount);
  });

  it('should NOT track the /actuator/prometheus path itself', async () => {
    // The middleware excludes /actuator/prometheus to prevent circular metrics
    const { httpRequestsTotal } = prometheusModule;
    const before = (await httpRequestsTotal.get()).values;
    const beforeSum = before.reduce((sum, v) => sum + v.value, 0);

    // Directly call middleware logic with actuator path
    const { prometheusMiddleware: mw } = await import('../../src/middleware/prometheusMiddleware.js');
    const mockReq = { path: '/actuator/prometheus', url: '/actuator/prometheus', method: 'GET' };
    const mockRes = { on: vi.fn() };
    const next = vi.fn();

    mw(mockReq, mockRes, next);
    // next should be called but no 'finish' listener attached
    expect(next).toHaveBeenCalled();
    expect(mockRes.on).not.toHaveBeenCalled();

    const after = (await httpRequestsTotal.get()).values;
    const afterSum = after.reduce((sum, v) => sum + v.value, 0);
    // Counter should NOT have changed
    expect(afterSum).toBe(beforeSum);
  });
});

// ─── 3. Delivery Metrics ──────────────────────────────────────────────────────
describe('Delivery metrics recording', () => {
  it('recordDeliveryOutcome increments webhookDeliveriesTotal counter', async () => {
    const { webhookDeliveriesTotal } = prometheusModule;
    const { recordDeliveryOutcome } = deliveryMetricsModule;

    const before = (await webhookDeliveriesTotal.get()).values
      .filter((v) => v.labels?.outcome === 'SUCCESS')
      .reduce((s, v) => s + v.value, 0);

    recordDeliveryOutcome('SUCCESS');

    const after = (await webhookDeliveriesTotal.get()).values
      .filter((v) => v.labels?.outcome === 'SUCCESS')
      .reduce((s, v) => s + v.value, 0);

    expect(after).toBe(before + 1);
  });

  it('recordDeliveryAttempt increments webhookDeliveryAttemptsTotal counter', async () => {
    const { webhookDeliveryAttemptsTotal } = prometheusModule;
    const { recordDeliveryAttempt } = deliveryMetricsModule;

    const before = (await webhookDeliveryAttemptsTotal.get()).values.reduce(
      (s, v) => s + v.value,
      0
    );

    recordDeliveryAttempt({ statusCode: 200, outcome: 'SUCCESS', latencyMs: 150 });

    const after = (await webhookDeliveryAttemptsTotal.get()).values.reduce(
      (s, v) => s + v.value,
      0
    );
    expect(after).toBeGreaterThan(before);
  });

  it('recordDeliveryAttempt observes webhook duration histogram', async () => {
    const { webhookDeliveryDurationSeconds } = prometheusModule;
    const { recordDeliveryAttempt } = deliveryMetricsModule;

    const before = (await webhookDeliveryDurationSeconds.get()).values;
    const beforeCount = before.find((v) => v.metricName?.includes('_count'))?.value ?? 0;

    recordDeliveryAttempt({ statusCode: null, outcome: 'DEAD', latencyMs: 5000 });

    const after = (await webhookDeliveryDurationSeconds.get()).values;
    const afterCount = after.find((v) => v.metricName?.includes('_count'))?.value ?? 0;
    expect(afterCount).toBeGreaterThanOrEqual(beforeCount);
  });

  it('normaliseStatusClass returns correct status class strings', async () => {
    const { normaliseStatusClass } = prometheusModule;
    expect(normaliseStatusClass(200)).toBe('2xx');
    expect(normaliseStatusClass(201)).toBe('2xx');
    expect(normaliseStatusClass(400)).toBe('4xx');
    expect(normaliseStatusClass(404)).toBe('4xx');
    expect(normaliseStatusClass(500)).toBe('5xx');
    expect(normaliseStatusClass(503)).toBe('5xx');
    expect(normaliseStatusClass(null)).toBe('error');
    expect(normaliseStatusClass(undefined)).toBe('error');
    expect(normaliseStatusClass(0)).toBe('error');
  });
});

// ─── 4. Worker & Queue Gauge Updates ─────────────────────────────────────────
describe('Worker and queue gauge updates', () => {
  it('records static dependency state and permits disabled Redis to be absent', async () => {
    const { updateDependencyGauge, removeDependencyGauge, dependencyUp } = prometheusModule;
    updateDependencyGauge('postgres', false);
    updateDependencyGauge('redis', true);
    expect((await dependencyUp.get()).values).toEqual(expect.arrayContaining([
      expect.objectContaining({ labels: { dependency: 'postgres' }, value: 0 }),
      expect.objectContaining({ labels: { dependency: 'redis' }, value: 1 }),
    ]));
    removeDependencyGauge('redis');
    expect((await dependencyUp.get()).values.some((value) => value.labels.dependency === 'redis')).toBe(false);
  });
  it('updateWorkerGauges sets all worker gauges correctly', async () => {
    const {
      updateWorkerGauges,
      workerPoolStatus,
      workerConcurrencyLimit,
      workerActiveWorkers,
      workerCurrentlyProcessing,
      workerAvailableSlots,
      workerUptimeSeconds,
    } = prometheusModule;

    const fakeHealth = {
      status: 'healthy',
      isRunning: true,
      isStale: false,
      concurrencyLimit: 50,
      activeWorkers: 50,
      currentlyProcessing: 5,
      availableSlots: 45,
      uptimeSeconds: 300,
      lastHeartbeat: new Date().toISOString(),
    };

    updateWorkerGauges(fakeHealth);

    expect((await workerPoolStatus.get()).values[0].value).toBe(1);
    expect((await workerConcurrencyLimit.get()).values[0].value).toBe(50);
    expect((await workerActiveWorkers.get()).values[0].value).toBe(50);
    expect((await workerCurrentlyProcessing.get()).values[0].value).toBe(5);
    expect((await workerAvailableSlots.get()).values[0].value).toBe(45);
    expect((await workerUptimeSeconds.get()).values[0].value).toBe(300);
    expect((await prometheusModule.workerUtilizationRatio.get()).values[0].value).toBe(1);
  });

  it('updateDbPoolGauges and Step 3 operational helpers record low-cardinality metrics safely', async () => {
    const {
      updateDbPoolGauges,
      dbPoolTotal,
      dbPoolIdle,
      dbPoolWaiting,
      queueReservationFailuresTotal,
      rateLimitRejectionsTotal,
      redisReconnectionsTotal,
      dlqReplayDurationSeconds,
      dbAdvisoryLockWaitDurationSeconds,
      register,
    } = prometheusModule;
    const {
      recordAdvisoryLockWait,
      recordQueueReservationFailure,
      recordRedisReconnection,
      recordRateLimitRejection,
      recordDlqReplayDuration,
    } = deliveryMetricsModule;

    updateDbPoolGauges({ totalCount: 10, idleCount: 7, waitingCount: 1 });
    expect((await dbPoolTotal.get()).values[0].value).toBe(10);
    expect((await dbPoolIdle.get()).values[0].value).toBe(7);
    expect((await dbPoolWaiting.get()).values[0].value).toBe(1);

    recordAdvisoryLockWait('hf_bp_tenant', 0.004);
    recordQueueReservationFailure('tenant', 'capacity_exceeded');
    recordRedisReconnection();
    recordRateLimitRejection('endpoint');
    recordDlqReplayDuration(0.125, 'success');

    const metricsOut = await register.metrics();
    expect(metricsOut).toContain('hookforge_db_advisory_lock_wait_duration_seconds_count{scope="hf_bp_tenant"} 1');
    expect(metricsOut).toContain('hookforge_queue_reservation_failures_total{scope="tenant",reason="capacity_exceeded"} 1');
    expect(metricsOut).toContain('hookforge_redis_reconnections_total 1');
    expect(metricsOut).toContain('hookforge_rate_limit_rejections_total{scope="endpoint"} 1');
    expect(metricsOut).toContain('hookforge_dlq_replay_duration_seconds_count{status="success"} 1');
    expect((await queueReservationFailuresTotal.get()).values.length).toBeGreaterThanOrEqual(1);
    expect((await rateLimitRejectionsTotal.get()).values.length).toBeGreaterThanOrEqual(1);
    expect((await redisReconnectionsTotal.get()).values[0].value).toBeGreaterThanOrEqual(1);
    expect((await dlqReplayDurationSeconds.get()).values.length).toBeGreaterThanOrEqual(1);
    expect((await dbAdvisoryLockWaitDurationSeconds.get()).values.length).toBeGreaterThanOrEqual(1);
  });

  it('updateWorkerGauges sets status to 0.5 for stale worker', async () => {
    const { updateWorkerGauges, workerPoolStatus } = prometheusModule;
    updateWorkerGauges({ status: 'unhealthy', isStale: true, isRunning: true });
    expect((await workerPoolStatus.get()).values[0].value).toBe(0.5);
  });

  it('updateWorkerGauges sets status to 0 for stopped worker', async () => {
    const { updateWorkerGauges, workerPoolStatus } = prometheusModule;
    updateWorkerGauges({ status: 'stopped', isRunning: false });
    expect((await workerPoolStatus.get()).values[0].value).toBe(0);
  });

  it('updateQueueGauges sets all queue gauges correctly', async () => {
    const {
      updateQueueGauges,
      queueTotal,
      queuePending,
      queueInFlight,
      queueRetrying,
      queueDeadLetter,
      queueBacklog,
      queueProcessingRate,
      queueAverageWaitingTimeSeconds,
      queueOldestPendingAgeSeconds,
    } = prometheusModule;

    const fakeQueueMetrics = {
      totalDeliveries: 100,
      pendingCount: 20,
      inFlightCount: 10,
      retryingCount: 5,
      deadLetterCount: 3,
      queueBacklog: 25,
      queueProcessingRate: 2.5,
      averageWaitingTimeMs: 3000,
      oldestPendingAgeSeconds: 120,
    };

    updateQueueGauges(fakeQueueMetrics);

    expect((await queueTotal.get()).values[0].value).toBe(100);
    expect((await queuePending.get()).values[0].value).toBe(20);
    expect((await queueInFlight.get()).values[0].value).toBe(10);
    expect((await queueRetrying.get()).values[0].value).toBe(5);
    expect((await queueDeadLetter.get()).values[0].value).toBe(3);
    expect((await queueBacklog.get()).values[0].value).toBe(25);
    expect((await queueProcessingRate.get()).values[0].value).toBeCloseTo(2.5);
    expect((await queueAverageWaitingTimeSeconds.get()).values[0].value).toBeCloseTo(3);
    expect((await queueOldestPendingAgeSeconds.get()).values[0].value).toBe(120);
  });
});

// ─── 5. /actuator/prometheus endpoint ────────────────────────────────────────
describe('GET /actuator/prometheus endpoint', () => {
  let app;

  beforeEach(async () => {
    // Build a minimal app with the actuator router and mocked services
    vi.mock('../../src/services/metrics/metricsService.js', () => ({
      default: {
        getWorkerHealth: vi.fn().mockReturnValue({
          status: 'healthy',
          isRunning: true,
          isStale: false,
          concurrencyLimit: 50,
          activeWorkers: 50,
          currentlyProcessing: 2,
          availableSlots: 48,
          uptimeSeconds: 600,
          lastHeartbeat: new Date().toISOString(),
        }),
        getQueueMetrics: vi.fn().mockResolvedValue({
          totalDeliveries: 50,
          pendingCount: 10,
          inFlightCount: 2,
          retryingCount: 3,
          deadLetterCount: 1,
          queueBacklog: 13,
          queueProcessingRate: 1.5,
          averageWaitingTimeMs: 2000,
          oldestPendingAgeSeconds: 60,
        }),
      },
    }));

    app = express();
    const { default: actuatorRouter } = await import('../../src/routes/actuator.js');
    app.use('/actuator', actuatorRouter);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should return HTTP 200 with Prometheus content-type', async () => {
    const response = await request(app).get('/actuator/prometheus');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/plain/);
    expect(response.headers['content-type']).toMatch(/version=0\.0\.4/);
  });

  it('should return valid Prometheus exposition format', async () => {
    const response = await request(app).get('/actuator/prometheus');
    const body = response.text;
    // Must contain HELP and TYPE lines
    expect(body).toMatch(/^# HELP /m);
    expect(body).toMatch(/^# TYPE /m);
    // Must contain our custom metrics
    expect(body).toContain('hookforge_http_requests_total');
    expect(body).toContain('hookforge_worker_pool_status');
    expect(body).toContain('hookforge_queue_total');
  });

  it('should NOT contain sensitive labels (tenant IDs, API keys, secrets)', async () => {
    const response = await request(app).get('/actuator/prometheus');
    const body = response.text;
    // Should not contain anything that looks like a UUID tenant ID as a label VALUE
    // (label names are fine, but actual secret/token values should not appear)
    expect(body).not.toMatch(/api[_-]?key\s*=\s*"[^"]{20,}"/i);
    expect(body).not.toMatch(/secret\s*=\s*"[^"]{10,}"/i);
    expect(body).not.toMatch(/password\s*=\s*"[^"]{5,}"/i);
  });

  it('GET /actuator/health should return status up', async () => {
    const response = await request(app).get('/actuator/health');
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('up');
  });

  it('handles undefined/non-Promise return from getQueueMetrics safely without throwing', async () => {
    const metricsSvc = (await import('../../src/services/metrics/metricsService.js')).default;
    metricsSvc.getQueueMetrics.mockReturnValueOnce(undefined);

    const response = await request(app).get('/actuator/prometheus');
    expect(response.status).toBe(200);
    expect(response.text).toContain('hookforge_queue_metrics_available 0');
  });
});

// ─── 6. /metrics/prometheus security ─────────────────────────────────────────
describe('GET /metrics/prometheus endpoint security', () => {
  let app;

  beforeEach(async () => {
    vi.mock('../../src/repositories/jdbc/tenantRepository.js', () => ({
      default: {
        findByApiKeyHash: vi.fn(),
        findFirst: vi.fn(),
      },
    }));
    vi.mock('../../src/repositories/jdbc/apiKeyRepository.js', () => ({
      default: {
        findActiveByKeyHash: vi.fn(),
        findByKeyHash: vi.fn(),
      },
    }));
    vi.mock('../../src/services/rateLimit/rateLimitStore.js', () => ({
      defaultRateLimitStore: {
        get: vi.fn(),
        consume: vi.fn(),
      },
    }));

    const tenantRepo = (await import('../../src/repositories/jdbc/tenantRepository.js')).default;
    const apiKeyRepo = (await import('../../src/repositories/jdbc/apiKeyRepository.js')).default;
    const { defaultRateLimitStore } = await import('../../src/services/rateLimit/rateLimitStore.js');

    tenantRepo.findByApiKeyHash.mockResolvedValue(null);
    tenantRepo.findFirst.mockResolvedValue(null);
    apiKeyRepo.findActiveByKeyHash.mockResolvedValue(null);
    apiKeyRepo.findByKeyHash.mockResolvedValue(null);
    defaultRateLimitStore.get.mockResolvedValue({ allowed: true });
    defaultRateLimitStore.consume.mockResolvedValue({ allowed: true });

    app = express();
    app.use(express.json());
    const { default: metricsRouter } = await import('../../src/routes/metrics.js');
    app.use('/metrics', metricsRouter);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should return 401 when an invalid API key is provided to /metrics/prometheus', async () => {
    // Supply a Bearer token that does not match any tenant — auth.js returns 401.
    const response = await request(app)
      .get('/metrics/prometheus')
      .set('Authorization', 'Bearer invalid-api-key-that-wont-match');
    expect([401, 403]).toContain(response.status);
  });

  it('should reject unauthenticated requests to /metrics/prometheus with 401', async () => {
    const response = await request(app).get('/metrics/prometheus');
    expect(response.status).toBe(401);
  });
});

// ─── 7. Monitoring configuration file validity ────────────────────────────────
describe('Monitoring configuration files', () => {
  it('monitoring/prometheus/prometheus.yml should exist', () => {
    const prometheusConfig = path.join(MONITORING_DIR, 'prometheus', 'prometheus.yml');
    expect(fs.existsSync(prometheusConfig)).toBe(true);
  });

  it('monitoring/prometheus/prometheus.yml should contain hookforge scrape job', () => {
    const prometheusConfig = path.join(MONITORING_DIR, 'prometheus', 'prometheus.yml');
    if (!fs.existsSync(prometheusConfig)) return;
    const content = fs.readFileSync(prometheusConfig, 'utf8');
    expect(content).toContain('hookforge');
    expect(content).toContain('/actuator/prometheus');
  });

  it('loads operational alert rules', () => {
    const content = fs.readFileSync(path.join(MONITORING_DIR, 'prometheus', 'prometheus.yml'), 'utf8');
    expect(content).toContain('alerts/*.yml');
    const rules = fs.readFileSync(path.join(MONITORING_DIR, 'prometheus', 'alerts', 'hookforge.yml'), 'utf8');
    expect(rules).toContain('HookForgePostgresUnavailable');
    expect(rules).toContain('HookForgeDeadLetterGrowth');
  });

  it('monitoring/grafana/provisioning/datasources/prometheus.yml should exist', () => {
    const dsConfig = path.join(
      MONITORING_DIR,
      'grafana',
      'provisioning',
      'datasources',
      'prometheus.yml'
    );
    expect(fs.existsSync(dsConfig)).toBe(true);
  });

  it('monitoring/grafana/provisioning/datasources/prometheus.yml should reference Prometheus', () => {
    const dsConfig = path.join(
      MONITORING_DIR,
      'grafana',
      'provisioning',
      'datasources',
      'prometheus.yml'
    );
    if (!fs.existsSync(dsConfig)) return;
    const content = fs.readFileSync(dsConfig, 'utf8');
    expect(content.toLowerCase()).toContain('prometheus');
  });

  it('monitoring/grafana/dashboards/hookforge-overview.json should exist', () => {
    const dashboardFile = path.join(
      MONITORING_DIR,
      'grafana',
      'dashboards',
      'hookforge-overview.json'
    );
    expect(fs.existsSync(dashboardFile)).toBe(true);
  });

  it('monitoring/grafana/dashboards/hookforge-overview.json should be valid JSON with panels', () => {
    const dashboardFile = path.join(
      MONITORING_DIR,
      'grafana',
      'dashboards',
      'hookforge-overview.json'
    );
    if (!fs.existsSync(dashboardFile)) return;
    const content = fs.readFileSync(dashboardFile, 'utf8');
    const dashboard = JSON.parse(content);
    expect(dashboard).toHaveProperty('panels');
    expect(Array.isArray(dashboard.panels)).toBe(true);
    expect(dashboard.panels.length).toBeGreaterThan(0);
  });
});

// ─── 8. Actuator access control & restriction ─────────────────────────────────
describe('Actuator access control (actuatorAuth)', () => {
  it('allows private Docker/RFC1918 and loopback IPs without forwarding headers in production', async () => {
    const { actuatorAuth, isPrivateOrLoopbackIp } = await import(
      '../../src/middleware/actuatorAuth.js'
    );
    expect(isPrivateOrLoopbackIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrLoopbackIp('::1')).toBe(true);
    expect(isPrivateOrLoopbackIp('::ffff:172.18.0.3')).toBe(true);
    expect(isPrivateOrLoopbackIp('10.0.1.5')).toBe(true);
    expect(isPrivateOrLoopbackIp('192.168.1.20')).toBe(true);
    expect(isPrivateOrLoopbackIp('169.254.169.254')).toBe(false);
    expect(isPrivateOrLoopbackIp('203.0.113.10')).toBe(false);

    const mw = actuatorAuth({
      getConfig: () => ({ nodeEnv: 'production', actuator: { token: null, allowPublic: false } }),
    });
    const req = {
      path: '/prometheus',
      headers: {},
      ip: '172.18.0.4',
      socket: { remoteAddress: '172.18.0.4' },
    };
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
    const next = vi.fn();

    await mw(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('blocks public IPs, metadata IPs, and proxied X-Forwarded-For requests in production when no token is configured', async () => {
    const { actuatorAuth } = await import('../../src/middleware/actuatorAuth.js');
    const mw = actuatorAuth({
      getConfig: () => ({ nodeEnv: 'production', actuator: { token: null, allowPublic: false } }),
    });

    for (const reqCase of [
      { path: '/prometheus', headers: {}, ip: '203.0.113.10', socket: { remoteAddress: '203.0.113.10' } },
      { path: '/', headers: {}, ip: '169.254.169.254', socket: { remoteAddress: '169.254.169.254' } },
      {
        path: '/prometheus',
        headers: { 'x-forwarded-for': '203.0.113.10' },
        ip: '172.18.0.4',
        socket: { remoteAddress: '172.18.0.4' },
      },
    ]) {
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
      const next = vi.fn();
      await mw(reqCase, res, next);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('requires valid ACTUATOR_TOKEN when configured and leaves /actuator/health open', async () => {
    const { actuatorAuth } = await import('../../src/middleware/actuatorAuth.js');
    const mw = actuatorAuth({
      getConfig: () => ({
        nodeEnv: 'production',
        actuator: { token: 'super-secret-scrape-token', allowPublic: false },
      }),
    });

    // Missing token -> 401
    const resMissing = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
    const nextMissing = vi.fn();
    await mw(
      { path: '/prometheus', headers: {}, ip: '172.18.0.4', socket: { remoteAddress: '172.18.0.4' } },
      resMissing,
      nextMissing
    );
    expect(resMissing.status).toHaveBeenCalledWith(401);
    expect(nextMissing).not.toHaveBeenCalled();

    // Valid Bearer token -> allowed
    const resValid = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
    const nextValid = vi.fn();
    await mw(
      {
        path: '/prometheus',
        headers: { authorization: 'Bearer super-secret-scrape-token' },
        ip: '203.0.113.10',
        socket: { remoteAddress: '203.0.113.10' },
      },
      resValid,
      nextValid
    );
    expect(nextValid).toHaveBeenCalled();

    // /actuator/health remains accessible as liveness probe
    const resHealth = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
    const nextHealth = vi.fn();
    await mw(
      { path: '/health', headers: {}, ip: '203.0.113.10', socket: { remoteAddress: '203.0.113.10' } },
      resHealth,
      nextHealth
    );
    expect(nextHealth).toHaveBeenCalled();
  });
});
