/**
 * RBAC - Role-Based Access Control Middleware.
 * Provides fine-grained, tenant-aware authorization across HookForge.
 *
 * Supported Roles:
 * - OWNER: Full control over workspace, billing, members, API keys, and resources.
 * - ADMIN: Manages endpoints, API keys, members (except Owner), alerts, and replays.
 * - DEVELOPER: Configures endpoints, ingests events, executes replays, views metrics.
 * - VIEWER: Read-only visibility across dashboards, deliveries, events, and audit logs.
 */

import { ForbiddenError, UnauthorizedError } from './errorHandler.js';
import logger from '../utils/logger.js';
import { recordUnauthorizedAttempt } from '../services/security/securityAlertService.js';

export const ROLES = {
  OWNER: 'OWNER',
  ADMIN: 'ADMIN',
  DEVELOPER: 'DEVELOPER',
  MEMBER: 'DEVELOPER', // Backward-compatible alias
  VIEWER: 'VIEWER',
};

export const PERMISSIONS = {
  WORKSPACE_DELETE: 'workspace:delete',
  WORKSPACE_UPDATE: 'workspace:update',
  MEMBERS_MANAGE: 'members:manage',
  MEMBERS_READ: 'members:read',
  API_KEYS_MANAGE: 'api_keys:manage',
  API_KEYS_READ: 'api_keys:read',
  ENDPOINTS_WRITE: 'endpoints:write',
  ENDPOINTS_DELETE: 'endpoints:delete',
  ENDPOINTS_READ: 'endpoints:read',
  EVENTS_WRITE: 'events:write',
  DELIVERIES_REPLAY: 'deliveries:replay',
  AUDIT_LOGS_READ: 'audit_logs:read',
  ALERTS_READ: 'alerts:read',
  ALERTS_MANAGE: 'alerts:manage',
};

/**
 * Role to permissions mapping matrix.
 */
const ROLE_PERMISSIONS = {
  [ROLES.OWNER]: Object.values(PERMISSIONS),
  [ROLES.ADMIN]: [
    PERMISSIONS.WORKSPACE_UPDATE,
    PERMISSIONS.MEMBERS_MANAGE,
    PERMISSIONS.MEMBERS_READ,
    PERMISSIONS.API_KEYS_MANAGE,
    PERMISSIONS.API_KEYS_READ,
    PERMISSIONS.ENDPOINTS_WRITE,
    PERMISSIONS.ENDPOINTS_DELETE,
    PERMISSIONS.ENDPOINTS_READ,
    PERMISSIONS.EVENTS_WRITE,
    PERMISSIONS.DELIVERIES_REPLAY,
    PERMISSIONS.AUDIT_LOGS_READ,
    PERMISSIONS.ALERTS_READ,
    PERMISSIONS.ALERTS_MANAGE,
  ],
  [ROLES.DEVELOPER]: [
    PERMISSIONS.MEMBERS_READ,
    PERMISSIONS.API_KEYS_READ,
    PERMISSIONS.ENDPOINTS_WRITE,
    PERMISSIONS.ENDPOINTS_DELETE,
    PERMISSIONS.ENDPOINTS_READ,
    PERMISSIONS.EVENTS_WRITE,
    PERMISSIONS.DELIVERIES_REPLAY,
    PERMISSIONS.AUDIT_LOGS_READ,
  ],
  [ROLES.VIEWER]: [
    PERMISSIONS.MEMBERS_READ,
    PERMISSIONS.API_KEYS_READ,
    PERMISSIONS.ENDPOINTS_READ,
    PERMISSIONS.AUDIT_LOGS_READ,
  ],
};

/**
 * Normalize input role string to canonical uppercase role.
 * Maps legacy 'MEMBER' to 'DEVELOPER'.
 * @param {string} role
 * @returns {string}
 */
export function normalizeRole(role) {
  if (!role || typeof role !== 'string') return ROLES.VIEWER;
  const upper = role.trim().toUpperCase();
  if (upper === 'MEMBER') return ROLES.DEVELOPER;
  return ROLES[upper] || ROLES.VIEWER;
}

