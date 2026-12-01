import { describe, it, expect, vi } from 'vitest';
import {
  ROLES,
  PERMISSIONS,
  normalizeRole,
  hasPermission,
  hasRole,
  requirePermission,
  requireRole,
  enforceTenantIsolation,
} from '../../../src/middleware/rbac.js';

describe('RBAC Middleware and Permissions Matrix', () => {
  describe('normalizeRole', () => {
    it('normalizes valid roles to uppercase', () => {
      expect(normalizeRole('owner')).toBe(ROLES.OWNER);
      expect(normalizeRole('admin')).toBe(ROLES.ADMIN);
      expect(normalizeRole('developer')).toBe(ROLES.DEVELOPER);
      expect(normalizeRole('viewer')).toBe(ROLES.VIEWER);
    });

    it('maps legacy MEMBER to DEVELOPER', () => {
      expect(normalizeRole('member')).toBe(ROLES.DEVELOPER);
      expect(normalizeRole('MEMBER')).toBe(ROLES.DEVELOPER);
    });

    it('defaults invalid or empty roles to VIEWER', () => {
      expect(normalizeRole(null)).toBe(ROLES.VIEWER);
      expect(normalizeRole('')).toBe(ROLES.VIEWER);
      expect(normalizeRole('UNKNOWN_ROLE')).toBe(ROLES.VIEWER);
    });
  });

  describe('hasPermission', () => {
    it('OWNER holds all workspace permissions', () => {
      Object.values(PERMISSIONS).forEach((perm) => {
        expect(hasPermission(ROLES.OWNER, perm)).toBe(true);
      });
    });

    it('ADMIN holds management permissions but not WORKSPACE_DELETE', () => {
      expect(hasPermission(ROLES.ADMIN, PERMISSIONS.WORKSPACE_UPDATE)).toBe(true);
      expect(hasPermission(ROLES.ADMIN, PERMISSIONS.MEMBERS_MANAGE)).toBe(true);
      expect(hasPermission(ROLES.ADMIN, PERMISSIONS.API_KEYS_MANAGE)).toBe(true);
      expect(hasPermission(ROLES.ADMIN, PERMISSIONS.ENDPOINTS_WRITE)).toBe(true);
      expect(hasPermission(ROLES.ADMIN, PERMISSIONS.DELIVERIES_REPLAY)).toBe(true);
      expect(hasPermission(ROLES.ADMIN, PERMISSIONS.WORKSPACE_DELETE)).toBe(false);
    });

    it('DEVELOPER can configure endpoints and replay deliveries but cannot manage members or keys', () => {
      expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.ENDPOINTS_WRITE)).toBe(true);
      expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.ENDPOINTS_DELETE)).toBe(true);
      expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.DELIVERIES_REPLAY)).toBe(true);
      expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.EVENTS_WRITE)).toBe(true);
      expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.MEMBERS_MANAGE)).toBe(false);
      expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.API_KEYS_MANAGE)).toBe(false);
    });

    it('VIEWER holds read-only permissions and is denied all write operations', () => {
      expect(hasPermission(ROLES.VIEWER, PERMISSIONS.ENDPOINTS_READ)).toBe(true);
      expect(hasPermission(ROLES.VIEWER, PERMISSIONS.AUDIT_LOGS_READ)).toBe(true);
      expect(hasPermission(ROLES.VIEWER, PERMISSIONS.ENDPOINTS_WRITE)).toBe(false);
      expect(hasPermission(ROLES.VIEWER, PERMISSIONS.ENDPOINTS_DELETE)).toBe(false);
      expect(hasPermission(ROLES.VIEWER, PERMISSIONS.EVENTS_WRITE)).toBe(false);
      expect(hasPermission(ROLES.VIEWER, PERMISSIONS.DELIVERIES_REPLAY)).toBe(false);
      expect(hasPermission(ROLES.VIEWER, PERMISSIONS.MEMBERS_MANAGE)).toBe(false);
      expect(hasPermission(ROLES.VIEWER, PERMISSIONS.API_KEYS_MANAGE)).toBe(false);
    });
  });

  describe('hasRole', () => {
    it('matches allowed roles correctly', () => {
      expect(hasRole(ROLES.ADMIN, [ROLES.OWNER, ROLES.ADMIN])).toBe(true);
      expect(hasRole(ROLES.VIEWER, [ROLES.OWNER, ROLES.ADMIN])).toBe(false);
      expect(hasRole('member', [ROLES.DEVELOPER])).toBe(true);
    });
  });

  describe('requirePermission middleware', () => {
    it('calls next() when user role possesses required permission', async () => {
      const middleware = requirePermission(PERMISSIONS.ENDPOINTS_WRITE);
      const req = {
        tenantId: 'tenant-123',
        workspaceRole: ROLES.DEVELOPER,
      };
      const res = {};
      const next = vi.fn();

      await middleware(req, res, next);
      expect(next).toHaveBeenCalledWith();
    });

    it('rejects with 401 UnauthorizedError when no tenant context is present', async () => {
      const middleware = requirePermission(PERMISSIONS.ENDPOINTS_READ);
      const req = {};
      const res = {};
      const next = vi.fn();

      await middleware(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(401);
    });

    it('rejects with 403 ForbiddenError when user has insufficient role permission', async () => {
      const middleware = requirePermission(PERMISSIONS.MEMBERS_MANAGE);
      const req = {
        tenantId: 'tenant-123',
        workspaceRole: ROLES.VIEWER,
        user: { id: 'u-1', email: 'viewer@example.com' },
      };
      const res = {};
      const next = vi.fn();

      await middleware(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(403);
      expect(err.message).toContain('insufficient permissions');
    });
  });

  describe('requireRole middleware', () => {
    it('allows request when user has one of allowed roles', async () => {
      const middleware = requireRole([ROLES.OWNER, ROLES.ADMIN]);
      const req = {
        tenantId: 'tenant-123',
        workspaceRole: ROLES.ADMIN,
      };
      const res = {};
      const next = vi.fn();

      await middleware(req, res, next);
      expect(next).toHaveBeenCalledWith();
    });

    it('rejects with 403 ForbiddenError when user role is not in allowed list', async () => {
      const middleware = requireRole([ROLES.OWNER, ROLES.ADMIN]);
      const req = {
        tenantId: 'tenant-123',
        workspaceRole: ROLES.DEVELOPER,
        user: { id: 'u-2', email: 'dev@example.com' },
      };
      const res = {};
      const next = vi.fn();

      await middleware(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(403);
      expect(err.message).toContain('requires one of [OWNER, ADMIN] role');
    });
  });

  describe('enforceTenantIsolation middleware', () => {
    it('passes when no cross-tenant parameters are supplied', () => {
      const req = {
        tenantId: 'tenant-abc',
        params: {},
        query: {},
        body: {},
      };
      const res = {};
      const next = vi.fn();

      enforceTenantIsolation(req, res, next);
      expect(next).toHaveBeenCalledWith();
    });

    it('passes when target tenantId matches authenticated tenantId', () => {
      const req = {
        tenantId: 'tenant-abc',
        params: { tenantId: 'tenant-abc' },
        query: {},
        body: {},
      };
      const res = {};
      const next = vi.fn();

      enforceTenantIsolation(req, res, next);
      expect(next).toHaveBeenCalledWith();
    });

    it('blocks request with 403 when params.tenantId mismatches authenticated context', () => {
      const req = {
        tenantId: 'tenant-abc',
        params: { tenantId: 'tenant-tampered' },
        query: {},
        body: {},
      };
      const res = {};
      const next = vi.fn();

      enforceTenantIsolation(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(403);
      expect(err.message).toContain('Access to other tenant resources is forbidden');
    });

    it('blocks request with 403 when query.tenant_id mismatches authenticated context', () => {
      const req = {
        tenantId: 'tenant-abc',
        params: {},
        query: { tenant_id: 'tenant-other' },
        body: {},
      };
      const res = {};
      const next = vi.fn();

      enforceTenantIsolation(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(403);
    });

    it('blocks request with 403 when body.tenantId mismatches authenticated context', () => {
      const req = {
        tenantId: 'tenant-abc',
        params: {},
        query: {},
        body: { tenantId: 'tenant-hacked' },
      };
      const res = {};
      const next = vi.fn();

      enforceTenantIsolation(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(403);
    });
  });
});
