/**
 * SecurityAlertService - Detection, deduplication, and lifecycle management of security anomaly alerts.
 */

import securityAlertRepository from '../../repositories/jdbc/securityAlertRepository.js';
import { recordAuditEvent, AUDIT_ACTIONS } from './auditService.js';
import logger from '../../utils/logger.js';

export const ALERT_TYPES = {
  BRUTE_FORCE_LOGIN: 'BRUTE_FORCE_LOGIN',
  UNAUTHORIZED_ACCESS_SPIKE: 'UNAUTHORIZED_ACCESS_SPIKE',
  REVOKED_KEY_USAGE: 'REVOKED_KEY_USAGE',
  ADMIN_PRIVILEGE_CHANGE: 'ADMIN_PRIVILEGE_CHANGE',
  RATE_LIMIT_ABUSE: 'RATE_LIMIT_ABUSE',
};

export const ALERT_SEVERITY = {
  LOW: 'LOW',
  MEDIUM: 'MEDIUM',
  HIGH: 'HIGH',
  CRITICAL: 'CRITICAL',
};

// In-memory sliding window counters for rapid anomaly detection
const failedLoginCounters = new Map(); // key: `${tenantId}:${ip || email}` -> timestamps[]
const unauthorizedCounters = new Map(); // key: `${tenantId}:${ip}` -> timestamps[]

const WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const FAILED_LOGIN_THRESHOLD = 5;
const UNAUTHORIZED_THRESHOLD = 5;

/**
 * Clean up timestamps older than window.
 */
function pruneTimestamps(timestamps, now = Date.now()) {
  return timestamps.filter((t) => now - t <= WINDOW_MS);
}

/**
 * Trigger or increment a security alert with deduplication.
 * @param {Object} alertData
 * @returns {Promise<Object|null>}
 */
export async function triggerAlert({
  tenantId,
  alertType,
  severity = ALERT_SEVERITY.MEDIUM,
  title,
  description,
  metadata = {},
}) {
  try {
    if (!tenantId) return null;

    // Check if an active alert already exists within the deduplication window (15 mins)
    const existing = await securityAlertRepository.findActiveAlertByType(tenantId, alertType);

    if (existing) {
      const updated = await securityAlertRepository.incrementAlertOccurrence(existing.id, metadata);
      logger.warn('Security alert deduplicated and incremented', {
        alertId: existing.id,
        alertType,
        count: updated?.occurrence_count,
      });
      return updated;
    }

    const created = await securityAlertRepository.createAlert({
      tenantId,
      alertType,
      severity,
      title,
      description,
      metadata,
    });

    // Record audit event for alert generation
    recordAuditEvent({
      tenantId,
      actorType: 'SYSTEM',
      action: AUDIT_ACTIONS.SECURITY_ALERT_TRIGGERED,
      resourceType: 'SECURITY_ALERT',
      resourceId: created.id,
      details: {
        alertType,
        severity,
        title,
      },
    }).catch(() => {});

    logger.warn('New security alert generated', {
      tenantId,
      alertType,
      severity,
      title,
    });

    return created;
  } catch (err) {
    logger.error('Failed to trigger security alert', { error: err.message, tenantId, alertType });
    return null;
  }
}

/**
 * Record a failed login attempt and check for brute-force patterns.
 * @param {string} [tenantId]
 * @param {Object} data
 * @param {string} [data.email]
 * @param {string} [data.ip]
 */
export async function recordFailedLogin(tenantId, { email, ip }) {
  if (!tenantId) return;
  const key = `${tenantId}:${ip || email}`;
  const now = Date.now();

  const history = pruneTimestamps(failedLoginCounters.get(key) || [], now);
  history.push(now);
  failedLoginCounters.set(key, history);

  if (history.length >= FAILED_LOGIN_THRESHOLD) {
    await triggerAlert({
      tenantId,
      alertType: ALERT_TYPES.BRUTE_FORCE_LOGIN,
      severity: ALERT_SEVERITY.HIGH,
      title: 'Repeated Failed Login Attempts Detected',
      description: `Detected ${history.length} failed login attempts in the last 5 minutes from IP ${ip || 'unknown'} for user ${email || 'unknown'}.`,
      metadata: { email, ip, attemptCount: history.length, detectedAt: new Date().toISOString() },
    });
  }
}

/**
 * Record an unauthorized (403) access attempt and check for permission abuse spikes.
 * @param {string} tenantId
 * @param {Object} data
 */
