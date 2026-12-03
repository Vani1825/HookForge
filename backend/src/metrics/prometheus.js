/**
 * Prometheus metrics registry for HookForge.
 *
 * Uses prom-client v14/15 (the existing installed version).
 * Registers a dedicated, isolated Registry to avoid any conflicts with the
 * global default registry and to allow clean reset between tests.
 *
 * Security: no tenant IDs, API keys, secrets, or personal data are ever used
 * as label values.  High-cardinality labels are explicitly avoided.
 */

import {
  Registry,
  Counter,
  Histogram,
  Gauge,
  collectDefaultMetrics,
} from 'prom-client';

/**
 * The single, shared Prometheus registry for this process.
 * Export it so other modules can call register.metrics() / register.contentType.
 */
export const register = new Registry();

// ─── Node.js default process metrics ──────────────────────────────────────────
collectDefaultMetrics({ register, prefix: 'hookforge_' });

// ─── HTTP request metrics ──────────────────────────────────────────────────────

/**
 * Total number of HTTP requests received, labelled by method, normalised route
 * template, and numeric status code.  Route templates keep cardinality bounded
 * (e.g. "/deliveries/:id" instead of a real UUID).
 */
export const httpRequestsTotal = new Counter({
  name: 'hookforge_http_requests_total',
  help: 'Total number of HTTP requests handled by the application',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register],
});

/**
 * HTTP request latency histogram.  Buckets cover the typical webhook platform
 * range from sub-millisecond internal calls up to 10 s timeouts.
 */
export const httpRequestDurationSeconds = new Histogram({
  name: 'hookforge_http_request_duration_seconds',
  help: 'HTTP request latency in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register],
});

// ─── Webhook delivery metrics ─────────────────────────────────────────────────

/**
 * Total completed webhook deliveries, labelled by terminal outcome.
 * Outcome values: SUCCESS | DEAD | RETRYING (not per-attempt).
 */
export const webhookDeliveriesTotal = new Counter({
  name: 'hookforge_webhook_deliveries_total',
  help: 'Total number of webhook deliveries completed, by terminal outcome',
  labelNames: ['outcome'],
  registers: [register],
});

/**
 * Per-attempt counter.  status_code is normalised to the hundreds class
 * (e.g. "2xx", "4xx", "5xx", "timeout", "error") to keep cardinality low.
 */
export const webhookDeliveryAttemptsTotal = new Counter({
  name: 'hookforge_webhook_delivery_attempts_total',
  help: 'Total webhook delivery attempts, by status class and outcome',
  labelNames: ['status_class', 'outcome'],
  registers: [register],
});

/**
 * Webhook HTTP round-trip latency for successful or failed attempts.
 * Buckets chosen to cover connect+read timeouts up to 30 s.
 */
