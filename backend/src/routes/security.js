/**
 * Security Router - Anomaly detection alerts, triage, and threat summary API.
 * Protected by RBAC authorization (ALERTS_READ and ALERTS_MANAGE).
 */

import { Router } from 'express';
import { query as queryValidator, param, validationResult } from 'express-validator';
import securityAlertService from '../services/security/securityAlertService.js';
import { requirePermission, PERMISSIONS, enforceTenantIsolation } from '../middleware/rbac.js';
import { ValidationError, NotFoundError } from '../middleware/errorHandler.js';

const router = Router();

/**
 * GET /security/alerts
 * List tenant security alerts with optional status and severity filters.
 */
router.get(
  '/alerts',
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ALERTS_READ),
  [
    queryValidator('limit').optional().isInt({ min: 1, max: 100 }),
    queryValidator('offset').optional().isInt({ min: 0 }),
    queryValidator('status').optional().isIn(['ACTIVE', 'ACKNOWLEDGED', 'RESOLVED']),
    queryValidator('severity').optional().isIn(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const tenantId = req.tenantId || req.tenant?.id;
      const alerts = await securityAlertService.listAlerts(tenantId, req.query);
      res.status(200).json(alerts);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /security/summary
 * Active alert counts aggregated by severity.
 */
router.get(
  '/summary',
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ALERTS_READ),
  async (req, res, next) => {
    try {
      const tenantId = req.tenantId || req.tenant?.id;
      const summary = await securityAlertService.getSecuritySummary(tenantId);
      res.status(200).json(summary);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /security/alerts/:id/acknowledge
 * Acknowledge an alert without resolving it.
 */
router.patch(
  '/alerts/:id/acknowledge',
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ALERTS_MANAGE),
  [param('id').isUUID().withMessage('Valid alert UUID required')],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const { id } = req.params;
      const tenantId = req.tenantId || req.tenant?.id;
      const updated = await securityAlertService.acknowledgeAlert(id, tenantId);

      if (!updated) {
        throw new NotFoundError('Security alert not found');
      }

      res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /security/alerts/:id/resolve
 * Resolve an active or acknowledged alert.
 */
router.patch(
  '/alerts/:id/resolve',
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.ALERTS_MANAGE),
  [param('id').isUUID().withMessage('Valid alert UUID required')],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const { id } = req.params;
      const tenantId = req.tenantId || req.tenant?.id;
      const resolved = await securityAlertService.resolveAlert(id, tenantId, req.user?.id);

      if (!resolved) {
        throw new NotFoundError('Security alert not found');
      }

      res.status(200).json(resolved);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
