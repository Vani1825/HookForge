/**
 * JdbcAuditRepository - Immutable audit log persistence and tenant-isolated querying.
 */

import { query } from '../../config/database.js';
import logger from '../../utils/logger.js';

/**
 * Insert a new audit log record.
 * @param {Object} data
 * @param {string} data.tenantId
 * @param {string} [data.actorId]
 * @param {string} [data.actorEmail]
 * @param {string} [data.actorType='USER']
 * @param {string} data.action
 * @param {string} data.resourceType
 * @param {string} [data.resourceId]
 * @param {string} [data.status='SUCCESS']
 * @param {Object} [data.details]
 * @param {string} [data.ipAddress]
 * @param {string} [data.userAgent]
 * @param {Object} [client]
 * @returns {Promise<Object>}
 */
export async function createAuditLog(
  {
    tenantId,
    actorId = null,
    actorEmail = null,
    actorType = 'USER',
    action,
    resourceType,
    resourceId = null,
    status = 'SUCCESS',
    details = null,
    ipAddress = null,
    userAgent = null,
  },
  client = null
) {
  const sql = `
    INSERT INTO audit_logs (
      tenant_id, actor_id, actor_email, actor_type,
      action, resource_type, resource_id, status,
      details, ip_address, user_agent, created_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
    RETURNING id, tenant_id, actor_id, actor_email, actor_type,
              action, resource_type, resource_id, status,
              details, ip_address, user_agent, created_at
  `;

  const params = [
    tenantId,
    actorId,
    actorEmail,
    actorType,
    action,
    resourceType,
    resourceId,
    status,
    details ? JSON.stringify(details) : null,
    ipAddress,
    userAgent,
  ];

  try {
    const res = client ? await client.query(sql, params) : await query(sql, params);
    return res.rows[0];
  } catch (err) {
    logger.error('Failed to create audit log record', { error: err.message, tenantId, action });
    throw err;
  }
}

/**
 * List paginated audit logs for a tenant with optional filtering.
 * @param {string} tenantId
 * @param {Object} [filters={}]
 * @returns {Promise<Array<Object>>}
 */
export async function listAuditLogs(tenantId, filters = {}) {
  const conditions = ['tenant_id = $1'];
  const params = [tenantId];
  let idx = 2;

  if (filters.action) {
    conditions.push(`action = $${idx++}`);
    params.push(filters.action);
  }
  if (filters.resourceType) {
    conditions.push(`resource_type = $${idx++}`);
    params.push(filters.resourceType);
  }
  if (filters.status) {
    conditions.push(`status = $${idx++}`);
    params.push(filters.status);
  }
  if (filters.startDate) {
    conditions.push(`created_at >= $${idx++}`);
    params.push(new Date(filters.startDate).toISOString());
  }
  if (filters.endDate) {
    conditions.push(`created_at <= $${idx++}`);
    params.push(new Date(filters.endDate).toISOString());
  }

  const limit = Math.min(Math.max(parseInt(filters.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(filters.offset, 10) || 0, 0);

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const sql = `
    SELECT id, tenant_id, actor_id, actor_email, actor_type,
           action, resource_type, resource_id, status,
           details, ip_address, user_agent, created_at
    FROM audit_logs
    ${whereClause}
    ORDER BY created_at DESC
    LIMIT $${idx++} OFFSET $${idx++}
  `;
  params.push(limit, offset);

  try {
    const res = await query(sql, params);
    return res.rows;
  } catch (err) {
    logger.error('Failed to list audit logs', { error: err.message, tenantId });
    throw err;
  }
}

/**
 * Count total audit logs matching filters for pagination.
 * @param {string} tenantId
 * @param {Object} [filters={}]
 * @returns {Promise<number>}
 */
export async function countAuditLogs(tenantId, filters = {}) {
  const conditions = ['tenant_id = $1'];
  const params = [tenantId];
  let idx = 2;

  if (filters.action) {
    conditions.push(`action = $${idx++}`);
    params.push(filters.action);
  }
  if (filters.resourceType) {
    conditions.push(`resource_type = $${idx++}`);
    params.push(filters.resourceType);
  }
  if (filters.status) {
    conditions.push(`status = $${idx++}`);
    params.push(filters.status);
  }

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const sql = `SELECT count(*)::int AS total FROM audit_logs ${whereClause}`;

  try {
    const res = await query(sql, params);
    return res.rows[0]?.total ?? 0;
  } catch (err) {
    logger.error('Failed to count audit logs', { error: err.message, tenantId });
    throw err;
  }
}

export default {
  createAuditLog,
  listAuditLogs,
  countAuditLogs,
};
