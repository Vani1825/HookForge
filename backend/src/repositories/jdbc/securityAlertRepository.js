/**
 * JdbcSecurityAlertRepository - Database repository for security anomaly alerts and deduplication.
 */

import { query } from '../../config/database.js';
import logger from '../../utils/logger.js';

/**
 * Create a new security alert.
 * @param {Object} data
 * @param {string} data.tenantId
 * @param {string} data.alertType
 * @param {string} [data.severity='MEDIUM']
 * @param {string} data.title
 * @param {string} data.description
 * @param {Object} [data.metadata]
 * @param {Object} [client]
 * @returns {Promise<Object>}
 */
export async function createAlert(
  { tenantId, alertType, severity = 'MEDIUM', title, description, metadata = null },
  client = null
) {
  const sql = `
    INSERT INTO security_alerts (
      tenant_id, alert_type, severity, title,
      description, status, occurrence_count, metadata,
      created_at, updated_at
    )
    VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 1, $6, NOW(), NOW())
    RETURNING id, tenant_id, alert_type, severity, title,
              description, status, occurrence_count, metadata,
              created_at, updated_at, resolved_at, resolved_by
  `;
  const params = [tenantId, alertType, severity, title, description, metadata ? JSON.stringify(metadata) : null];

  try {
    const res = client ? await client.query(sql, params) : await query(sql, params);
    return res.rows[0];
  } catch (err) {
    logger.error('Failed to create security alert', { error: err.message, tenantId, alertType });
    throw err;
  }
}

/**
 * Find an active alert by type created recently within a deduplication window (e.g. 15 minutes).
 * @param {string} tenantId
 * @param {string} alertType
 * @param {number} [windowMs=900000] - 15 minutes default
 * @returns {Promise<Object|null>}
 */
export async function findActiveAlertByType(tenantId, alertType, windowMs = 15 * 60 * 1000) {
  const windowDate = new Date(Date.now() - windowMs).toISOString();
  const sql = `
    SELECT id, tenant_id, alert_type, severity, title,
           description, status, occurrence_count, metadata,
           created_at, updated_at
    FROM security_alerts
    WHERE tenant_id = $1 AND alert_type = $2 AND status = 'ACTIVE' AND updated_at >= $3
    ORDER BY updated_at DESC
    LIMIT 1
  `;
  try {
    const res = await query(sql, [tenantId, alertType, windowDate]);
    return res.rows[0] || null;
  } catch (err) {
    logger.error('Failed to find active security alert by type', { error: err.message, tenantId, alertType });
    throw err;
  }
}

/**
 * Increment the occurrence count of an existing alert (deduplication).
 * @param {string} alertId
 * @param {Object} [additionalMetadata]
 * @returns {Promise<Object>}
 */
export async function incrementAlertOccurrence(alertId, additionalMetadata = {}) {
  const sql = `
    UPDATE security_alerts
    SET occurrence_count = occurrence_count + 1,
        updated_at = NOW(),
        metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb
    WHERE id = $1
    RETURNING id, tenant_id, alert_type, severity, title,
              description, status, occurrence_count, metadata,
              created_at, updated_at
  `;
  try {
    const res = await query(sql, [alertId, JSON.stringify(additionalMetadata)]);
    return res.rows[0];
  } catch (err) {
    logger.error('Failed to increment alert occurrence', { error: err.message, alertId });
    throw err;
  }
}

/**
 * List security alerts for a tenant with optional status/severity filters and pagination.
 * @param {string} tenantId
 * @param {Object} [filters={}]
 * @returns {Promise<Array<Object>>}
 */
