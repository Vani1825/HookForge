/**
 * AuthService - Multi-tenant SaaS authentication and user account lifecycle.
 * Handles self-service registration, password hashing (bcrypt), session tokens,
 * workspace membership, RBAC, password recovery, and email verification.
 */

import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import pool from '../../config/database.js';
import logger from '../../utils/logger.js';
import {
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  ConflictError,
  NotFoundError,
} from '../../middleware/errorHandler.js';
import userRepository from '../../repositories/jdbc/userRepository.js';
import workspaceMembershipRepository from '../../repositories/jdbc/workspaceMembershipRepository.js';
import sessionRepository from '../../repositories/jdbc/sessionRepository.js';
import apiKeyRepository from '../../repositories/jdbc/apiKeyRepository.js';
import tokenRepository from '../../repositories/jdbc/tokenRepository.js';
import { recordAuditEvent, AUDIT_ACTIONS } from '../security/auditService.js';
import { recordFailedLogin, recordPrivilegeChangeAlert } from '../security/securityAlertService.js';

const BCRYPT_SALT_ROUNDS = 10;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
// Valid 10-round bcrypt hash used for constant-time dummy comparisons when user does not exist
const DUMMY_PASSWORD_HASH = '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

/**
 * Hash raw token using SHA-256.
 * @param {string} token
 * @returns {string} Hex hash
 */
export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Generate cryptographically secure random token.
 * @param {number} [bytes=32]
 * @returns {string} base64url string
 */
export function generateSecureToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Generate workspace API key with whkey_ prefix.
 * @returns {{ rawApiKey: string, keyPrefix: string, keyHash: string }}
 */
export function generateApiKey() {
  const randomHex = crypto.randomBytes(24).toString('hex');
  const rawApiKey = `whkey_${randomHex}`;
  const keyPrefix = 'whkey_';
  const keyHash = hashToken(rawApiKey);
  return { rawApiKey, keyPrefix, keyHash };
}

/**
 * Self-service registration.
 * Creates User, Tenant (Workspace), Owner Membership, initial API Key, and Session inside one atomic transaction.
 *
 * @param {Object} input
 * @param {string} input.fullName
 * @param {string} input.email
 * @param {string} input.password
 * @param {string} [input.workspaceName]
 * @returns {Promise<Object>} Safe registration result
 */
