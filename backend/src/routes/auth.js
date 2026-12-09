/**
 * Auth Router - SaaS user registration, login, session inspection, password recovery,
 * workspace switching, API key management, and RBAC team members.
 */

import { Router } from 'express';
import { body, param, validationResult } from 'express-validator';
import config from '../config/index.js';
import authService from '../services/auth/authService.js';
import {
  requireSessionAuth,
  extractSessionToken,
  SESSION_COOKIE_NAME,
  WORKSPACE_COOKIE_NAME,
} from '../middleware/sessionAuth.js';
import { requirePermission, PERMISSIONS } from '../middleware/rbac.js';
import {
  authRateLimiter,
  authEndpointRateLimiter,
  recordAuthFailure,
  getClientIp,
} from '../middleware/rateLimiter.js';
import { ValidationError, ForbiddenError } from '../middleware/errorHandler.js';

const router = Router();

const isProduction = () => config.nodeEnv === 'production';

/**
 * Standard cookie configuration
 */
function getCookieOptions(maxAgeMs = 30 * 24 * 60 * 60 * 1000) {
  const sameSite = config.cookie?.sameSite || 'lax';
  const secure =
    config.cookie?.secure !== undefined
      ? config.cookie.secure
      : isProduction() || sameSite === 'none';
  return {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
    maxAge: maxAgeMs,
  };
}

function clearAuthCookies(res) {
  const { maxAge: _maxAge, ...base } = getCookieOptions();
  res.clearCookie(SESSION_COOKIE_NAME, base);
  res.clearCookie(WORKSPACE_COOKIE_NAME, { ...base, httpOnly: false });
}

/**
 * POST /auth/register
 * Self-service registration for new customers.
 */
