/**
 * AuditService - Security audit logging with automatic secret redaction,
 * tenant isolation, and non-blocking asynchronous persistence.
 */

import auditRepository from '../../repositories/jdbc/auditRepository.js';
import logger from '../../utils/logger.js';

export const AUDIT_ACTIONS = {
  AUTH_LOGIN_SUCCESS: 'AUTH_LOGIN_SUCCESS',
  AUTH_LOGIN_FAILED: 'AUTH_LOGIN_FAILED',
  AUTH_LOGOUT: 'AUTH_LOGOUT',
  API_KEY_CREATED: 'API_KEY_CREATED',
  API_KEY_ROTATED: 'API_KEY_ROTATED',
  API_KEY_REVOKED: 'API_KEY_REVOKED',
  ENDPOINT_CREATED: 'ENDPOINT_CREATED',
  ENDPOINT_UPDATED: 'ENDPOINT_UPDATED',
  ENDPOINT_DELETED: 'ENDPOINT_DELETED',
  ENDPOINT_PAUSED: 'ENDPOINT_PAUSED',
  ENDPOINT_RESUMED: 'ENDPOINT_RESUMED',
  ENDPOINT_SECRET_ROTATED: 'ENDPOINT_SECRET_ROTATED',
  DELIVERY_REPLAY_TRIGGERED: 'DELIVERY_REPLAY_TRIGGERED',
  MEMBER_INVITED: 'MEMBER_INVITED',
  MEMBER_ROLE_UPDATED: 'MEMBER_ROLE_UPDATED',
  MEMBER_REMOVED: 'MEMBER_REMOVED',
  SECURITY_ALERT_TRIGGERED: 'SECURITY_ALERT_TRIGGERED',
  SECURITY_ALERT_RESOLVED: 'SECURITY_ALERT_RESOLVED',
};

const SENSITIVE_KEYS = new Set([
  'password',
  'token',
  'secret',
  'apiKey',
  'rawApiKey',
  'newPassword',
  'passwordHash',
  'clientSecret',
  'authorization',
]);

/**
 * Recursively sanitize metadata object to redact secrets.
 * @param {any} obj
 * @returns {any}
 */
export function sanitizeAuditDetails(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeAuditDetails);

  const clean = {};
  for (const [key, value] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase();
    const isSensitive = Array.from(SENSITIVE_KEYS).some((sk) => lowerKey.includes(sk.toLowerCase()));

    if (isSensitive) {
      clean[key] = '[REDACTED]';
    } else if (value && typeof value === 'object') {
      clean[key] = sanitizeAuditDetails(value);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

/**
 * Record an audit log event asynchronously and safely.
 * Non-blocking: failures to write audit log do not break the caller's execution.
 * @param {Object} eventData
 * @param {Object} [client] - Optional transaction client
 * @returns {Promise<Object|null>}
 */
export async function recordAuditEvent(eventData, client = null) {
  try {
    if (!eventData.tenantId) {
      logger.debug('Audit log skipped: no tenantId context', { action: eventData.action });
      return null;
    }

    const sanitizedDetails = eventData.details ? sanitizeAuditDetails(eventData.details) : null;

    const logEntry = await auditRepository.createAuditLog(
      {
        ...eventData,
        details: sanitizedDetails,
      },
      client
    );

    logger.debug('Audit event recorded', {
      action: eventData.action,
      tenantId: eventData.tenantId,
      actor: eventData.actorEmail || eventData.actorId,
    });

    return logEntry;
  } catch (err) {
    logger.error('Failed to persist audit event', {
      error: err.message,
      action: eventData?.action,
      tenantId: eventData?.tenantId,
    });
    return null;
  }
}

/**
 * Query paginated audit history for an authenticated tenant.
 * @param {string} tenantId
 * @param {Object} [options={}]
 * @returns {Promise<{ items: Array, total: number, limit: number, offset: number }>}
 */
export async function getAuditHistory(tenantId, options = {}) {
  const limit = Math.min(Math.max(parseInt(options.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(options.offset, 10) || 0, 0);

  const [items, total] = await Promise.all([
    auditRepository.listAuditLogs(tenantId, { ...options, limit, offset }),
    auditRepository.countAuditLogs(tenantId, options),
  ]);

  return {
    items,
    total,
    limit,
    offset,
  };
}

export default {
  AUDIT_ACTIONS,
  sanitizeAuditDetails,
  recordAuditEvent,
  getAuditHistory,
};
