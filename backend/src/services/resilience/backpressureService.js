/**
 * BackpressureService - Queue depth monitoring and ingestion admission control.
 * Protects PostgreSQL and system resources from unbounded ingestion bursts.
 * Enforces both system-wide and per-tenant pending delivery high-water marks.
 * Uses bounded OFFSET checks and micro-caching to eliminate expensive full-table scans.
 */

import { query } from '../../config/database.js';
import config from '../../config/index.js';
import { QueueCapacityExceededError } from '../../middleware/errorHandler.js';
import logger from '../../utils/logger.js';

// In-memory cache for recent queue saturation state
let systemCache = { saturated: false, timestamp: 0 };
const tenantCache = new Map(); // tenantId -> { saturated: boolean, timestamp: number }

// Config overrides for testing and dynamic threshold adjustments
let configOverrides = {};

/**
 * Get active backpressure configuration.
 */
export function getBackpressureConfig() {
  const base = config?.backpressure ?? {};
  return {
    enabled: configOverrides.enabled ?? base.enabled ?? true,
    maxPendingSystem: configOverrides.maxPendingSystem ?? base.maxPendingSystem ?? 50000,
    maxPendingTenant: configOverrides.maxPendingTenant ?? base.maxPendingTenant ?? 5000,
    retryAfterSeconds: configOverrides.retryAfterSeconds ?? base.retryAfterSeconds ?? 30,
    cacheTtlMs: configOverrides.cacheTtlMs ?? base.cacheTtlMs ?? 500,
  };
}

/**
 * Check if backpressure protection is active.
 * @returns {boolean}
 */
export function isEnabled() {
  return getBackpressureConfig().enabled;
}

/**
 * Clear in-memory saturation caches.
 */
export function clearCache() {
  systemCache = { saturated: false, timestamp: 0 };
  tenantCache.clear();
}

/**
 * Apply temporary configuration overrides (useful for testing and adaptive controls).
 * @param {Object} overrides
 */
export function setBackpressureConfig(overrides) {
  configOverrides = { ...configOverrides, ...overrides };
  clearCache();
}

/**
 * Reset all configuration overrides to defaults.
 */
export function resetBackpressureConfig() {
  configOverrides = {};
  clearCache();
}

/**
 * Check if system-wide pending deliveries exceed the configured threshold.
 * Uses bounded OFFSET query to avoid full-table scans.
 * @param {Object} [client=null] - Optional transaction client
 * @returns {Promise<boolean>} True if system is saturated
 */
export async function isSystemSaturated(client = null) {
  const cfg = getBackpressureConfig();
  if (!cfg.enabled) return false;

  const now = Date.now();
  if (!client && now - systemCache.timestamp < cfg.cacheTtlMs) {
    return systemCache.saturated;
  }

  // Threshold offset: if maxPendingSystem is 50000, OFFSET 49999 LIMIT 1 checks if >= 50000 exist
  const offset = Math.max(0, cfg.maxPendingSystem - 1);
  const sql = `
    SELECT 1 FROM deliveries
    WHERE state IN ('PENDING', 'RETRYING')
    OFFSET $1 LIMIT 1
  `;

  try {
    const queryFn = client ? (text, params) => client.query(text, params) : query;
    if (typeof queryFn !== 'function') return false;
    const result = await queryFn(sql, [offset]);
    const rows = result?.rows ?? [];
    const saturated = rows.length > 0;
    if (!client) {
      systemCache = { saturated, timestamp: now };
    }
    return saturated;
  } catch (error) {
    logger.error('Failed to check system queue depth; failing open to preserve ingestion', {
      error: error.message,
    });
    return false;
  }
}

/**
 * Check if a specific tenant has exceeded its pending delivery threshold.
 * Uses bounded OFFSET query to avoid full-table scans.
 * @param {string} tenantId - Tenant UUID
 * @param {Object} [client=null] - Optional transaction client
 * @returns {Promise<boolean>} True if tenant is saturated
 */
export async function isTenantSaturated(tenantId, client = null) {
  const cfg = getBackpressureConfig();
  if (!cfg.enabled || !tenantId) return false;

  const now = Date.now();
  const cached = tenantCache.get(tenantId);
  if (!client && cached && now - cached.timestamp < cfg.cacheTtlMs) {
    return cached.saturated;
  }

  // Threshold offset: if maxPendingTenant is 5000, OFFSET 4999 LIMIT 1 checks if >= 5000 exist
  const offset = Math.max(0, cfg.maxPendingTenant - 1);
  const sql = `
    SELECT 1 FROM deliveries d
    JOIN endpoints e ON d.endpoint_id = e.id
    WHERE e.tenant_id = $1
      AND d.state IN ('PENDING', 'RETRYING')
    OFFSET $2 LIMIT 1
  `;

  try {
    const queryFn = client ? (text, params) => client.query(text, params) : query;
    if (typeof queryFn !== 'function') return false;
    const result = await queryFn(sql, [tenantId, offset]);
    const rows = result?.rows ?? [];
    const saturated = rows.length > 0;
    if (!client) {
      tenantCache.set(tenantId, { saturated, timestamp: now });
    }
    return saturated;
  } catch (error) {
    logger.error('Failed to check tenant queue depth; failing open to preserve ingestion', {
      tenantId,
      error: error.message,
    });
    return false;
  }
}

/**
 * Admission control check for new event ingestion.
 * Throws QueueCapacityExceededError (HTTP 429) if system or tenant capacity is saturated.
 *
 * @param {string} tenantId - Tenant UUID
 * @param {Object} [client=null] - Optional transaction client
 * @throws {QueueCapacityExceededError} If system or tenant threshold is exceeded
 */
export async function checkIngestCapacity(tenantId, client = null) {
  const cfg = getBackpressureConfig();
  if (!cfg.enabled) return;

  // 1. System-wide saturation guard
  const systemSaturated = await isSystemSaturated(client);
  if (systemSaturated) {
    logger.warn('Event ingestion rejected by system-wide backpressure', {
      maxPendingSystem: cfg.maxPendingSystem,
      retryAfterSeconds: cfg.retryAfterSeconds,
    });
    throw new QueueCapacityExceededError(
      `System delivery queue saturated (threshold: ${cfg.maxPendingSystem} pending); please retry after ${cfg.retryAfterSeconds}s`,
      cfg.retryAfterSeconds,
      'system'
    );
  }

  // 2. Per-tenant saturation guard
  const tenantSaturated = await isTenantSaturated(tenantId, client);
  if (tenantSaturated) {
    logger.warn('Event ingestion rejected by per-tenant backpressure', {
      tenantId,
      maxPendingTenant: cfg.maxPendingTenant,
      retryAfterSeconds: cfg.retryAfterSeconds,
    });
    throw new QueueCapacityExceededError(
      `Tenant pending delivery quota reached (threshold: ${cfg.maxPendingTenant} pending); please retry after ${cfg.retryAfterSeconds}s`,
      cfg.retryAfterSeconds,
      'tenant'
    );
  }
}

export default {
  isEnabled,
  checkIngestCapacity,
  isSystemSaturated,
  isTenantSaturated,
  getBackpressureConfig,
  setBackpressureConfig,
  resetBackpressureConfig,
  clearCache,
};