export async function listAlerts(tenantId, filters = {}) {
  const conditions = ['tenant_id = $1'];
  const params = [tenantId];
  let idx = 2;

  if (filters.status) {
    conditions.push(`status = $${idx++}`);
    params.push(filters.status.toUpperCase());
  }
  if (filters.severity) {
    conditions.push(`severity = $${idx++}`);
    params.push(filters.severity.toUpperCase());
  }

  const limit = Math.min(Math.max(parseInt(filters.limit, 10) || 50, 1), 100);
  const offset = Math.max(parseInt(filters.offset, 10) || 0, 0);

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const sql = `
    SELECT id, tenant_id, alert_type, severity, title,
           description, status, occurrence_count, metadata,
           created_at, updated_at, resolved_at, resolved_by
    FROM security_alerts
    ${whereClause}
    ORDER BY created_at DESC
    LIMIT $${idx++} OFFSET $${idx++}
  `;
  params.push(limit, offset);

  try {
    const res = await query(sql, params);
    return res.rows;
  } catch (err) {
    logger.error('Failed to list security alerts', { error: err.message, tenantId });
    throw err;
  }
}

/**
 * Count total alerts matching filters.
 * @param {string} tenantId
 * @param {Object} [filters={}]
 * @returns {Promise<number>}
 */
export async function countAlerts(tenantId, filters = {}) {
  const conditions = ['tenant_id = $1'];
  const params = [tenantId];
  let idx = 2;

  if (filters.status) {
    conditions.push(`status = $${idx++}`);
    params.push(filters.status.toUpperCase());
  }
  if (filters.severity) {
    conditions.push(`severity = $${idx++}`);
    params.push(filters.severity.toUpperCase());
  }

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const sql = `SELECT count(*)::int AS total FROM security_alerts ${whereClause}`;

  try {
    const res = await query(sql, params);
    return res.rows[0]?.total ?? 0;
  } catch (err) {
    logger.error('Failed to count security alerts', { error: err.message, tenantId });
    throw err;
  }
}

/**
 * Update alert status (ACKNOWLEDGED or RESOLVED).
 * @param {string} alertId
 * @param {string} tenantId
 * @param {string} status - 'ACKNOWLEDGED' or 'RESOLVED'
 * @param {string|null} [resolvedBy=null]
 * @returns {Promise<Object|null>}
 */
export async function updateAlertStatus(alertId, tenantId, status, resolvedBy = null) {
  const isResolved = status === 'RESOLVED';
  const sql = `
    UPDATE security_alerts
    SET status = $1,
        updated_at = NOW(),
        resolved_at = ${isResolved ? 'NOW()' : 'resolved_at'},
        resolved_by = ${isResolved ? '$4' : 'resolved_by'}
    WHERE id = $2 AND tenant_id = $3
    RETURNING id, tenant_id, alert_type, severity, title,
              description, status, occurrence_count, metadata,
              created_at, updated_at, resolved_at, resolved_by
  `;
  const params = isResolved
    ? [status, alertId, tenantId, resolvedBy]
    : [status, alertId, tenantId];

  try {
    const res = await query(sql, params);
    return res.rows[0] || null;
  } catch (err) {
    logger.error('Failed to update alert status', { error: err.message, alertId, tenantId, status });
    throw err;
  }
}

/**
 * Aggregate active alert counts by severity for a tenant.
 * @param {string} tenantId
 * @returns {Promise<Object>}
 */
export async function getSecuritySummary(tenantId) {
  const sql = `
    SELECT
      count(*)::int AS total_active,
      count(CASE WHEN severity = 'CRITICAL' THEN 1 END)::int AS critical_count,
      count(CASE WHEN severity = 'HIGH' THEN 1 END)::int AS high_count,
      count(CASE WHEN severity = 'MEDIUM' THEN 1 END)::int AS medium_count,
      count(CASE WHEN severity = 'LOW' THEN 1 END)::int AS low_count
    FROM security_alerts
    WHERE tenant_id = $1 AND status = 'ACTIVE'
  `;
  try {
    const res = await query(sql, [tenantId]);
    return res.rows[0] || {
      total_active: 0,
      critical_count: 0,
      high_count: 0,
      medium_count: 0,
      low_count: 0,
    };
  } catch (err) {
    logger.error('Failed to get security summary', { error: err.message, tenantId });
    throw err;
  }
}

export default {
  createAlert,
  findActiveAlertByType,
  incrementAlertOccurrence,
  listAlerts,
  countAlerts,
  updateAlertStatus,
  getSecuritySummary,
};
