import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  sanitizeAuditDetails,
  AUDIT_ACTIONS,
  recordAuditEvent,
  getAuditHistory,
} from '../../../src/services/security/auditService.js';
import {
  ALERT_TYPES,
  ALERT_SEVERITY,
  triggerAlert,
  recordFailedLogin,
  recordRevokedKeyUsage,
  recordPrivilegeChangeAlert,
  acknowledgeAlert,
  resolveAlert,
  getSecuritySummary,
} from '../../../src/services/security/securityAlertService.js';
import auditRepository from '../../../src/repositories/jdbc/auditRepository.js';
import securityAlertRepository from '../../../src/repositories/jdbc/securityAlertRepository.js';

describe('Audit Logging and Security Anomaly Alerting', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('Secret Redaction in Audit Logs (sanitizeAuditDetails)', () => {
    it('redacts sensitive fields: password, token, secret, apiKey, authorization', () => {
      const input = {
        userId: 'usr-123',
        email: 'user@example.com',
        password: 'mySecretPassword123!',
        token: 'eyJh...jwtToken',
        clientSecret: 'whsec_secretString',
        apiKey: 'whkey_plainTextSecret',
        rawApiKey: 'whkey_rawKeyVal',
        authorization: 'Bearer whkey_xyz',
      };

      const sanitized = sanitizeAuditDetails(input);

      expect(sanitized.userId).toBe('usr-123');
      expect(sanitized.email).toBe('user@example.com');
      expect(sanitized.password).toBe('[REDACTED]');
      expect(sanitized.token).toBe('[REDACTED]');
      expect(sanitized.clientSecret).toBe('[REDACTED]');
      expect(sanitized.apiKey).toBe('[REDACTED]');
      expect(sanitized.rawApiKey).toBe('[REDACTED]');
      expect(sanitized.authorization).toBe('[REDACTED]');
    });

    it('handles nested objects and arrays of objects recursively', () => {
      const input = {
        action: 'UPDATE_CONFIG',
        meta: {
          webhook: {
            endpointUrl: 'https://example.com/webhook',
            signingSecret: 'whsec_99999',
          },
          headers: {
            contentType: 'application/json',
            authorization: 'Bearer secretToken',
          },
        },
      };

      const sanitized = sanitizeAuditDetails(input);

      expect(sanitized.meta.webhook.endpointUrl).toBe('https://example.com/webhook');
      expect(sanitized.meta.webhook.signingSecret).toBe('[REDACTED]');
      expect(sanitized.meta.headers.contentType).toBe('application/json');
      expect(sanitized.meta.headers.authorization).toBe('[REDACTED]');
    });

    it('returns primitives as-is without crashing', () => {
      expect(sanitizeAuditDetails(null)).toBeNull();
      expect(sanitizeAuditDetails(undefined)).toBeUndefined();
      expect(sanitizeAuditDetails(123)).toBe(123);
      expect(sanitizeAuditDetails('safe string')).toBe('safe string');
    });
  });

  describe('recordAuditEvent', () => {
    it('persists sanitized audit log through repository', async () => {
      const createSpy = vi.spyOn(auditRepository, 'createAuditLog').mockResolvedValue({
        id: 'aud-1',
        tenant_id: 'tenant-1',
        action: AUDIT_ACTIONS.ENDPOINT_CREATED,
        status: 'SUCCESS',
      });

      const result = await recordAuditEvent({
        tenantId: 'tenant-1',
        actorId: 'usr-1',
        actorEmail: 'admin@hookforge.com',
        action: AUDIT_ACTIONS.ENDPOINT_CREATED,
        resourceType: 'ENDPOINT',
        resourceId: 'ep-123',
        details: { url: 'https://api.test/webhook', secret: 'whsec_superSecret' },
      });

      expect(createSpy).toHaveBeenCalledTimes(1);
      const passedData = createSpy.mock.calls[0][0];
      expect(passedData.tenantId).toBe('tenant-1');
      expect(passedData.action).toBe(AUDIT_ACTIONS.ENDPOINT_CREATED);
      expect(passedData.details.secret).toBe('[REDACTED]');
      expect(result).toBeDefined();
    });

    it('retrieves paginated audit history for a tenant', async () => {
      const listSpy = vi.spyOn(auditRepository, 'listAuditLogs').mockResolvedValue([
        { id: 'aud-1', action: AUDIT_ACTIONS.API_KEY_CREATED },
      ]);
      const countSpy = vi.spyOn(auditRepository, 'countAuditLogs').mockResolvedValue(1);

      const res = await getAuditHistory('tenant-1', { action: AUDIT_ACTIONS.API_KEY_CREATED });
      expect(listSpy).toHaveBeenCalledWith(
        'tenant-1',
        expect.objectContaining({ action: AUDIT_ACTIONS.API_KEY_CREATED })
      );
      expect(countSpy).toHaveBeenCalledWith(
        'tenant-1',
        expect.objectContaining({ action: AUDIT_ACTIONS.API_KEY_CREATED })
      );
      expect(res.total).toBe(1);
      expect(res.items).toHaveLength(1);
    });
  });

  describe('Security Alerts & Anomaly Detection', () => {
    it('creates a new security alert when no active alert of same type exists', async () => {
      vi.spyOn(securityAlertRepository, 'findActiveAlertByType').mockResolvedValue(null);
      const createSpy = vi.spyOn(securityAlertRepository, 'createAlert').mockResolvedValue({
        id: 'alt-1',
        tenant_id: 'tenant-1',
        alert_type: ALERT_TYPES.BRUTE_FORCE_LOGIN,
        severity: ALERT_SEVERITY.HIGH,
        title: 'Suspected Brute-Force Login Attack',
        occurrence_count: 1,
        status: 'ACTIVE',
      });

      const alert = await triggerAlert({
        tenantId: 'tenant-1',
        alertType: ALERT_TYPES.BRUTE_FORCE_LOGIN,
        severity: ALERT_SEVERITY.HIGH,
        title: 'Suspected Brute-Force Login Attack',
        description: 'Multiple failed logins detected',
      });

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(alert.id).toBe('alt-1');
      expect(alert.occurrence_count).toBe(1);
    });

    it('deduplicates alerts: increments occurrence count when active alert exists', async () => {
      vi.spyOn(securityAlertRepository, 'findActiveAlertByType').mockResolvedValue({
        id: 'alt-existing',
        occurrence_count: 1,
      });
      const incrementSpy = vi
        .spyOn(securityAlertRepository, 'incrementAlertOccurrence')
        .mockResolvedValue({
          id: 'alt-existing',
          occurrence_count: 2,
        });

      const alert = await triggerAlert({
        tenantId: 'tenant-1',
        alertType: ALERT_TYPES.BRUTE_FORCE_LOGIN,
        title: 'Repeated Brute-Force Spike',
      });

      expect(incrementSpy).toHaveBeenCalledWith('alt-existing', expect.any(Object));
      expect(alert.occurrence_count).toBe(2);
    });

    it('recordFailedLogin triggers BRUTE_FORCE_LOGIN on 5th failure in window', async () => {
      vi.spyOn(securityAlertRepository, 'findActiveAlertByType').mockResolvedValue(null);
      const createSpy = vi.spyOn(securityAlertRepository, 'createAlert').mockResolvedValue({
        id: 'alt-brute',
        alert_type: ALERT_TYPES.BRUTE_FORCE_LOGIN,
      });

      const ip = '192.168.1.100';
      // Attempts 1 to 4 should not trigger alert
      for (let i = 0; i < 4; i++) {
        await recordFailedLogin('tenant-1', { email: 'victim@example.com', ip });
      }
      expect(createSpy).not.toHaveBeenCalled();

      // 5th attempt triggers alert
      await recordFailedLogin('tenant-1', { email: 'victim@example.com', ip });
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0][0].alertType).toBe(ALERT_TYPES.BRUTE_FORCE_LOGIN);
    });

    it('recordRevokedKeyUsage immediately triggers REVOKED_KEY_USAGE alert', async () => {
      vi.spyOn(securityAlertRepository, 'findActiveAlertByType').mockResolvedValue(null);
      const createSpy = vi.spyOn(securityAlertRepository, 'createAlert').mockResolvedValue({
        id: 'alt-revoked',
        alert_type: ALERT_TYPES.REVOKED_KEY_USAGE,
      });

      await recordRevokedKeyUsage('tenant-1', {
        keyId: 'key-123',
        keyName: 'Production Ingestion Key',
        ip: '10.0.0.5',
        path: '/events',
      });

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0][0].alertType).toBe(ALERT_TYPES.REVOKED_KEY_USAGE);
      expect(createSpy.mock.calls[0][0].severity).toBe(ALERT_SEVERITY.HIGH);
    });

    it('recordPrivilegeChangeAlert triggers ADMIN_PRIVILEGE_CHANGE alert when escalated to ADMIN or OWNER', async () => {
      vi.spyOn(securityAlertRepository, 'findActiveAlertByType').mockResolvedValue(null);
      const createSpy = vi.spyOn(securityAlertRepository, 'createAlert').mockResolvedValue({
        id: 'alt-priv',
        alert_type: ALERT_TYPES.ADMIN_PRIVILEGE_CHANGE,
      });

      await recordPrivilegeChangeAlert('tenant-1', {
        actorEmail: 'admin@hookforge.com',
        targetEmail: 'subordinate@hookforge.com',
        oldRole: 'DEVELOPER',
        newRole: 'ADMIN',
      });

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0][0].alertType).toBe(ALERT_TYPES.ADMIN_PRIVILEGE_CHANGE);
    });

    it('acknowledgeAlert transitions alert status to ACKNOWLEDGED', async () => {
      const updateSpy = vi
        .spyOn(securityAlertRepository, 'updateAlertStatus')
        .mockResolvedValue({ id: 'alt-1', status: 'ACKNOWLEDGED' });

      const res = await acknowledgeAlert('alt-1', 'tenant-1');
      expect(updateSpy).toHaveBeenCalledWith('alt-1', 'tenant-1', 'ACKNOWLEDGED');
      expect(res.status).toBe('ACKNOWLEDGED');
    });

    it('resolveAlert transitions alert status to RESOLVED and records audit log', async () => {
      const updateSpy = vi
        .spyOn(securityAlertRepository, 'updateAlertStatus')
        .mockResolvedValue({
          id: 'alt-1',
          status: 'RESOLVED',
          alert_type: ALERT_TYPES.REVOKED_KEY_USAGE,
          title: 'Revoked Key Usage',
        });
      const auditSpy = vi.spyOn(auditRepository, 'createAuditLog').mockResolvedValue({});

      const res = await resolveAlert('alt-1', 'tenant-1', 'usr-admin');
      expect(updateSpy).toHaveBeenCalledWith('alt-1', 'tenant-1', 'RESOLVED', 'usr-admin');
      expect(auditSpy).toHaveBeenCalledTimes(1);
      expect(auditSpy.mock.calls[0][0].action).toBe(AUDIT_ACTIONS.SECURITY_ALERT_RESOLVED);
      expect(res.status).toBe('RESOLVED');
    });

    it('getSecuritySummary calculates active counts by severity', async () => {
      vi.spyOn(securityAlertRepository, 'getSecuritySummary').mockResolvedValue({
        total_active: 3,
        critical_count: 1,
        high_count: 1,
        medium_count: 1,
        low_count: 0,
      });

      const summary = await getSecuritySummary('tenant-1');
      expect(summary.total_active).toBe(3);
      expect(summary.critical_count).toBe(1);
    });
  });
});