export async function register({ fullName, email, password, workspaceName }) {
  if (!fullName || typeof fullName !== 'string' || !fullName.trim()) {
    throw new ValidationError('Full name is required');
  }
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    throw new ValidationError('Valid email is required');
  }
  if (!password || typeof password !== 'string' || password.length < 8) {
    throw new ValidationError('Password must be at least 8 characters long');
  }

  const normalizedEmail = email.trim().toLowerCase();
  const effectiveWorkspaceName = (workspaceName && workspaceName.trim()) || `${fullName.trim()}'s Workspace`;

  // Pre-check for duplicate email to avoid unnecessary transaction start
  const existingUser = await userRepository.findByEmail(normalizedEmail);
  if (existingUser) {
    throw new ConflictError('An account with this email already exists');
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Create User
    const userRes = await client.query(
      `INSERT INTO users (full_name, email, password_hash, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'ACTIVE', NOW(), NOW())
       RETURNING id, full_name, email, status, created_at`,
      [fullName.trim(), normalizedEmail, passwordHash]
    );
    const user = userRes.rows[0];

    // 2. Generate raw API key and hash
    const { rawApiKey, keyPrefix, keyHash } = generateApiKey();

    // 3. Create Tenant (Workspace)
    const tenantRes = await client.query(
      `INSERT INTO tenants (name, api_key_hash, created_at)
       VALUES ($1, $2, NOW())
       RETURNING id, name, created_at`,
      [effectiveWorkspaceName, keyHash]
    );
    const tenant = tenantRes.rows[0];

    // 4. Create Workspace Membership as OWNER
    await client.query(
      `INSERT INTO workspace_memberships (user_id, tenant_id, role, created_at)
       VALUES ($1, $2, 'OWNER', NOW())`,
      [user.id, tenant.id]
    );

    // 5. Store API Key in api_keys table
    await client.query(
      `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, created_at)
       VALUES ($1, 'Default API Key', $2, $3, NOW())`,
      [tenant.id, keyPrefix, keyHash]
    );

    // 6. Create Initial Browser Session
    const rawSessionToken = generateSecureToken(32);
    const sessionTokenHash = hashToken(rawSessionToken);
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

    await client.query(
      `INSERT INTO user_sessions (user_id, session_token_hash, expires_at, last_activity_at, created_at)
       VALUES ($1, $2, $3, NOW(), NOW())`,
      [user.id, sessionTokenHash, expiresAt]
    );

    await client.query('COMMIT');

    logger.info('Self-service user registered successfully', {
      userId: user.id,
      tenantId: tenant.id,
      email: normalizedEmail,
    });

    recordAuditEvent({
      tenantId: tenant.id,
      actorId: user.id,
      actorEmail: user.email,
      actorType: 'USER',
      action: 'USER_REGISTERED',
      resourceType: 'WORKSPACE',
      resourceId: tenant.id,
      details: { workspaceName: tenant.name },
    }).catch(() => {});

    return {
      user: {
        id: user.id,
        fullName: user.full_name,
        email: user.email,
        status: user.status,
      },
      currentWorkspace: {
        id: tenant.id,
        name: tenant.name,
        role: 'OWNER',
      },
      workspaces: [
        {
          id: tenant.id,
          name: tenant.name,
          role: 'OWNER',
        },
      ],
      apiKey: rawApiKey, // Disclosed once upon initial registration
      sessionToken: rawSessionToken,
      expiresAt,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('Registration transaction rolled back', { error: err.message, email: normalizedEmail });
    if (err.code === '23505') {
      throw new ConflictError('An account with this email already exists');
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * User login.
 *
 * @param {Object} credentials
 * @param {string} credentials.email
 * @param {string} credentials.password
 * @param {string} [credentials.ip]
 * @returns {Promise<Object>}
 */
export async function login({ email, password, ip = null }) {
  if (!email || !password) {
    throw new ValidationError('Email and password are required');
  }

  const normalizedEmail = email.trim().toLowerCase();
  const user = await userRepository.findByEmail(normalizedEmail);

  if (!user || user.status === 'SUSPENDED') {
    // Perform constant-time dummy bcrypt check so timing never leaks account existence
    await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => false);

    // Record failed login for anomaly detection
    const workspaces = user ? await workspaceMembershipRepository.findWorkspacesByUserId(user.id).catch(() => []) : [];
    const tenantId = workspaces[0]?.id;
    if (tenantId) {
      recordFailedLogin(tenantId, { email: normalizedEmail, ip }).catch(() => {});
      recordAuditEvent({
        tenantId,
        actorEmail: normalizedEmail,
        actorType: 'USER',
        action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
        resourceType: 'SESSION',
        status: 'FAILURE',
        details: { reason: 'Authentication failed' },
        ipAddress: ip,
      }).catch(() => {});
    }

    throw new UnauthorizedError('Invalid email or password');
  }

  const passwordValid = await bcrypt.compare(password, user.password_hash);
  if (!passwordValid) {
    const workspaces = await workspaceMembershipRepository.findWorkspacesByUserId(user.id).catch(() => []);
    const tenantId = workspaces[0]?.id;
    if (tenantId) {
      recordFailedLogin(tenantId, { email: normalizedEmail, ip }).catch(() => {});
      recordAuditEvent({
        tenantId,
        actorId: user.id,
        actorEmail: normalizedEmail,
        actorType: 'USER',
        action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
        resourceType: 'SESSION',
        status: 'FAILURE',
        details: { reason: 'Invalid password' },
        ipAddress: ip,
      }).catch(() => {});
    }

    throw new UnauthorizedError('Invalid email or password');
  }

  // Retrieve user's accessible workspaces
  const workspaces = await workspaceMembershipRepository.findWorkspacesByUserId(user.id);
  const currentWorkspace = workspaces.length > 0 ? workspaces[0] : null;

  // Generate new browser session token
  const rawSessionToken = generateSecureToken(32);
  const sessionTokenHash = hashToken(rawSessionToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await sessionRepository.createSession({
    userId: user.id,
    sessionTokenHash,
    expiresAt,
  });

  logger.info('User logged in successfully', { userId: user.id, email: normalizedEmail });

  if (currentWorkspace?.id) {
    recordAuditEvent({
      tenantId: currentWorkspace.id,
      actorId: user.id,
      actorEmail: normalizedEmail,
      actorType: 'USER',
      action: AUDIT_ACTIONS.AUTH_LOGIN_SUCCESS,
      resourceType: 'SESSION',
      status: 'SUCCESS',
      ipAddress: ip,
    }).catch(() => {});
  }

  return {
    user: {
      id: user.id,
      fullName: user.full_name,
      email: user.email,
      status: user.status,
      emailVerified: Boolean(user.email_verified_at),
    },
    workspaces: workspaces.map((w) => ({
      id: w.id,
      name: w.name,
      role: w.role,
    })),
    currentWorkspace: currentWorkspace
      ? {
          id: currentWorkspace.id,
          name: currentWorkspace.name,
          role: currentWorkspace.role,
        }
      : null,
    sessionToken: rawSessionToken,
    expiresAt,
  };
}

/**
 * Logout - revokes active browser session.
 * @param {string} sessionToken
 * @param {string} [tenantId]
 * @returns {Promise<boolean>}
 */
export async function logout(sessionToken, tenantId = null) {
  if (!sessionToken) return false;
  const sessionTokenHash = hashToken(sessionToken);

  if (tenantId) {
    recordAuditEvent({
      tenantId,
      actorType: 'USER',
      action: AUDIT_ACTIONS.AUTH_LOGOUT,
      resourceType: 'SESSION',
      status: 'SUCCESS',
    }).catch(() => {});
  }

  return await sessionRepository.revokeSession(sessionTokenHash);
}

/**
 * Retrieve authenticated user profile and workspaces via session token.
 *
 * @param {string} sessionToken
 * @param {string} [requestedTenantId]
 * @returns {Promise<Object|null>}
 */
export async function getMe(sessionToken, requestedTenantId = null) {
  if (!sessionToken) return null;
  const sessionTokenHash = hashToken(sessionToken);
  const session = await sessionRepository.findActiveSession(sessionTokenHash);

  if (!session) return null;

  const workspaces = await workspaceMembershipRepository.findWorkspacesByUserId(session.user_id);
  if (workspaces.length === 0) {
    return {
      user: {
        id: session.user_id,
        fullName: session.full_name,
        email: session.email,
        status: session.user_status,
      },
      workspaces: [],
      currentWorkspace: null,
    };
  }

  // Authorize requested workspace or fall back to primary workspace
  let currentWorkspace = workspaces[0];
  if (requestedTenantId) {
    const match = workspaces.find((w) => w.id === requestedTenantId);
    if (match) {
      currentWorkspace = match;
    }
  }

  return {
    user: {
      id: session.user_id,
      fullName: session.full_name,
      email: session.email,
      status: session.user_status,
    },
    workspaces: workspaces.map((w) => ({
      id: w.id,
      name: w.name,
      role: w.role,
    })),
    currentWorkspace: {
      id: currentWorkspace.id,
      name: currentWorkspace.name,
      role: currentWorkspace.role,
    },
  };
}

/**
 * Request password recovery email / token.
 *
 * @param {string} email
 * @returns {Promise<{ message: string, resetToken?: string }>}
 */
export async function requestPasswordReset(email) {
  if (!email || !email.includes('@')) {
    throw new ValidationError('Valid email is required');
  }

  const normalizedEmail = email.trim().toLowerCase();
  const user = await userRepository.findByEmail(normalizedEmail);

  // Return generic confirmation to prevent user enumeration
  if (!user || user.status === 'SUSPENDED') {
    return {
      message: 'If an account exists with this email, password recovery instructions have been sent.',
    };
  }

  const rawToken = generateSecureToken(32);
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);

  await tokenRepository.createPasswordResetToken({
    userId: user.id,
    tokenHash,
    expiresAt,
  });

  logger.info('Password reset token generated', { userId: user.id });

  return {
    message: 'If an account exists with this email, password recovery instructions have been sent.',
  };
}

/**
 * Complete password reset using token.
 *
 * @param {string} token
 * @param {string} newPassword
 * @returns {Promise<boolean>}
 */
export async function resetPassword(token, newPassword) {
  if (!token || !newPassword || newPassword.length < 8) {
    throw new ValidationError('Valid token and password of at least 8 characters are required');
  }

  const tokenHash = hashToken(token);
  const record = await tokenRepository.findValidPasswordResetToken(tokenHash);

  if (!record) {
    throw new UnauthorizedError('Password reset link is invalid or has expired');
  }

  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);
  await userRepository.updatePassword(record.user_id, passwordHash);
  await tokenRepository.markPasswordResetTokenUsed(record.id);

  // Security measure: invalidate all active sessions across devices
  await sessionRepository.revokeAllUserSessions(record.user_id);

  logger.info('Password reset successfully completed', { userId: record.user_id });
  return true;
}

/**
 * Create a new API key for a workspace.
 * Requires user to have OWNER or ADMIN role in that tenant.
 *
 * @param {string} tenantId
 * @param {string} name
 * @param {Object} [actor] - { userId, email }
 * @returns {Promise<Object>}
 */
export async function createApiKeyForTenant(tenantId, name = 'API Key', actor = {}) {
  if (!tenantId) {
    throw new ValidationError('tenantId is required');
  }

  const { rawApiKey, keyPrefix, keyHash } = generateApiKey();
  const created = await apiKeyRepository.createApiKey({
    tenantId,
    name: name.trim() || 'API Key',
    keyPrefix,
    keyHash,
  });

  recordAuditEvent({
    tenantId,
    actorId: actor.userId,
    actorEmail: actor.email,
    actorType: 'USER',
    action: AUDIT_ACTIONS.API_KEY_CREATED,
    resourceType: 'API_KEY',
    resourceId: created.id,
    details: { name: created.name, keyPrefix },
  }).catch(() => {});

  return {
    id: created.id,
    tenantId: created.tenant_id,
    name: created.name,
    keyPrefix: created.key_prefix,
    rawApiKey, // Revealed only once upon generation
    createdAt: created.created_at,
  };
}

/**
 * Rotate an existing API key for a workspace.
 * Atomically revokes the old key and creates a replacement key with the same name.
 *
 * @param {string} keyId
 * @param {string} tenantId
 * @param {string} [name]
 * @param {Object} [actor]
 * @returns {Promise<Object>}
 */
export async function rotateApiKeyForTenant(keyId, tenantId, name = null, actor = {}) {
  if (!keyId || !tenantId) {
    throw new ValidationError('keyId and tenantId are required');
  }

  const { rawApiKey, keyPrefix, keyHash } = generateApiKey();
  const rotated = await apiKeyRepository.rotateApiKey({
    keyId,
    tenantId,
    newKeyPrefix: keyPrefix,
    newKeyHash: keyHash,
    name,
  });

  recordAuditEvent({
    tenantId,
    actorId: actor.userId,
    actorEmail: actor.email,
    actorType: 'USER',
    action: AUDIT_ACTIONS.API_KEY_ROTATED,
    resourceType: 'API_KEY',
    resourceId: rotated.id,
    details: { name: rotated.name, previousKeyId: keyId, newKeyPrefix: keyPrefix },
  }).catch(() => {});

  return {
    id: rotated.id,
    tenantId: rotated.tenant_id,
    name: rotated.name,
    keyPrefix: rotated.key_prefix,
    rawApiKey, // Revealed only once upon rotation
    createdAt: rotated.created_at,
    previousKeyId: rotated.previousKeyId,
  };
}

/**
 * List API keys for a workspace.
 * @param {string} tenantId
 * @returns {Promise<Array<Object>>}
 */
export async function listApiKeysForTenant(tenantId) {
  if (!tenantId) throw new ValidationError('tenantId is required');
  return await apiKeyRepository.listByTenantId(tenantId);
}

/**
 * Revoke an API key.
 * @param {string} keyId
 * @param {string} tenantId
 * @param {Object} [actor]
 * @returns {Promise<boolean>}
 */
export async function revokeApiKeyForTenant(keyId, tenantId, actor = {}) {
  if (!keyId || !tenantId) throw new ValidationError('keyId and tenantId are required');
  const revoked = await apiKeyRepository.revokeApiKey(keyId, tenantId);

  if (revoked) {
    recordAuditEvent({
      tenantId,
      actorId: actor.userId,
      actorEmail: actor.email,
      actorType: 'USER',
      action: AUDIT_ACTIONS.API_KEY_REVOKED,
      resourceType: 'API_KEY',
      resourceId: keyId,
    }).catch(() => {});
  }

  return revoked;
}

/**
 * List all members of a workspace.
 * @param {string} tenantId
 * @returns {Promise<Array<Object>>}
 */
export async function listMembersForTenant(tenantId) {
  if (!tenantId) throw new ValidationError('tenantId is required');
  return await workspaceMembershipRepository.findMembersByTenantId(tenantId);
}

/**
 * Invite or add a member to a workspace.
 * @param {Object} params
 * @param {string} params.tenantId
 * @param {string} params.email
 * @param {string} [params.role='DEVELOPER']
 * @param {Object} [params.actor]
 * @returns {Promise<Object>}
 */
export async function inviteMemberToTenant({ tenantId, email, role = 'DEVELOPER', actor = {} }) {
  if (!tenantId || !email) throw new ValidationError('tenantId and email are required');
  if (role === 'OWNER' && actor.role && actor.role !== 'OWNER') {
    throw new ForbiddenError('Only a workspace Owner can invite a member with the Owner role');
  }
  const normalizedEmail = email.trim().toLowerCase();
  let user = await userRepository.findByEmail(normalizedEmail);

  if (!user) {
    const temporaryPassword = generateSecureToken(16);
    const passwordHash = await bcrypt.hash(temporaryPassword, BCRYPT_SALT_ROUNDS);
    user = await userRepository.createUser({
      fullName: normalizedEmail.split('@')[0],
      email: normalizedEmail,
      passwordHash,
      status: 'PENDING_VERIFICATION',
    });
  }

  const membership = await workspaceMembershipRepository.createMembership({
    userId: user.id,
    tenantId,
    role,
  });

  recordAuditEvent({
    tenantId,
    actorId: actor.userId,
    actorEmail: actor.email,
    actorType: 'USER',
    action: AUDIT_ACTIONS.MEMBER_INVITED,
    resourceType: 'MEMBERSHIP',
    resourceId: membership.id,
    details: { invitedEmail: normalizedEmail, role },
  }).catch(() => {});

  if (role === 'OWNER' || role === 'ADMIN') {
    recordPrivilegeChangeAlert(tenantId, {
      actorEmail: actor.email,
      targetEmail: normalizedEmail,
      oldRole: 'NONE',
      newRole: role,
    }).catch(() => {});
  }

  return {
    ...membership,
    user: {
      id: user.id,
      fullName: user.full_name,
      email: user.email,
      status: user.status,
    },
  };
}

/**
 * Update member role in a workspace.
 * @param {Object} params
 * @param {string} params.tenantId
 * @param {string} params.memberUserId
 * @param {string} params.newRole
 * @param {Object} [params.actor]
 * @returns {Promise<Object>}
 */
export async function updateMemberRoleInTenant({ tenantId, memberUserId, newRole, actor = {} }) {
  if (!tenantId || !memberUserId || !newRole) {
    throw new ValidationError('tenantId, memberUserId, and newRole are required');
  }

  const existing = await workspaceMembershipRepository.findByUserAndTenant(memberUserId, tenantId);
  if (!existing) {
    throw new NotFoundError('Member not found in this workspace');
  }

  if (actor.role && actor.role !== 'OWNER') {
    if (existing.role === 'OWNER' || newRole === 'OWNER') {
      throw new ForbiddenError('Only a workspace Owner can assign or modify the Owner role');
    }
  }

  if (existing.role === 'OWNER' && newRole !== 'OWNER') {
    const ownerCount = await workspaceMembershipRepository.countOwnersForTenant(tenantId);
    if (ownerCount <= 1) {
      throw new ValidationError('Cannot demote the only workspace Owner');
    }
  }

  const updated = await workspaceMembershipRepository.updateMembershipRole(memberUserId, tenantId, newRole);

  recordAuditEvent({
    tenantId,
    actorId: actor.userId,
    actorEmail: actor.email,
    actorType: 'USER',
    action: AUDIT_ACTIONS.MEMBER_ROLE_UPDATED,
    resourceType: 'MEMBERSHIP',
    resourceId: updated.id,
    details: { memberUserId, oldRole: existing.role, newRole },
  }).catch(() => {});

  if (newRole === 'OWNER' || newRole === 'ADMIN') {
    recordPrivilegeChangeAlert(tenantId, {
      actorEmail: actor.email,
      targetEmail: existing.workspace_name,
      oldRole: existing.role,
      newRole,
    }).catch(() => {});
  }

  return updated;
}

/**
 * Remove member from a workspace.
 * @param {Object} params
 * @param {string} params.tenantId
 * @param {string} params.memberUserId
 * @param {Object} [params.actor]
 * @returns {Promise<boolean>}
 */
export async function removeMemberFromTenant({ tenantId, memberUserId, actor = {} }) {
  if (!tenantId || !memberUserId) {
    throw new ValidationError('tenantId and memberUserId are required');
  }

  const existing = await workspaceMembershipRepository.findByUserAndTenant(memberUserId, tenantId);
  if (!existing) {
    throw new NotFoundError('Member not found in this workspace');
  }

  if (existing.role === 'OWNER' && actor.role && actor.role !== 'OWNER') {
    throw new ForbiddenError('Only a workspace Owner can remove another Owner');
  }

  if (existing.role === 'OWNER') {
    const ownerCount = await workspaceMembershipRepository.countOwnersForTenant(tenantId);
    if (ownerCount <= 1) {
      throw new ValidationError('Cannot remove the only workspace Owner');
    }
  }

  const removed = await workspaceMembershipRepository.removeMembership(memberUserId, tenantId);

  if (removed) {
    recordAuditEvent({
      tenantId,
      actorId: actor.userId,
      actorEmail: actor.email,
      actorType: 'USER',
      action: AUDIT_ACTIONS.MEMBER_REMOVED,
      resourceType: 'MEMBERSHIP',
      resourceId: existing.id,
      details: { memberUserId, removedRole: existing.role },
    }).catch(() => {});
  }

  return removed;
}

export default {
  register,
  login,
  logout,
  getMe,
  requestPasswordReset,
  resetPassword,
  createApiKeyForTenant,
  rotateApiKeyForTenant,
  listApiKeysForTenant,
  revokeApiKeyForTenant,
  listMembersForTenant,
  inviteMemberToTenant,
  updateMemberRoleInTenant,
  removeMemberFromTenant,
};
