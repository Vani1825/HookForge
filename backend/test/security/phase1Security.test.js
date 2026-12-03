/**
 * Phase 1 Security Regression Tests
 * Covers F-01 through F-05:
 * - F-01: Unauthenticated metrics access blocked (no default-tenant fallback)
 * - F-02: Metrics tenant validation, cross-tenant isolation, and RBAC
 * - F-03 & F-04: Auth endpoint rate limiting, unknown email/username throttling,
 *                account non-enumeration, resetToken non-disclosure, and privilege escalation
 * - F-05: Template and delivery route tenant isolation and RBAC enforcement
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';

const {
  mockTenantRepo,
  mockApiKeyRepo,
  mockUserRepo,
  mockMembershipRepo,
  mockSessionRepo,
  mockTokenRepo,
  mockMetricsService,
  mockAnalyticsService,
  mockTemplateService,
  mockDeliveryService,
  mockSecurityAlertService,
  mockAuditService,
} = vi.hoisted(() => ({
  mockTenantRepo: {
    findByApiKeyHash: vi.fn(),
    findFirst: vi.fn(),
  },
  mockApiKeyRepo: {
    findByKeyHash: vi.fn(),
    findActiveByKeyHash: vi.fn(),
    listByTenantId: vi.fn(),
    createApiKey: vi.fn(),
    revokeApiKey: vi.fn(),
    rotateApiKey: vi.fn(),
  },
  mockUserRepo: {
    findByEmail: vi.fn(),
    createUser: vi.fn(),
    updatePassword: vi.fn(),
  },
  mockMembershipRepo: {
    findWorkspacesByUserId: vi.fn(),
    findByUserAndTenant: vi.fn(),
    updateMembershipRole: vi.fn(),
    removeMembership: vi.fn(),
    countOwnersForTenant: vi.fn(),
    createMembership: vi.fn(),
  },
  mockSessionRepo: {
    createSession: vi.fn(),
    findActiveSession: vi.fn(),
    revokeSession: vi.fn(),
    revokeAllUserSessions: vi.fn(),
  },
  mockTokenRepo: {
    createPasswordResetToken: vi.fn(),
    findValidPasswordResetToken: vi.fn(),
    markPasswordResetTokenUsed: vi.fn(),
  },
  mockMetricsService: {
    getOverview: vi.fn(),
    getTimeSeries: vi.fn(),
    getStatusDistribution: vi.fn(),
    getWorkerHealth: vi.fn(),
    getQueueMetrics: vi.fn(),
  },
  mockAnalyticsService: {
    getEndpointBreakdown: vi.fn(),
  },
  mockTemplateService: {
    create: vi.fn(),
    list: vi.fn(),
    getById: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    applyTemplate: vi.fn(),
    createEndpointFromTemplate: vi.fn(),
  },
  mockDeliveryService: {
    queryDeliveries: vi.fn(),
    getDeliveryById: vi.fn(),
    getDeliveryAttempts: vi.fn(),
    getDeliveryLogs: vi.fn(),
    getScheduledDeliveries: vi.fn(),
    getScheduledDeliveryById: vi.fn(),
    scheduleDelivery: vi.fn(),
    replayDelivery: vi.fn(),
    bulkReplayDeliveries: vi.fn(),
    resendDelivery: vi.fn(),
    cancelScheduledDelivery: vi.fn(),
  },
  mockSecurityAlertService: {
    recordUnauthorizedAttempt: vi.fn().mockResolvedValue(),
    recordFailedLogin: vi.fn().mockResolvedValue(),
    recordRevokedKeyUsage: vi.fn().mockResolvedValue(),
    recordPrivilegeChangeAlert: vi.fn().mockResolvedValue(),
  },
  mockAuditService: {
    recordAuditEvent: vi.fn().mockResolvedValue(),
    AUDIT_ACTIONS: {
      AUTH_LOGIN_FAILED: 'AUTH_LOGIN_FAILED',
      AUTH_LOGIN_SUCCESS: 'AUTH_LOGIN_SUCCESS',
      AUTH_LOGOUT: 'AUTH_LOGOUT',
      MEMBER_ROLE_UPDATED: 'MEMBER_ROLE_UPDATED',
      MEMBER_REMOVED: 'MEMBER_REMOVED',
      MEMBER_INVITED: 'MEMBER_INVITED',
      DELIVERY_REPLAY_TRIGGERED: 'DELIVERY_REPLAY_TRIGGERED',
    },
  },
}));

vi.mock('../../src/repositories/jdbc/tenantRepository.js', () => ({
  default: mockTenantRepo,
}));
vi.mock('../../src/repositories/jdbc/apiKeyRepository.js', () => ({
  default: mockApiKeyRepo,
}));
vi.mock('../../src/repositories/jdbc/userRepository.js', () => ({
  default: mockUserRepo,
}));
vi.mock('../../src/repositories/jdbc/workspaceMembershipRepository.js', () => ({
  default: mockMembershipRepo,
}));
vi.mock('../../src/repositories/jdbc/sessionRepository.js', () => ({
  default: mockSessionRepo,
}));
vi.mock('../../src/repositories/jdbc/tokenRepository.js', () => ({
  default: mockTokenRepo,
}));
vi.mock('../../src/services/metrics/metricsService.js', () => ({
  default: mockMetricsService,
}));
vi.mock('../../src/services/analytics/analyticsService.js', () => ({
  default: mockAnalyticsService,
}));
vi.mock('../../src/services/template/templateService.js', () => ({
  default: mockTemplateService,
}));
vi.mock('../../src/services/delivery/deliveryService.js', () => ({
  default: mockDeliveryService,
}));
vi.mock('../../src/services/security/securityAlertService.js', () => ({
  default: mockSecurityAlertService,
  ...mockSecurityAlertService,
}));
vi.mock('../../src/services/security/auditService.js', () => ({
  default: mockAuditService,
  ...mockAuditService,
}));

import app from '../../src/app.js';
import metricsRouter from '../../src/routes/metrics.js';
import templatesRouter from '../../src/routes/templates.js';
import deliveriesRouter from '../../src/routes/deliveries.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { defaultRateLimitStore } from '../../src/services/rateLimit/rateLimitStore.js';
import { ROLES, enforceTenantIsolation } from '../../src/middleware/rbac.js';
import * as authService from '../../src/services/auth/authService.js';

describe('Phase 1 Backend Security Regression Suite', () => {
  const tenantA = '11111111-1111-4111-8111-111111111111';
  const tenantB = '22222222-2222-4222-8222-222222222222';
  const templateUuid = '33333333-3333-4333-8333-333333333333';
  const deliveryUuid = '44444444-4444-4444-8444-444444444444';
  const targetUserUuid = '55555555-5555-4555-8555-555555555555';

  beforeEach(async () => {
    vi.clearAllMocks();
    await defaultRateLimitStore.reset();
    mockTenantRepo.findByApiKeyHash.mockResolvedValue(null);
    mockTenantRepo.findFirst.mockResolvedValue({ id: tenantA, name: 'Default Tenant' });
    mockApiKeyRepo.findActiveByKeyHash.mockResolvedValue(null);
    mockApiKeyRepo.findByKeyHash.mockResolvedValue(null);
    mockUserRepo.findByEmail.mockResolvedValue(null);
    mockMembershipRepo.findWorkspacesByUserId.mockResolvedValue([]);
    mockSessionRepo.findActiveSession.mockResolvedValue(null);
  });

  describe('F-01 & F-02: Metrics Authentication, Tenant Isolation & RBAC', () => {
    it('rejects unauthenticated requests to all /metrics endpoints with 401 and never invokes findFirst()', async () => {
      const paths = [
        '/metrics',
        '/metrics/overview',
        '/metrics/timeseries',
        '/metrics/distribution',
        '/metrics/endpoints',
        '/metrics/workers',
        '/metrics/queue',
        '/metrics/prometheus',
      ];

      for (const path of paths) {
        const res = await request(app).get(path);
        expect(res.status, `Expected 401 for unauthenticated GET ${path}`).toBe(401);
        expect(mockTenantRepo.findFirst).not.toHaveBeenCalled();
        expect(mockMetricsService.getOverview).not.toHaveBeenCalled();
        expect(mockMetricsService.getQueueMetrics).not.toHaveBeenCalled();
      }
    });

    it('rejects direct /metrics router requests missing authenticated tenantId with 401', async () => {
      const bareApp = express();
      bareApp.use(express.json());
      // Simulate bypass of apiKeyAuth where req.tenantId is unset by overriding req.headers
      bareApp.use('/metrics', (req, res, next) => {
        // Test handler guard directly by attaching a mock next-less context after permission check
        next();
      }, metricsRouter);
      bareApp.use(errorHandler);

      const res = await request(bareApp).get('/metrics');
      expect(res.status).toBe(401);
      expect(mockMetricsService.getOverview).not.toHaveBeenCalled();
    });

    it('blocks cross-tenant query parameter tampering on /metrics routes with 403', async () => {
      mockTenantRepo.findByApiKeyHash.mockResolvedValue({ id: tenantA, name: 'Tenant A' });

      const res = await request(app)
        .get(`/metrics?tenantId=${tenantB}`)
        .set('Authorization', 'Bearer whkey_tenant_a_valid');

      expect(res.status).toBe(403);
      expect(mockMetricsService.getOverview).not.toHaveBeenCalled();

      const queueRes = await request(app)
        .get(`/metrics/queue?tenant_id=${tenantB}`)
        .set('Authorization', 'Bearer whkey_tenant_a_valid');

      expect(queueRes.status).toBe(403);
      expect(mockMetricsService.getQueueMetrics).not.toHaveBeenCalled();
    });

    it('blocks session users requesting an unauthorized X-Tenant-Id workspace on /metrics with 403', async () => {
      mockSessionRepo.findActiveSession.mockResolvedValue({
        user_id: 'usr-1',
        full_name: 'Alice',
        email: 'alice@example.com',
        user_status: 'ACTIVE',
      });
      mockMembershipRepo.findWorkspacesByUserId.mockResolvedValue([
        { id: tenantA, name: 'Workspace A', role: ROLES.VIEWER },
      ]);

      const res = await request(app)
        .get('/metrics')
        .set('X-Session-Token', 'valid-session-token')
        .set('X-Tenant-Id', tenantB);

      expect(res.status).toBe(403);
      expect(mockMetricsService.getOverview).not.toHaveBeenCalled();
    });

    it('allows authenticated tenant access to /metrics and scopes queries strictly to authenticated tenant', async () => {
      mockTenantRepo.findByApiKeyHash.mockResolvedValue({ id: tenantA, name: 'Tenant A' });
      mockMetricsService.getOverview.mockResolvedValue({ totalEvents: 5 });
      mockMetricsService.getTimeSeries.mockResolvedValue([]);
      mockMetricsService.getStatusDistribution.mockResolvedValue([]);

      const res = await request(app)
        .get('/metrics')
        .set('Authorization', 'Bearer whkey_tenant_a_valid');

      expect(res.status).toBe(200);
      expect(mockMetricsService.getOverview).toHaveBeenCalledWith(tenantA, expect.any(Object));
    });
  });

  describe('F-03 & F-04: Auth Endpoint Rate Limiting, Non-Enumeration & Privilege Escalation', () => {
    it('throttles repeated failed login attempts for the SAME unknown email per account before another DB lookup', async () => {
      mockUserRepo.findByEmail.mockResolvedValue(null);
      const targetUnknownEmail = 'same-unknown-target@example.com';

      for (let i = 0; i < 10; i++) {
        const res = await request(app)
          .post('/auth/login')
          .send({ email: targetUnknownEmail, password: `WrongPassword-${i}!` });
        expect(res.status).toBe(401);
        expect(res.body.error.message).toBe('Invalid email or password');
      }

      // Reset IP-scoped buckets only to simulate a request for the same unknown email arriving from a different IP;
      // the per-account failure counter ('auth_account_fail') must still block subsequent attempts.
      await defaultRateLimitStore.reset('auth_fail');
      await defaultRateLimitStore.reset('auth_login');
      mockUserRepo.findByEmail.mockClear();

      const accountBlockedRes = await request(app)
        .post('/auth/login')
        .send({ email: targetUnknownEmail, password: 'WrongPassword-11!' });

      expect(accountBlockedRes.status).toBe(429);
      expect(accountBlockedRes.headers['retry-after']).toBeDefined();
      expect(mockUserRepo.findByEmail).not.toHaveBeenCalled();

      // A different unknown email is not blocked by the first account's counter
      const otherEmailRes = await request(app)
        .post('/auth/login')
        .send({ email: 'different-unknown@example.com', password: 'WrongPassword-1!' });

      expect(otherEmailRes.status).toBe(401);
      expect(mockUserRepo.findByEmail).toHaveBeenCalledTimes(1);
    });

    it('throttles repeated failed login attempts across varying unknown emails by IP before DB lookup', async () => {
      mockUserRepo.findByEmail.mockResolvedValue(null);

      for (let i = 0; i < 10; i++) {
        const res = await request(app)
          .post('/auth/login')
          .send({ email: `unknown-${i}@example.com`, password: 'WrongPassword123!' });
        expect(res.status).toBe(401);
        expect(res.body.error.message).toBe('Invalid email or password');
      }

      mockUserRepo.findByEmail.mockClear();

      const blockedRes = await request(app)
        .post('/auth/login')
        .send({ email: 'unknown-11@example.com', password: 'WrongPassword123!' });

      expect(blockedRes.status).toBe(429);
      expect(blockedRes.headers['retry-after']).toBeDefined();
      expect(mockUserRepo.findByEmail).not.toHaveBeenCalled();
    });

    it('throttles login floods even with malformed payloads / invalid emails via authEndpointRateLimiter', async () => {
      for (let i = 0; i < 20; i++) {
        const res = await request(app)
          .post('/auth/login')
          .send({ email: 'not-an-email', password: '' });
        expect([400, 429]).toContain(res.status);
      }

      const res21 = await request(app)
        .post('/auth/login')
        .send({ email: 'not-an-email', password: '' });

      expect(res21.status).toBe(429);
    });

    it('performs dummy bcrypt comparison for unknown users during login', async () => {
      const compareSpy = vi.spyOn(bcrypt, 'compare').mockResolvedValue(false);
      mockUserRepo.findByEmail.mockResolvedValue(null);

      await expect(
        authService.login({ email: 'nobody@example.com', password: 'SomePassword123!' })
      ).rejects.toThrow('Invalid email or password');

      expect(compareSpy).toHaveBeenCalledTimes(1);
      compareSpy.mockRestore();
    });

    it('enforces authentication and rate-limiting consistently across /auth, /api/auth, and /api/v1/auth aliases', async () => {
      const prefixes = ['/auth', '/api/auth', '/api/v1/auth'];

      for (const prefix of prefixes) {
        await defaultRateLimitStore.reset();
        mockUserRepo.findByEmail.mockResolvedValue(null);

        // Unauthenticated /me rejected with 401
        const unauthMe = await request(app).get(`${prefix}/me`);
        expect(unauthMe.status).toBe(401);

        // Valid session /me succeeds with 200
        mockSessionRepo.findActiveSession.mockResolvedValueOnce({
          user_id: 'usr-alias',
          full_name: 'Alias User',
          email: 'alias@example.com',
          user_status: 'ACTIVE',
        });
        mockMembershipRepo.findWorkspacesByUserId.mockResolvedValueOnce([
          { id: tenantA, name: 'Workspace A', role: ROLES.OWNER },
        ]);
        const validMe = await request(app)
          .get(`${prefix}/me`)
          .set('X-Session-Token', 'valid-alias-token');
        expect(validMe.status).toBe(200);
        expect(validMe.body.user.email).toBe('alias@example.com');

        // Password reset never returns resetToken across aliases
        const resetRes = await request(app)
          .post(`${prefix}/password-reset/request`)
          .send({ email: 'unknown-alias@example.com' });
        expect(resetRes.status).toBe(200);
        expect(resetRes.body.resetToken).toBeUndefined();

        // Login brute-force protection returns 429 on 11th failed login
        for (let i = 0; i < 10; i++) {
          const failRes = await request(app)
            .post(`${prefix}/login`)
            .send({ email: 'target-alias@example.com', password: 'BadPassword!' });
          expect(failRes.status).toBe(401);
        }
        const blockedLogin = await request(app)
          .post(`${prefix}/login`)
          .send({ email: 'target-alias@example.com', password: 'BadPassword!' });
        expect(blockedLogin.status).toBe(429);
      }
    });

    it('throttles /auth/register floods with 429 Too Many Requests', async () => {
      for (let i = 0; i < 20; i++) {
        await request(app)
          .post('/auth/register')
          .send({ fullName: '', email: 'bad', password: '123' });
      }

      const blockedRes = await request(app)
        .post('/auth/register')
        .send({
          fullName: 'Attacker',
          email: 'flood@example.com',
          password: 'ValidPassword123!',
        });

      expect(blockedRes.status).toBe(429);
      expect(blockedRes.headers['retry-after']).toBeDefined();
    });

    it('returns identical response for known and unknown emails on /auth/password-reset/request, never leaks resetToken, and rate-limits floods', async () => {
      mockTokenRepo.createPasswordResetToken.mockResolvedValue({ id: 'tok-1' });

      // Unknown email
      mockUserRepo.findByEmail.mockResolvedValueOnce(null);
      const unknownRes = await request(app)
        .post('/auth/password-reset/request')
        .send({ email: 'unknown@example.com' });

      // Existing email
      mockUserRepo.findByEmail.mockResolvedValueOnce({
        id: 'usr-existing',
        email: 'existing@example.com',
        status: 'ACTIVE',
      });
      const knownRes = await request(app)
        .post('/auth/password-reset/request')
        .send({ email: 'existing@example.com' });

      expect(unknownRes.status).toBe(200);
      expect(knownRes.status).toBe(200);
      expect(unknownRes.body).toEqual(knownRes.body);
      expect(knownRes.body.resetToken).toBeUndefined();

      // Exhaust remaining per-IP requests (20 total per window)
      for (let i = 0; i < 18; i++) {
        await request(app)
          .post('/auth/password-reset/request')
          .send({ email: `other-${i}@example.com` });
      }

      const throttledRes = await request(app)
        .post('/auth/password-reset/request')
        .send({ email: 'unknown-flood@example.com' });

      expect(throttledRes.status).toBe(429);
      expect(throttledRes.headers['retry-after']).toBeDefined();
    });

    it('throttles failed /auth/password-reset/confirm brute-force attempts with 429', async () => {
      mockTokenRepo.findValidPasswordResetToken.mockResolvedValue(null);

      for (let i = 0; i < 10; i++) {
        const res = await request(app)
          .post('/auth/password-reset/confirm')
          .send({ token: `bad-token-${i}`, newPassword: 'NewPassword123!' });
        expect(res.status).toBe(401);
      }

      const blockedRes = await request(app)
        .post('/auth/password-reset/confirm')
        .send({ token: 'bad-token-11', newPassword: 'NewPassword123!' });

      expect(blockedRes.status).toBe(429);
      expect(mockTokenRepo.findValidPasswordResetToken).toHaveBeenCalledTimes(10);
    });

    it('prevents ADMIN from escalating self or member to OWNER, or modifying/removing an OWNER', async () => {
      mockSessionRepo.findActiveSession.mockResolvedValue({
        user_id: 'usr-admin',
        full_name: 'Admin User',
        email: 'admin@example.com',
        user_status: 'ACTIVE',
      });
      mockMembershipRepo.findWorkspacesByUserId.mockResolvedValue([
        { id: tenantA, name: 'Workspace A', role: ROLES.ADMIN },
      ]);

      // Attempt to promote a developer to OWNER as ADMIN
      mockMembershipRepo.findByUserAndTenant.mockResolvedValue({
        id: 'mem-dev',
        user_id: targetUserUuid,
        tenant_id: tenantA,
        role: ROLES.DEVELOPER,
      });

      const promoteRes = await request(app)
        .patch(`/auth/members/${targetUserUuid}`)
        .set('X-Session-Token', 'valid-admin-session')
        .send({ role: ROLES.OWNER });

      expect(promoteRes.status).toBe(403);
      expect(mockMembershipRepo.updateMembershipRole).not.toHaveBeenCalled();

      // Attempt to demote an existing OWNER as ADMIN
      mockMembershipRepo.findByUserAndTenant.mockResolvedValue({
        id: 'mem-owner',
        user_id: targetUserUuid,
        tenant_id: tenantA,
        role: ROLES.OWNER,
      });

      const demoteOwnerRes = await request(app)
        .patch(`/auth/members/${targetUserUuid}`)
        .set('X-Session-Token', 'valid-admin-session')
        .send({ role: ROLES.VIEWER });

      expect(demoteOwnerRes.status).toBe(403);
      expect(mockMembershipRepo.updateMembershipRole).not.toHaveBeenCalled();

      // Attempt to remove an existing OWNER as ADMIN
      const removeOwnerRes = await request(app)
        .delete(`/auth/members/${targetUserUuid}`)
        .set('X-Session-Token', 'valid-admin-session');

      expect(removeOwnerRes.status).toBe(403);
      expect(mockMembershipRepo.removeMembership).not.toHaveBeenCalled();
    });

    it('allows OWNER users to perform permitted owner operations (invite ADMIN, assign/demote/remove OWNER, manage API keys)', async () => {
      mockSessionRepo.findActiveSession.mockResolvedValue({
        user_id: 'usr-owner',
        full_name: 'Workspace Owner',
        email: 'owner@example.com',
        user_status: 'ACTIVE',
      });
      mockMembershipRepo.findWorkspacesByUserId.mockResolvedValue([
        { id: tenantA, name: 'Workspace A', role: ROLES.OWNER },
      ]);

      // 1. OWNER invites a new ADMIN
      mockUserRepo.findByEmail.mockResolvedValue({
        id: targetUserUuid,
        full_name: 'New Admin',
        email: 'new-admin@example.com',
        status: 'ACTIVE',
      });
      mockMembershipRepo.createMembership.mockResolvedValue({
        id: 'mem-new-admin',
        user_id: targetUserUuid,
        tenant_id: tenantA,
        role: ROLES.ADMIN,
      });

      const inviteAdminRes = await request(app)
        .post('/auth/members')
        .set('X-Session-Token', 'valid-owner-session')
        .send({ email: 'new-admin@example.com', role: ROLES.ADMIN });
      expect(inviteAdminRes.status).toBe(201);
      expect(inviteAdminRes.body.role).toBe(ROLES.ADMIN);

      // 2. OWNER promotes a member to OWNER
      mockMembershipRepo.findByUserAndTenant.mockResolvedValue({
        id: 'mem-dev',
        user_id: targetUserUuid,
        tenant_id: tenantA,
        role: ROLES.DEVELOPER,
      });
      mockMembershipRepo.updateMembershipRole.mockResolvedValue({
        id: 'mem-dev',
        user_id: targetUserUuid,
        tenant_id: tenantA,
        role: ROLES.OWNER,
      });

      const promoteToOwnerRes = await request(app)
        .patch(`/auth/members/${targetUserUuid}`)
        .set('X-Session-Token', 'valid-owner-session')
        .send({ role: ROLES.OWNER });
      expect(promoteToOwnerRes.status).toBe(200);
      expect(promoteToOwnerRes.body.role).toBe(ROLES.OWNER);

      // 3. OWNER demotes another OWNER when multiple owners exist
      mockMembershipRepo.findByUserAndTenant.mockResolvedValue({
        id: 'mem-owner-2',
        user_id: targetUserUuid,
        tenant_id: tenantA,
        role: ROLES.OWNER,
      });
      mockMembershipRepo.countOwnersForTenant.mockResolvedValue(2);
      mockMembershipRepo.updateMembershipRole.mockResolvedValue({
        id: 'mem-owner-2',
        user_id: targetUserUuid,
        tenant_id: tenantA,
        role: ROLES.ADMIN,
      });

      const demoteOwnerRes = await request(app)
        .patch(`/auth/members/${targetUserUuid}`)
        .set('X-Session-Token', 'valid-owner-session')
        .send({ role: ROLES.ADMIN });
      expect(demoteOwnerRes.status).toBe(200);
      expect(demoteOwnerRes.body.role).toBe(ROLES.ADMIN);

      // 4. OWNER removes another OWNER when multiple owners exist
      mockMembershipRepo.removeMembership.mockResolvedValue(true);
      const removeOwnerRes = await request(app)
        .delete(`/auth/members/${targetUserUuid}`)
        .set('X-Session-Token', 'valid-owner-session');
      expect(removeOwnerRes.status).toBe(200);
      expect(removeOwnerRes.body.success).toBe(true);

      // 5. OWNER creates, rotates, and revokes workspace API keys
      const keyUuid = '66666666-6666-4666-8666-666666666666';
      mockApiKeyRepo.createApiKey.mockResolvedValue({
        id: keyUuid,
        tenant_id: tenantA,
        name: 'Owner Key',
        key_prefix: 'whkey_',
        created_at: new Date().toISOString(),
      });
      const createKeyRes = await request(app)
        .post('/auth/api-keys')
        .set('X-Session-Token', 'valid-owner-session')
        .send({ name: 'Owner Key' });
      expect(createKeyRes.status).toBe(201);

      mockApiKeyRepo.rotateApiKey.mockResolvedValue({
        id: '77777777-7777-4777-8777-777777777777',
        tenant_id: tenantA,
        name: 'Owner Key',
        key_prefix: 'whkey_',
        created_at: new Date().toISOString(),
        previousKeyId: keyUuid,
      });
      const rotateKeyRes = await request(app)
        .post(`/auth/api-keys/${keyUuid}/rotate`)
        .set('X-Session-Token', 'valid-owner-session')
        .send({});
      expect(rotateKeyRes.status).toBe(200);

      mockApiKeyRepo.revokeApiKey.mockResolvedValue(true);
      const revokeKeyRes = await request(app)
        .delete(`/auth/api-keys/${keyUuid}`)
        .set('X-Session-Token', 'valid-owner-session');
      expect(revokeKeyRes.status).toBe(200);
    });
  });

  describe('F-05: Template & Delivery Route Tenant Isolation & RBAC', () => {
    function createRoleApp(role, tenantId = tenantA) {
      const roleApp = express();
      roleApp.use(express.json());
      roleApp.use(cookieParser());
      roleApp.use((req, _res, next) => {
        if (role !== null) {
          req.tenantId = tenantId;
          req.user = { id: 'usr-1', email: 'user@example.com' };
          req.workspaceRole = role;
        }
        next();
      });
      roleApp.use('/templates', templatesRouter);
      roleApp.use('/deliveries', deliveriesRouter);
      roleApp.use(errorHandler);
      return roleApp;
    }

    it('rejects VIEWER attempts to create, update, delete templates or create endpoints from templates with 403', async () => {
      const viewerApp = createRoleApp(ROLES.VIEWER);

      const postRes = await request(viewerApp)
        .post('/templates')
        .send({ name: 'Unauthorized Template' });
      expect(postRes.status).toBe(403);

      const patchRes = await request(viewerApp)
        .patch(`/templates/${templateUuid}`)
        .send({ name: 'Updated' });
      expect(patchRes.status).toBe(403);

      const putRes = await request(viewerApp)
        .put(`/templates/${templateUuid}`)
        .send({ name: 'Updated' });
      expect(putRes.status).toBe(403);

      const deleteRes = await request(viewerApp)
        .delete(`/templates/${templateUuid}`);
      expect(deleteRes.status).toBe(403);

      const createEpRes = await request(viewerApp)
        .post(`/templates/${templateUuid}/create-endpoint`)
        .send({ url: 'https://example.com/hook' });
      expect(createEpRes.status).toBe(403);

      const getApplyCreateRes = await request(viewerApp)
        .get(`/templates/${templateUuid}/apply?create=true&url=https://example.com/hook`);
      expect(getApplyCreateRes.status).toBe(403);

      const postApplyCreateRes = await request(viewerApp)
        .post(`/templates/${templateUuid}/apply?create=true`)
        .send({ url: 'https://example.com/hook' });
      expect(postApplyCreateRes.status).toBe(403);

      expect(mockTemplateService.create).not.toHaveBeenCalled();
      expect(mockTemplateService.update).not.toHaveBeenCalled();
      expect(mockTemplateService.remove).not.toHaveBeenCalled();
      expect(mockTemplateService.createEndpointFromTemplate).not.toHaveBeenCalled();
    });

    it('allows VIEWER to read and preview (create=false) templates', async () => {
      const viewerApp = createRoleApp(ROLES.VIEWER);
      mockTemplateService.list.mockResolvedValue([]);
      mockTemplateService.applyTemplate.mockResolvedValue({ templateId: templateUuid });

      const listRes = await request(viewerApp).get('/templates');
      expect(listRes.status).toBe(200);

      const previewRes = await request(viewerApp).get(`/templates/${templateUuid}/apply`);
      expect(previewRes.status).toBe(200);
    });

    it('rejects unauthenticated requests to all protected /templates and /deliveries routes through real Express app middleware chain', async () => {
      const templateRoutes = [
        ['get', '/templates'],
        ['post', '/templates'],
        ['get', `/templates/${templateUuid}`],
        ['patch', `/templates/${templateUuid}`],
        ['put', `/templates/${templateUuid}`],
        ['delete', `/templates/${templateUuid}`],
        ['get', `/templates/${templateUuid}/apply`],
        ['post', `/templates/${templateUuid}/apply`],
        ['post', `/templates/${templateUuid}/create-endpoint`],
      ];

      for (const [method, path] of templateRoutes) {
        const res = await request(app)[method](path).send({});
        expect(res.status, `Expected 401 for unauthenticated ${method.toUpperCase()} ${path}`).toBe(401);
      }

      // Reset auth failure rate limit between route groups so later routes still return 401 rather than 429
      await defaultRateLimitStore.reset();

      const deliveryRoutes = [
        ['get', '/deliveries'],
        ['post', '/deliveries'],
        ['get', '/deliveries/scheduled'],
        ['get', `/deliveries/scheduled/${deliveryUuid}`],
        ['post', '/deliveries/schedule'],
        ['post', '/deliveries/scheduled'],
        ['post', '/deliveries/bulk-replay'],
        ['post', '/deliveries/replay'],
        ['get', `/deliveries/${deliveryUuid}`],
        ['get', `/deliveries/${deliveryUuid}/attempts`],
        ['get', `/deliveries/${deliveryUuid}/logs`],
        ['post', `/deliveries/${deliveryUuid}/replay`],
        ['post', `/deliveries/${deliveryUuid}/resend`],
        ['post', `/deliveries/${deliveryUuid}/cancel`],
        ['delete', `/deliveries/${deliveryUuid}`],
        ['post', `/deliveries/scheduled/${deliveryUuid}/cancel`],
        ['delete', `/deliveries/scheduled/${deliveryUuid}`],
      ];

      for (const [method, path] of deliveryRoutes) {
        await defaultRateLimitStore.reset();
        const res = await request(app)[method](path).send({});
        expect(res.status, `Expected 401 for unauthenticated ${method.toUpperCase()} ${path}`).toBe(401);
      }

      expect(mockTemplateService.list).not.toHaveBeenCalled();
      expect(mockTemplateService.create).not.toHaveBeenCalled();
      expect(mockDeliveryService.queryDeliveries).not.toHaveBeenCalled();
      expect(mockDeliveryService.cancelScheduledDelivery).not.toHaveBeenCalled();
    });

    it('blocks cross-tenant parameter tampering across route params, query params, and request body', async () => {
      // 1. Query and body parameter tampering through real Express app middleware chain
      mockTenantRepo.findByApiKeyHash.mockResolvedValue({ id: tenantA, name: 'Tenant A' });

      const queryTamperTemplates = await request(app)
        .get(`/templates?tenantId=${tenantB}`)
        .set('Authorization', 'Bearer whkey_tenant_a_valid');
      expect(queryTamperTemplates.status).toBe(403);

      const snakeQueryTamperDeliveries = await request(app)
        .get(`/deliveries?tenant_id=${tenantB}`)
        .set('Authorization', 'Bearer whkey_tenant_a_valid');
      expect(snakeQueryTamperDeliveries.status).toBe(403);

      const bodyTamperTemplates = await request(app)
        .post('/templates')
        .set('Authorization', 'Bearer whkey_tenant_a_valid')
        .send({ name: 'Evil', tenantId: tenantB });
      expect(bodyTamperTemplates.status).toBe(403);

      const snakeBodyTamperDeliveries = await request(app)
        .post('/deliveries/schedule')
        .set('Authorization', 'Bearer whkey_tenant_a_valid')
        .send({ tenant_id: tenantB, endpointId: templateUuid, scheduledAt: new Date(Date.now() + 60000).toISOString(), payload: { a: 1 } });
      expect(snakeBodyTamperDeliveries.status).toBe(403);

      expect(mockTemplateService.list).not.toHaveBeenCalled();
      expect(mockTemplateService.create).not.toHaveBeenCalled();
      expect(mockDeliveryService.queryDeliveries).not.toHaveBeenCalled();
      expect(mockDeliveryService.scheduleDelivery).not.toHaveBeenCalled();

      // 2. Route parameter tampering (:tenantId and :tenant_id) via enforceTenantIsolation
      const paramApp = express();
      paramApp.use(express.json());
      paramApp.use((req, _res, next) => {
        req.tenantId = tenantA;
        next();
      });
      paramApp.get('/tenants/:tenantId/resources', enforceTenantIsolation, (_req, res) => {
        res.status(200).json({ ok: true });
      });
      paramApp.patch('/tenants/:tenant_id/resources', enforceTenantIsolation, (_req, res) => {
        res.status(200).json({ ok: true });
      });
      paramApp.use(errorHandler);

      const mismatchedParam = await request(paramApp).get(`/tenants/${tenantB}/resources`);
      expect(mismatchedParam.status).toBe(403);

      const mismatchedSnakeParam = await request(paramApp).patch(`/tenants/${tenantB}/resources`).send({});
      expect(mismatchedSnakeParam.status).toBe(403);

      const matchingParam = await request(paramApp).get(`/tenants/${tenantA}/resources`);
      expect(matchingParam.status).toBe(200);
    });

    it('blocks VIEWER from cancelling scheduled deliveries on POST/DELETE delivery cancel routes', async () => {
      const viewerApp = createRoleApp(ROLES.VIEWER);

      const cancelPost = await request(viewerApp).post(`/deliveries/${deliveryUuid}/cancel`);
      expect(cancelPost.status).toBe(403);

      const cancelDel = await request(viewerApp).delete(`/deliveries/${deliveryUuid}`);
      expect(cancelDel.status).toBe(403);

      const schedCancelPost = await request(viewerApp).post(`/deliveries/scheduled/${deliveryUuid}/cancel`);
      expect(schedCancelPost.status).toBe(403);

      const schedCancelDel = await request(viewerApp).delete(`/deliveries/scheduled/${deliveryUuid}`);
      expect(schedCancelDel.status).toBe(403);

      expect(mockDeliveryService.cancelScheduledDelivery).not.toHaveBeenCalled();
    });
  });
});