/**
 * Check whether a given role holds a specific permission.
 * @param {string} role
 * @param {string} permission
 * @returns {boolean}
 */
export function hasPermission(role, permission) {
  const norm = normalizeRole(role);
  const granted = ROLE_PERMISSIONS[norm] || [];
  return granted.includes(permission);
}

/**
 * Check whether a given role matches one of the allowed roles.
 * @param {string} role
 * @param {string[]} allowedRoles
 * @returns {boolean}
 */
export function hasRole(role, allowedRoles = []) {
  const norm = normalizeRole(role);
  const normalizedAllowed = allowedRoles.map(normalizeRole);
  return normalizedAllowed.includes(norm);
}

/**
 * Express middleware requiring a specific permission.
 * Validates tenant membership and role authorization server-side.
 * @param {string} permission - One of PERMISSIONS constants
 * @returns {Function} Express middleware
 */
export function requirePermission(permission) {
  return async (req, res, next) => {
    try {
      const tenantId = req.tenantId || req.tenant?.id;
      if (!tenantId) {
        return next(new UnauthorizedError('Authentication and workspace context required'));
      }

      // Default API key access to DEVELOPER role if not set
      const role = req.workspaceRole || (req.user ? ROLES.VIEWER : ROLES.DEVELOPER);

      if (!hasPermission(role, permission)) {
        logger.warn('Access denied: insufficient permission', {
          userId: req.user?.id,
          tenantId,
          role,
          requiredPermission: permission,
          path: req.originalUrl || req.path,
          method: req.method,
        });

        // Trigger security alert tracking for unauthorized access attempts
        recordUnauthorizedAttempt(tenantId, {
          userId: req.user?.id,
          userEmail: req.user?.email,
          role,
          permission,
          ip: req.ip,
          path: req.originalUrl || req.path,
        }).catch(() => {});

        return next(new ForbiddenError(`Forbidden: insufficient permissions (${permission} required)`));
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Express middleware requiring one of the specified roles.
 * @param {string[]} allowedRoles - List of allowed roles
 * @returns {Function} Express middleware
 */
export function requireRole(allowedRoles) {
  const list = Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles];
  return async (req, res, next) => {
    try {
      const tenantId = req.tenantId || req.tenant?.id;
      if (!tenantId) {
        return next(new UnauthorizedError('Authentication and workspace context required'));
      }

      const role = req.workspaceRole || (req.user ? ROLES.VIEWER : ROLES.DEVELOPER);

      if (!hasRole(role, list)) {
        logger.warn('Access denied: role not permitted', {
          userId: req.user?.id,
          tenantId,
          role,
          allowedRoles: list,
          path: req.originalUrl || req.path,
          method: req.method,
        });

        recordUnauthorizedAttempt(tenantId, {
          userId: req.user?.id,
          userEmail: req.user?.email,
          role,
          allowedRoles: list,
          ip: req.ip,
          path: req.originalUrl || req.path,
        }).catch(() => {});

        return next(new ForbiddenError(`Forbidden: requires one of [${list.join(', ')}] role`));
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Express middleware to prevent cross-tenant parameter tampering.
 * Verifies that any tenantId in route params, query or body matches the authenticated tenant context.
 */
export function enforceTenantIsolation(req, res, next) {
  const authenticatedTenantId = req.tenantId || req.tenant?.id;
  const paramTenantId = req.params?.tenantId || req.params?.tenant_id;
  const queryTenantId = req.query?.tenantId || req.query?.tenant_id;
  const bodyTenantId = req.body?.tenantId || req.body?.tenant_id;

  const targetTenantId = paramTenantId || queryTenantId || bodyTenantId;

  if (targetTenantId && authenticatedTenantId && targetTenantId !== authenticatedTenantId) {
    logger.error('Cross-tenant parameter tampering detected', {
      authenticatedTenantId,
      targetTenantId,
      ip: req.ip,
      path: req.originalUrl || req.path,
    });
    return next(new ForbiddenError('Access to other tenant resources is forbidden'));
  }

  next();
}

export default {
  ROLES,
  PERMISSIONS,
  normalizeRole,
  hasPermission,
  hasRole,
  requirePermission,
  requireRole,
  enforceTenantIsolation,
};
