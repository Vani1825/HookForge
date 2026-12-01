import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import auditRouter from '../../src/routes/audit.js';
import securityRouter from '../../src/routes/security.js';
import authRouter from '../../src/routes/auth.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { ROLES } from '../../src/middleware/rbac.js';

// Mock services
const { mockAuditService, mockSecurityAlertService, mockAuthService } = vi.hoisted(() => {
  return {
    mockAuditService: {
      getAuditHistory: vi.fn(),
      recordAuditEvent: vi.fn(),
      AUDIT_ACTIONS: {
        API_KEY_ROTATED: 'API_KEY_ROTATED',
      },
    },
    mockSecurityAlertService: {
      listAlerts: vi.fn(),
      getSecuritySummary: vi.fn(),
      acknowledgeAlert: vi.fn(),
      resolveAlert: vi.fn(),
      recordUnauthorizedAttempt: vi.fn().mockResolvedValue(),
      recordFailedLogin: vi.fn().mockResolvedValue(),
      recordRevokedKeyUsage: vi.fn().mockResolvedValue(),
      recordPrivilegeChangeAlert: vi.fn().mockResolvedValue(),
    },
    mockAuthService: {
      rotateApiKeyForTenant: vi.fn(),
      listMembersForTenant: vi.fn(),
      inviteMemberToTenant: vi.fn(),
      updateMemberRoleInTenant: vi.fn(),
      removeMemberFromTenant: vi.fn(),
    },
  };
});

vi.mock('../../src/services/security/auditService.js', () => ({
  default: mockAuditService,
  ...mockAuditService,
}));

vi.mock('../../src/services/security/securityAlertService.js', () => ({
  default: mockSecurityAlertService,
  ...mockSecurityAlertService,
}));

vi.mock('../../src/services/auth/authService.js', () => ({
  default: mockAuthService,
  ...mockAuthService,
}));

// Mock sessionAuth so it respects test headers
vi.mock('../../src/middleware/sessionAuth.js', () => ({
  requireSessionAuth: (req, res, next) => {
    if (req.headers['x-unauthenticated']) {
      return res.status(401).json({ error: 'Authentication session required' });
    }
    req.tenantId = req.headers['x-tenant-id'] || 'tenant-123';
    req.workspaceRole = req.headers['x-role'] || ROLES.ADMIN;
    req.user = { id: 'usr-1', email: 'admin@hookforge.com' };
    next();
  },
  optionalSessionAuth: (req, res, next) => next(),
}));

// Build Express test app
function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());

  // Inject default tenant context for routes that use requirePermission directly without sessionAuth
  app.use((req, res, next) => {
    if (!req.headers['x-unauthenticated']) {
      req.tenantId = req.headers['x-tenant-id'] || 'tenant-123';
      req.workspaceRole = req.headers['x-role'] || ROLES.ADMIN;
      req.user = { id: 'usr-1', email: 'admin@hookforge.com' };
    }
    next();
  });

  app.use('/auth', authRouter);
  app.use('/audit-logs', auditRouter);
  app.use('/security', securityRouter);
  app.use(errorHandler);

  return app;
}

