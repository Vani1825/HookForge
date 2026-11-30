/**
 * MetricsService - Business logic for system metrics and telemetry.
 * Provides tenant-isolated aggregation of events, deliveries, latency, and endpoints
 * supporting explicit date ranges and standardized intervals.
 */

import metricsRepository from '../../repositories/jdbc/metricsRepository.js';
import dispatcher from '../delivery/dispatcher.js';

/**
 * Get overview metrics for a tenant with optional date filtering.
 *
 * @param {string} tenantId - Tenant UUID
 * @param {Object} [filters] - Optional date filters
 * @returns {Promise<Object>} Overview metrics
 */
export async function getOverview(tenantId, filters) {
  return filters !== undefined
    ? metricsRepository.getOverview(tenantId, filters)
    : metricsRepository.getOverview(tenantId);
}

/**
 * Get time-series metrics for a tenant with optional date filtering.
 *
 * @param {string} tenantId - Tenant UUID
 * @param {Object} [filters] - Optional date filters
 * @returns {Promise<Array>} Time-series data points
 */
export async function getTimeSeries(tenantId, filters) {
  return filters !== undefined
    ? metricsRepository.getTimeSeries(tenantId, filters)
    : metricsRepository.getTimeSeries(tenantId);
}

/**
 * Get status distribution for a tenant with optional date filtering.
 *
 * @param {string} tenantId - Tenant UUID
 * @param {Object} [filters] - Optional date filters
 * @returns {Promise<Array>} Status distribution entries
 */
export async function getStatusDistribution(tenantId, filters) {
  return filters !== undefined
    ? metricsRepository.getStatusDistribution(tenantId, filters)
    : metricsRepository.getStatusDistribution(tenantId);
}

/**
 * Get real-time worker health, heartbeat, active concurrency, and processing telemetry.
 *
 * @returns {Object} Genuine worker health telemetry
 */
export function getWorkerHealth() {
  if (typeof dispatcher?.getWorkerHealth === 'function') {
    return dispatcher.getWorkerHealth();
  }
  if (typeof dispatcher?.getWorkerStatus === 'function') {
    return dispatcher.getWorkerStatus();
  }
  return {
    status: 'stopped',
    isRunning: false,
    activeWorkers: 0,
    currentlyProcessing: 0,
    availableSlots: 0,
    lastHeartbeat: null,
  };
}

/**
 * Get tenant-isolated queue backlog, waiting time, and processing rate metrics.
 *
 * @param {string|null} [tenantId] - Optional tenant UUID
 * @returns {Promise<Object>} Queue metrics
 */
export async function getQueueMetrics(tenantId) {
  const repoMetrics = await metricsRepository.getQueueMetrics(tenantId);
  const workerStatus = typeof dispatcher?.getWorkerStatus === 'function' ? dispatcher.getWorkerStatus() : {};

  return {
    ...repoMetrics,
    workerActivity: {
      status: workerStatus.status || (workerStatus.isRunning ? 'healthy' : 'stopped'),
      activeWorkers: workerStatus.activeWorkers ?? 0,
      currentlyProcessing: workerStatus.currentlyProcessing ?? 0,
      availableSlots: workerStatus.availableSlots ?? 0,
      lastHeartbeat: workerStatus.lastHeartbeat ?? null,
      concurrencyLimit: workerStatus.concurrencyLimit ?? 50,
      uptimeSeconds: workerStatus.uptimeSeconds ?? 0,
    },
  };
}

export default {
  getOverview,
  getTimeSeries,
  getStatusDistribution,
  getWorkerHealth,
  getQueueMetrics,
};