export const webhookDeliveryDurationSeconds = new Histogram({
  name: 'hookforge_webhook_delivery_duration_seconds',
  help: 'Webhook HTTP round-trip latency in seconds',
  labelNames: ['outcome'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
  registers: [register],
});

// ─── Worker pool gauges ───────────────────────────────────────────────────────

/** 1 = healthy/running, 0.5 = degraded/stale, 0 = stopped/down */
export const workerPoolStatus = new Gauge({
  name: 'hookforge_worker_pool_status',
  help: 'Worker pool health status: 1=healthy, 0.5=degraded, 0=stopped',
  registers: [register],
});

/** Configured maximum concurrency (DISPATCHER_WORKER_CONCURRENCY) */
export const workerConcurrencyLimit = new Gauge({
  name: 'hookforge_worker_concurrency_limit',
  help: 'Configured worker pool concurrency limit',
  registers: [register],
});

/** Number of active (allocated) worker slot objects */
export const workerActiveWorkers = new Gauge({
  name: 'hookforge_worker_active_workers',
  help: 'Number of active workers in the pool',
  registers: [register],
});

/** Deliveries currently being executed (IN_FLIGHT in this process) */
export const workerCurrentlyProcessing = new Gauge({
  name: 'hookforge_worker_currently_processing',
  help: 'Number of deliveries currently being processed',
  registers: [register],
});

/** Free worker slots (concurrencyLimit − currentlyProcessing) */
export const workerAvailableSlots = new Gauge({
  name: 'hookforge_worker_available_slots',
  help: 'Number of available worker slots',
  registers: [register],
});

/** Process uptime of the worker loop in seconds */
export const workerUptimeSeconds = new Gauge({
  name: 'hookforge_worker_uptime_seconds',
  help: 'Worker pool uptime in seconds',
  registers: [register],
});

/** Unix epoch timestamp (seconds) of the last worker heartbeat */
export const workerHeartbeatTimestamp = new Gauge({
  name: 'hookforge_worker_heartbeat_timestamp_seconds',
  help: 'Unix timestamp of the last worker pool heartbeat',
  registers: [register],
});

// ─── Queue telemetry gauges ───────────────────────────────────────────────────

export const queueTotal = new Gauge({
  name: 'hookforge_queue_total',
  help: 'Total deliveries in the system (all states)',
  registers: [register],
});

export const queuePending = new Gauge({
  name: 'hookforge_queue_pending',
  help: 'Deliveries in PENDING state',
  registers: [register],
});

export const queueInFlight = new Gauge({
  name: 'hookforge_queue_in_flight',
  help: 'Deliveries in IN_FLIGHT state',
  registers: [register],
});

export const queueRetrying = new Gauge({
  name: 'hookforge_queue_retrying',
  help: 'Deliveries in RETRYING state',
  registers: [register],
});

export const queueDeadLetter = new Gauge({
  name: 'hookforge_queue_dead_letter',
  help: 'Deliveries in DEAD (dead-letter) state',
  registers: [register],
});

export const queueBacklog = new Gauge({
  name: 'hookforge_queue_backlog',
  help: 'Total queue backlog (pending + retrying)',
  registers: [register],
});

export const queueProcessingRate = new Gauge({
  name: 'hookforge_queue_processing_rate_per_second',
  help: 'Current delivery processing rate in deliveries per second',
  registers: [register],
});

export const queueAverageWaitingTimeSeconds = new Gauge({
  name: 'hookforge_queue_average_waiting_time_seconds',
  help: 'Average waiting time for deliveries in queue (seconds)',
  registers: [register],
});

export const queueOldestPendingAgeSeconds = new Gauge({
  name: 'hookforge_queue_oldest_pending_age_seconds',
  help: 'Age of the oldest pending delivery in seconds',
  registers: [register],
});

export const queueMetricsAvailable = new Gauge({
  name: 'hookforge_queue_metrics_available',
  help: '1 when a fresh PostgreSQL queue metrics snapshot was obtained, otherwise 0',
  registers: [register],
});

export const dependencyUp = new Gauge({
  name: 'hookforge_dependency_up',
  help: 'Dependency availability (1=up, 0=down); disabled dependencies have no sample',
  labelNames: ['dependency'],
  registers: [register],
});

// ─── Scalability & Operational Hardening Metrics (Phase 9) ────────────────────

export const workerUtilizationRatio = new Gauge({
  name: 'hookforge_worker_utilization_ratio',
  help: 'Ratio of active worker slots to configured worker concurrency limit (0..1)',
  registers: [register],
});

export const dbPoolTotal = new Gauge({
  name: 'hookforge_db_pool_total',
  help: 'Total PostgreSQL clients currently managed by the connection pool',
  registers: [register],
});

export const dbPoolIdle = new Gauge({
  name: 'hookforge_db_pool_idle',
  help: 'Idle PostgreSQL clients available in the connection pool',
  registers: [register],
});

export const dbPoolWaiting = new Gauge({
  name: 'hookforge_db_pool_waiting',
  help: 'Queued callers waiting for a PostgreSQL client from the connection pool',
  registers: [register],
});

export const dbAdvisoryLockWaitDurationSeconds = new Histogram({
  name: 'hookforge_db_advisory_lock_wait_duration_seconds',
  help: 'Time spent waiting to acquire PostgreSQL advisory transaction locks',
  labelNames: ['scope'],
  buckets: [0.0005, 0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [register],
});

export const queueReservationFailuresTotal = new Counter({
  name: 'hookforge_queue_reservation_failures_total',
  help: 'Total queue backpressure admission/reservation rejections by scope and reason',
  labelNames: ['scope', 'reason'],
  registers: [register],
});

export const redisReconnectionsTotal = new Counter({
  name: 'hookforge_redis_reconnections_total',
  help: 'Total Redis client reconnection attempts initiated by the backoff handler',
  registers: [register],
});

export const rateLimitRejectionsTotal = new Counter({
  name: 'hookforge_rate_limit_rejections_total',
  help: 'Total requests or delivery attempts rejected by rate limiters (low-cardinality scope)',
  labelNames: ['scope'],
  registers: [register],
});

export const dlqReplayDurationSeconds = new Histogram({
  name: 'hookforge_dlq_replay_duration_seconds',
  help: 'Execution duration of bulk DLQ replay batches in seconds',
  labelNames: ['status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register],
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Normalise an HTTP status code to its hundreds class string.
 * Returns "2xx", "3xx", "4xx", "5xx", "timeout", or "error".
 *
 * @param {number|null|undefined} code
 * @returns {string}
 */
export function normaliseStatusClass(code) {
  if (code === null || code === undefined) return 'error';
  const n = Number(code);
  if (!Number.isFinite(n) || n <= 0) return 'error';
  const h = Math.floor(n / 100);
  if (h >= 2 && h <= 5) return `${h}xx`;
  return 'error';
}

/**
 * Update all worker-pool Prometheus gauges from a dispatcher health snapshot.
 * Designed to be called on each /actuator/prometheus scrape so values are
 * always fresh without background polling.
 *
 * @param {Object} health – return value of dispatcher.getWorkerHealth()
 */
export function updateWorkerGauges(health) {
  if (!health) return;

  const statusValue =
    health.status === 'healthy' ? 1
      : health.status === 'degraded' || health.status === 'stale' || health.isStale ? 0.5
        : 0;

  workerPoolStatus.set(statusValue);
  const concurrencyLimit = health.concurrencyLimit ?? 0;
  const activeCount = health.activeWorkers ?? 0;
  workerConcurrencyLimit.set(concurrencyLimit);
  workerActiveWorkers.set(activeCount);
  workerCurrentlyProcessing.set(health.currentlyProcessing ?? 0);
  workerAvailableSlots.set(health.availableSlots ?? 0);
  workerUtilizationRatio.set(
    concurrencyLimit > 0 ? Math.min(1, Math.max(0, activeCount / concurrencyLimit)) : 0
  );
  workerUptimeSeconds.set(health.uptimeSeconds ?? 0);

  if (health.lastHeartbeat) {
    const ts = new Date(health.lastHeartbeat).getTime();
    if (Number.isFinite(ts)) {
      workerHeartbeatTimestamp.set(ts / 1000);
    }
  }
}

/**
 * Update all queue Prometheus gauges from a metricsService.getQueueMetrics()
 * snapshot.  Reuses existing Phase 3 service output with no code duplication.
 *
 * @param {Object} qm – return value of metricsService.getQueueMetrics()
 */
export function updateQueueGauges(qm) {
  if (!qm) return;

  queueTotal.set(qm.totalDeliveries ?? 0);
  queuePending.set(qm.pendingCount ?? 0);
  queueInFlight.set(qm.inFlightCount ?? 0);
  queueRetrying.set(qm.retryingCount ?? 0);
  queueDeadLetter.set(qm.deadLetterCount ?? 0);
  queueBacklog.set(qm.queueBacklog ?? 0);
  queueProcessingRate.set(qm.queueProcessingRate ?? 0);
  // averageWaitingTimeMs → seconds
  queueAverageWaitingTimeSeconds.set((qm.averageWaitingTimeMs ?? 0) / 1000);
  queueOldestPendingAgeSeconds.set(qm.oldestPendingAgeSeconds ?? 0);
}

export function updateDependencyGauge(name, isUp) {
  dependencyUp.set({ dependency: name }, isUp ? 1 : 0);
}

export function removeDependencyGauge(name) {
  dependencyUp.remove({ dependency: name });
}

/**
 * Update PostgreSQL connection pool Prometheus gauges.
 *
 * @param {Object} stats – { totalCount, idleCount, waitingCount }
 */
export function updateDbPoolGauges(stats) {
  if (!stats) return;
  dbPoolTotal.set(stats.totalCount ?? 0);
  dbPoolIdle.set(stats.idleCount ?? 0);
  dbPoolWaiting.set(stats.waitingCount ?? 0);
}

/**
 * Fully reset the registry (used in tests to avoid metric re-registration
 * errors between test suites).
 */
export function clearRegistry() {
  register.clear();
}

export default register;