describe('RBAC, Audit Logs, and Security Routes', () => {
  let app;
  const validKeyUuid = 'b2000000-0000-4000-8000-000000000002';
  const validUserUuid = 'c3000000-0000-4000-8000-000000000003';
  const validAlertUuid = 'a1000000-0000-4000-8000-000000000001';

  beforeEach(() => {
    vi.clearAllMocks();
    app = createTestApp();
  });

  describe('GET /audit-logs', () => {
    it('returns paginated audit logs for authorized user', async () => {
      mockAuditService.getAuditHistory.mockResolvedValue({
        items: [
          {
            id: 'aud-1',
            tenant_id: 'tenant-123',
            action: 'ENDPOINT_CREATED',
            status: 'SUCCESS',
            created_at: new Date().toISOString(),
          },
        ],
        total: 1,
      });

      const res = await request(app)
        .get('/audit-logs?action=ENDPOINT_CREATED')
        .set('x-role', ROLES.DEVELOPER);

      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.total).toBe(1);
      expect(mockAuditService.getAuditHistory).toHaveBeenCalledWith(
        'tenant-123',
        expect.objectContaining({ action: 'ENDPOINT_CREATED' })
      );
    });

    it('rejects unauthenticated request with 401', async () => {
      const res = await request(app)
        .get('/audit-logs')
        .set('x-unauthenticated', 'true');

      expect(res.status).toBe(401);
    });
  });

  describe('Security Alerts Routes (/security)', () => {
    it('GET /security/summary returns active alert counts', async () => {
      mockSecurityAlertService.getSecuritySummary.mockResolvedValue({
        total_active: 2,
        critical_count: 1,
        high_count: 1,
        medium_count: 0,
        low_count: 0,
      });

      const res = await request(app)
        .get('/security/summary')
        .set('x-role', ROLES.ADMIN);

      expect(res.status).toBe(200);
      expect(res.body.total_active).toBe(2);
      expect(res.body.critical_count).toBe(1);
    });

    it('GET /security/alerts returns list of alerts', async () => {
      mockSecurityAlertService.listAlerts.mockResolvedValue({
        items: [
          { id: validAlertUuid, title: 'Brute force spike', severity: 'HIGH', status: 'ACTIVE' },
        ],
        total: 1,
      });

      const res = await request(app)
        .get('/security/alerts')
        .set('x-role', ROLES.ADMIN);

      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
    });

    it('PATCH /security/alerts/:id/acknowledge updates alert status', async () => {
      mockSecurityAlertService.acknowledgeAlert.mockResolvedValue({
        id: validAlertUuid,
        status: 'ACKNOWLEDGED',
      });

      const res = await request(app)
        .patch(`/security/alerts/${validAlertUuid}/acknowledge`)
        .set('x-role', ROLES.ADMIN);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ACKNOWLEDGED');
      expect(mockSecurityAlertService.acknowledgeAlert).toHaveBeenCalledWith(validAlertUuid, 'tenant-123');
    });

    it('PATCH /security/alerts/:id/resolve updates alert to resolved', async () => {
      mockSecurityAlertService.resolveAlert.mockResolvedValue({
        id: validAlertUuid,
        status: 'RESOLVED',
      });

      const res = await request(app)
        .patch(`/security/alerts/${validAlertUuid}/resolve`)
        .set('x-role', ROLES.ADMIN);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('RESOLVED');
      expect(mockSecurityAlertService.resolveAlert).toHaveBeenCalledWith(
        validAlertUuid,
        'tenant-123',
        'usr-1'
      );
    });
  });

  describe('API Key Rotation (POST /auth/api-keys/:id/rotate)', () => {
    it('allows Admin to rotate key, revokes previous and returns new secret', async () => {
      mockAuthService.rotateApiKeyForTenant.mockResolvedValue({
        apiKey: 'whkey_newRotatedPlainSecret',
        keyItem: {
          id: validKeyUuid,
          name: 'Prod Ingestion',
          key_prefix: 'whkey_newRota',
        },
      });

      const res = await request(app)
        .post(`/auth/api-keys/${validKeyUuid}/rotate`)
        .set('x-role', ROLES.ADMIN)
        .send({ name: 'Prod Ingestion' });

      expect(res.status).toBe(200);
      expect(res.body.apiKey).toBe('whkey_newRotatedPlainSecret');
      expect(res.body.keyItem.id).toBe(validKeyUuid);
      expect(mockAuthService.rotateApiKeyForTenant).toHaveBeenCalledWith(
        validKeyUuid,
        'tenant-123',
        'Prod Ingestion',
        expect.any(Object)
      );
    });

    it('denies Viewer from rotating API key with 403 Forbidden', async () => {
      const res = await request(app)
        .post(`/auth/api-keys/${validKeyUuid}/rotate`)
        .set('x-role', ROLES.VIEWER)
        .send({});

      expect(res.status).toBe(403);
      expect(mockAuthService.rotateApiKeyForTenant).not.toHaveBeenCalled();
    });
  });

  describe('Workspace Members Management (/auth/members)', () => {
    it('GET /auth/members lists members for authorized roles', async () => {
      mockAuthService.listMembersForTenant.mockResolvedValue([
        { id: 'wm-1', user_id: 'u-1', role: 'ADMIN', email: 'admin@hookforge.com' },
        { id: 'wm-2', user_id: 'u-2', role: 'DEVELOPER', email: 'dev@hookforge.com' },
      ]);

      const res = await request(app)
        .get('/auth/members')
        .set('x-role', ROLES.DEVELOPER);

      expect(res.status).toBe(200);
      expect(res.body.members).toHaveLength(2);
      expect(mockAuthService.listMembersForTenant).toHaveBeenCalledWith('tenant-123');
    });

    it('POST /auth/members invites a new member when caller has MEMBERS_MANAGE', async () => {
      mockAuthService.inviteMemberToTenant.mockResolvedValue({
        id: 'wm-new',
        tenant_id: 'tenant-123',
        role: 'DEVELOPER',
        user: { email: 'newdev@hookforge.com', fullName: 'New Dev' },
      });

      const res = await request(app)
        .post('/auth/members')
        .set('x-role', ROLES.ADMIN)
        .send({
          email: 'newdev@hookforge.com',
          role: 'DEVELOPER',
        });

      expect(res.status).toBe(201);
      expect(res.body.id).toBe('wm-new');
      expect(mockAuthService.inviteMemberToTenant).toHaveBeenCalledWith({
        tenantId: 'tenant-123',
        email: 'newdev@hookforge.com',
        role: 'DEVELOPER',
        actor: expect.any(Object),
      });
    });

    it('POST /auth/members rejects invitation attempt by Viewer with 403 Forbidden', async () => {
      const res = await request(app)
        .post('/auth/members')
        .set('x-role', ROLES.VIEWER)
        .send({
          email: 'hacker@example.com',
          role: 'ADMIN',
        });

      expect(res.status).toBe(403);
      expect(mockAuthService.inviteMemberToTenant).not.toHaveBeenCalled();
    });

    it('PATCH /auth/members/:id updates member role', async () => {
      mockAuthService.updateMemberRoleInTenant.mockResolvedValue({
        id: 'wm-target',
        user_id: validUserUuid,
        tenant_id: 'tenant-123',
        role: 'ADMIN',
      });

      const res = await request(app)
        .patch(`/auth/members/${validUserUuid}`)
        .set('x-role', ROLES.ADMIN)
        .send({ role: 'ADMIN' });

      expect(res.status).toBe(200);
      expect(res.body.role).toBe('ADMIN');
      expect(mockAuthService.updateMemberRoleInTenant).toHaveBeenCalledWith({
        tenantId: 'tenant-123',
        memberUserId: validUserUuid,
        newRole: 'ADMIN',
        actor: expect.any(Object),
      });
    });

    it('DELETE /auth/members/:id removes member from workspace', async () => {
      mockAuthService.removeMemberFromTenant.mockResolvedValue({ success: true, id: validUserUuid });

      const res = await request(app)
        .delete(`/auth/members/${validUserUuid}`)
        .set('x-role', ROLES.ADMIN);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(mockAuthService.removeMemberFromTenant).toHaveBeenCalledWith({
        tenantId: 'tenant-123',
        memberUserId: validUserUuid,
        actor: expect.any(Object),
      });
    });
  });
});