router.post(
  '/register',
  authRateLimiter(),
  authEndpointRateLimiter({ namespace: 'auth_register' }),
  [
    body('fullName').trim().notEmpty().withMessage('Full name is required'),
    body('email').isEmail().normalizeEmail().withMessage('Valid email address is required'),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters long'),
    body('workspaceName').optional().trim(),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const { fullName, email, password, workspaceName } = req.body;
      const result = await authService.register({
        fullName,
        email,
        password,
        workspaceName,
      });

      // Set session cookie
      res.cookie(SESSION_COOKIE_NAME, result.sessionToken, getCookieOptions());
      if (result.currentWorkspace?.id) {
        res.cookie(WORKSPACE_COOKIE_NAME, result.currentWorkspace.id, {
          ...getCookieOptions(),
          httpOnly: false,
        });
      }

      res.status(201).json({
        user: result.user,
        currentWorkspace: result.currentWorkspace,
        workspaces: result.workspaces,
        apiKey: result.apiKey,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /auth/login
 * User login with email and password.
 */
router.post(
  '/login',
  authRateLimiter({ checkAccountBody: true }),
  authEndpointRateLimiter({ namespace: 'auth_login', limitByEmail: true }),
  [
    body('email').isEmail().normalizeEmail().withMessage('Valid email is required'),
    body('password').notEmpty().withMessage('Password is required'),
  ],
  async (req, res, next) => {
    const clientIp = getClientIp(req);
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        await recordAuthFailure(clientIp, undefined, req.body?.email).catch(() => {});
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const { email, password } = req.body;
      const result = await authService.login({ email, password, ip: clientIp });

      // Set session cookie
      res.cookie(SESSION_COOKIE_NAME, result.sessionToken, getCookieOptions());
      if (result.currentWorkspace?.id) {
        res.cookie(WORKSPACE_COOKIE_NAME, result.currentWorkspace.id, {
          ...getCookieOptions(),
          httpOnly: false,
        });
      }

      res.status(200).json({
        user: result.user,
        currentWorkspace: result.currentWorkspace,
        workspaces: result.workspaces,
      });
    } catch (err) {
      if (err?.statusCode === 401 || err?.name === 'UnauthorizedError') {
        await recordAuthFailure(clientIp, undefined, req.body?.email).catch(() => {});
      }
      next(err);
    }
  }
);

/**
 * POST /auth/logout
 * Revoke session and clear cookies.
 */
router.post('/logout', async (req, res, next) => {
  try {
    const token = extractSessionToken(req);
    if (token) {
      await authService.logout(token, req.tenantId || null);
    }
    clearAuthCookies(res);
    res.status(200).json({ success: true, message: 'Logged out successfully' });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /auth/me
 * Restore session and return authorized workspaces.
 */
router.get('/me', async (req, res, next) => {
  try {
    const token = extractSessionToken(req);
    if (!token) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'No active session token provided',
      });
    }

    const requestedTenantId =
      req.headers['x-tenant-id'] ||
      (req.cookies && req.cookies[WORKSPACE_COOKIE_NAME]) ||
      null;

    const me = await authService.getMe(token, requestedTenantId);
    if (!me) {
      await recordAuthFailure(getClientIp(req)).catch(() => {});
      clearAuthCookies(res);
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Session is invalid or has expired',
      });
    }

    res.status(200).json(me);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /auth/switch-workspace
 * Switch the active workspace for the current session.
 */
router.post('/switch-workspace', requireSessionAuth, async (req, res, next) => {
  try {
    const { workspaceId } = req.body;
    if (!workspaceId) {
      throw new ValidationError('workspaceId is required');
    }

    const token = extractSessionToken(req);
    const me = await authService.getMe(token, workspaceId);

    if (!me || me.currentWorkspace?.id !== workspaceId) {
      throw new ForbiddenError('Unauthorized workspace switch');
    }

    res.cookie(WORKSPACE_COOKIE_NAME, workspaceId, {
      ...getCookieOptions(),
      httpOnly: false,
    });

    res.status(200).json({
      currentWorkspace: me.currentWorkspace,
      workspaces: me.workspaces,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /auth/password-reset/request
 * Request password recovery.
 */
router.post(
  '/password-reset/request',
  authRateLimiter({ checkAccountBody: true }),
  authEndpointRateLimiter({ namespace: 'auth_pw_reset_req', limitByEmail: true }),
  [body('email').isEmail().normalizeEmail().withMessage('Valid email is required')],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }
      const result = await authService.requestPasswordReset(req.body.email);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /auth/password-reset/confirm
 * Complete password reset with token.
 */
router.post(
  '/password-reset/confirm',
  authRateLimiter(),
  authEndpointRateLimiter({ namespace: 'auth_pw_reset_confirm' }),
  [
    body('token').notEmpty().withMessage('Reset token is required'),
    body('newPassword').isLength({ min: 8 }).withMessage('New password must be at least 8 characters long'),
  ],
  async (req, res, next) => {
    const clientIp = getClientIp(req);
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        await recordAuthFailure(clientIp).catch(() => {});
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }
      const { token, newPassword } = req.body;
      await authService.resetPassword(token, newPassword);
      clearAuthCookies(res);
      res.status(200).json({ success: true, message: 'Password has been reset successfully' });
    } catch (err) {
      if (err?.statusCode === 401 || err?.name === 'UnauthorizedError') {
        await recordAuthFailure(clientIp).catch(() => {});
      }
      next(err);
    }
  }
);

/**
 * GET /auth/api-keys
 * List API keys for the user's active workspace.
 */
router.get('/api-keys', requireSessionAuth, requirePermission(PERMISSIONS.API_KEYS_READ), async (req, res, next) => {
  try {
    const keys = await authService.listApiKeysForTenant(req.tenantId);
    if (keys && typeof keys === 'object' && Array.isArray(keys.apiKeys)) {
      return res.status(200).json(keys);
    }
    const apiKeysList = Array.isArray(keys) ? keys : [];
    res.status(200).json({ apiKeys: apiKeysList });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /auth/api-keys
 * Generate a new API key for the user's active workspace.
 */
router.post(
  '/api-keys',
  requireSessionAuth,
  requirePermission(PERMISSIONS.API_KEYS_MANAGE),
  [body('name').optional().trim()],
  async (req, res, next) => {
    try {
      const { name } = req.body;
      const actor = { userId: req.user?.id, email: req.user?.email };
      const created = await authService.createApiKeyForTenant(req.tenantId, name || 'API Key', actor);
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /auth/api-keys/:id/rotate
 * Rotate an existing API key: creates a new key and revokes the old one.
 */
router.post(
  '/api-keys/:id/rotate',
  requireSessionAuth,
  requirePermission(PERMISSIONS.API_KEYS_MANAGE),
  [param('id').isUUID().withMessage('Valid key UUID required'), body('name').optional().trim()],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const { id } = req.params;
      const { name } = req.body;
      const actor = { userId: req.user?.id, email: req.user?.email };
      const rotated = await authService.rotateApiKeyForTenant(id, req.tenantId, name, actor);
      res.status(200).json(rotated);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * DELETE /auth/api-keys/:id
 * Revoke an existing API key.
 */
router.delete(
  '/api-keys/:id',
  requireSessionAuth,
  requirePermission(PERMISSIONS.API_KEYS_MANAGE),
  [param('id').isUUID().withMessage('Valid key UUID required')],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const { id } = req.params;
      const actor = { userId: req.user?.id, email: req.user?.email };
      const revoked = await authService.revokeApiKeyForTenant(id, req.tenantId, actor);
      if (!revoked) {
        return res.status(404).json({ error: 'Not Found', message: 'API key not found or already revoked' });
      }

      res.status(200).json({ success: true, message: 'API key revoked successfully' });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /auth/members
 * List all members of the active workspace.
 */
router.get('/members', requireSessionAuth, requirePermission(PERMISSIONS.MEMBERS_READ), async (req, res, next) => {
  try {
    const members = await authService.listMembersForTenant(req.tenantId);
    res.status(200).json({ members });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /auth/members
 * Invite or add a member to the active workspace.
 */
router.post(
  '/members',
  requireSessionAuth,
  requirePermission(PERMISSIONS.MEMBERS_MANAGE),
  [
    body('email').isEmail().normalizeEmail().withMessage('Valid email is required'),
    body('role').optional().isIn(['ADMIN', 'DEVELOPER', 'MEMBER', 'VIEWER']).withMessage('Invalid role'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const { email, role } = req.body;
      const actor = { userId: req.user?.id, email: req.user?.email, role: req.workspaceRole };
      const member = await authService.inviteMemberToTenant({
        tenantId: req.tenantId,
        email,
        role: role || 'DEVELOPER',
        actor,
      });
      res.status(201).json(member);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /auth/members/:id
 * Update a member's role in the active workspace.
 */
router.patch(
  '/members/:id',
  requireSessionAuth,
  requirePermission(PERMISSIONS.MEMBERS_MANAGE),
  [
    param('id').isUUID().withMessage('Valid user UUID required'),
    body('role').isIn(['OWNER', 'ADMIN', 'DEVELOPER', 'MEMBER', 'VIEWER']).withMessage('Valid role required'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const { id } = req.params;
      const { role } = req.body;
      const actor = { userId: req.user?.id, email: req.user?.email, role: req.workspaceRole };
      const updated = await authService.updateMemberRoleInTenant({
        tenantId: req.tenantId,
        memberUserId: id,
        newRole: role,
        actor,
      });
      res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * DELETE /auth/members/:id
 * Remove a member from the active workspace.
 */
router.delete(
  '/members/:id',
  requireSessionAuth,
  requirePermission(PERMISSIONS.MEMBERS_MANAGE),
  [param('id').isUUID().withMessage('Valid user UUID required')],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        throw new ValidationError(errors.array().map((e) => e.msg).join(', '));
      }

      const { id } = req.params;
      const actor = { userId: req.user?.id, email: req.user?.email, role: req.workspaceRole };
      const removed = await authService.removeMemberFromTenant({
        tenantId: req.tenantId,
        memberUserId: id,
        actor,
      });
      if (!removed) {
        return res.status(404).json({ error: 'Not Found', message: 'Member not found in workspace' });
      }

      res.status(200).json({ success: true, message: 'Member removed from workspace' });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
