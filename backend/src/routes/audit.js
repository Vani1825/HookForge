/**
 * Audit Router - Read-only tenant audit log query API.
 * Protected by RBAC authorization (requires AUDIT_LOGS_READ permission).
 */

import { Router } from 'express';
import { query as queryValidator, validationResult } from 'express-validator';
import auditService from '../services/security/auditService.js';
import { requirePermission, PERMISSIONS, enforceTenantIsolation } from '../middleware/rbac.js';
import { ValidationError } from '../middleware/errorHandler.js';

const router = Router();

/**
 * GET /audit-logs
 * List paginated audit history for the authenticated tenant.
 */
router.get(
  '/',
  enforceTenantIsolation,
  requirePermission(PERMISSIONS.AUDIT_LOGS_READ),
  [
    queryValidator('limit').optional().isInt({ min: 1, max: 200 }),
    queryValidator('offset').optional().isInt({ min: 0 }),
    queryValidator('action').optional().trim(),
    queryValidator('resourceType').optional().trim(),
    queryValidator('status').optional().isIn(['SUCCESS', 'FAILURE']),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const tenantId = req.tenantId || req.tenant?.id;
      const history = await auditService.getAuditHistory(tenantId, req.query);
      res.status(200).json(history);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