export async function recordUnauthorizedAttempt(tenantId, { userId, userEmail, role, permission, ip, path }) {
  if (!tenantId) return;
  const key = `${tenantId}:${ip || userId || 'unknown'}`;
  const now = Date.now();

  const history = pruneTimestamps(unauthorizedCounters.get(key) || [], now);
  history.push(now);
  unauthorizedCounters.set(key, history);

  if (history.length >= UNAUTHORIZED_THRESHOLD) {
    await triggerAlert({
      tenantId,
      alertType: ALERT_TYPES.UNAUTHORIZED_ACCESS_SPIKE,
      severity: ALERT_SEVERITY.MEDIUM,
      title: 'Unauthorized Access Spike Detected',
      description: `User or client at IP ${ip || 'unknown'} has accumulated ${history.length} unauthorized access denials (HTTP 403) across endpoints within 5 minutes.`,
      metadata: { userId, userEmail, role, permission, path, ip, attemptCount: history.length },
    });
  }
}

/**
 * Record attempted use of a revoked API key.
 * @param {string} tenantId
 * @param {Object} data
 */
export async function recordRevokedKeyUsage(tenantId, { keyId, keyName, ip, path }) {
  if (!tenantId) return;

  await triggerAlert({
    tenantId,
    alertType: ALERT_TYPES.REVOKED_KEY_USAGE,
    severity: ALERT_SEVERITY.HIGH,
    title: 'Attempted Use of Revoked API Key',
    description: `A request was rejected because it attempted to authenticate using the revoked API key "${keyName || keyId}" from IP ${ip || 'unknown'}.`,
    metadata: { keyId, keyName, ip, path, timestamp: new Date().toISOString() },
  });
}

/**
 * Record a sensitive administrative role change.
 * @param {string} tenantId
 * @param {Object} data
 */
export async function recordPrivilegeChangeAlert(tenantId, { actorEmail, targetEmail, oldRole, newRole }) {
  if (!tenantId) return;

  if (newRole === 'OWNER' || newRole === 'ADMIN') {
    await triggerAlert({
      tenantId,
      alertType: ALERT_TYPES.ADMIN_PRIVILEGE_CHANGE,
      severity: newRole === 'OWNER' ? ALERT_SEVERITY.HIGH : ALERT_SEVERITY.MEDIUM,
      title: `Workspace Member Elevated to ${newRole}`,
      description: `User ${targetEmail} was promoted to ${newRole} by ${actorEmail || 'an administrator'}.`,
      metadata: { actorEmail, targetEmail, oldRole, newRole, timestamp: new Date().toISOString() },
    });
  }
}

/**
 * List security alerts for a tenant.
 * @param {string} tenantId
 * @param {Object} [options={}]
 * @returns {Promise<{ items: Array, total: number, limit: number, offset: number }>}
 */
export async function listAlerts(tenantId, options = {}) {
  const limit = Math.min(Math.max(parseInt(options.limit, 10) || 50, 1), 100);
  const offset = Math.max(parseInt(options.offset, 10) || 0, 0);

  const [items, total] = await Promise.all([
    securityAlertRepository.listAlerts(tenantId, { ...options, limit, offset }),
    securityAlertRepository.countAlerts(tenantId, options),
  ]);

  return { items, total, limit, offset };
}

/**
 * Acknowledge an alert.
 * @param {string} alertId
 * @param {string} tenantId
 * @returns {Promise<Object>}
 */
export async function acknowledgeAlert(alertId, tenantId) {
  return securityAlertRepository.updateAlertStatus(alertId, tenantId, 'ACKNOWLEDGED');
}

/**
 * Resolve an alert.
 * @param {string} alertId
 * @param {string} tenantId
 * @param {string} [resolvedByUserId]
 * @returns {Promise<Object>}
 */
export async function resolveAlert(alertId, tenantId, resolvedByUserId = null) {
  const resolved = await securityAlertRepository.updateAlertStatus(alertId, tenantId, 'RESOLVED', resolvedByUserId);

  if (resolved) {
    recordAuditEvent({
      tenantId,
      actorId: resolvedByUserId,
      actorType: 'USER',
      action: AUDIT_ACTIONS.SECURITY_ALERT_RESOLVED,
      resourceType: 'SECURITY_ALERT',
      resourceId: alertId,
      details: { alertType: resolved.alert_type, title: resolved.title },
    }).catch(() => {});
  }

  return resolved;
}

/**
 * Get active alert counts summary.
 * @param {string} tenantId
 * @returns {Promise<Object>}
 */
export async function getSecuritySummary(tenantId) {
  return securityAlertRepository.getSecuritySummary(tenantId);
}

export default {
  ALERT_TYPES,
  ALERT_SEVERITY,
  triggerAlert,
  recordFailedLogin,
  recordUnauthorizedAttempt,
  recordRevokedKeyUsage,
  recordPrivilegeChangeAlert,
  listAlerts,
  acknowledgeAlert,
  resolveAlert,
  getSecuritySummary,
};
