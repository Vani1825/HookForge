/**
 * JdbcEndpointRepository - PostgreSQL adapter for endpoint ports.
 * Implements EndpointRepository, SequenceAllocator, and EndpointHealthStore ports.
 */

import { query } from '../../config/database.js';
import {
  isManagedTransactionClient,
  registerTransactionHooks,
} from '../../config/transactionHooks.js';
import config from '../../config/index.js';
import { createEndpoint } from '../../domain/models/endpoint.js';
import { circuitState } from '../../domain/circuitState.js';
import { encryptSecret, decryptSecret } from '../../utils/secretEncryption.js';
import { consumeCircuitUpdateContext } from '../../services/resilience/circuitContextStore.js';
import logger from '../../utils/logger.js';
import cacheService from '../../services/cache/cacheService.js';
import { isRedisCommandReady } from '../../config/redis.js';

function invalidateEndpointCacheAsync(tenantId, endpointId) {
  if (!tenantId || !endpointId || !isRedisCommandReady()) return;
  Promise.all([
    cacheService.del(`tenant:${tenantId}:endpoint:${endpointId}`),
    cacheService.del(`tenant:${tenantId}:endpoints:list`),
  ]).catch(() => {});
}

// Row mapper for Endpoint domain model
function mapRowToEndpoint(row) {
  let secret = null;

  if (row.secret_ciphertext) {
    // Decrypt encrypted secret; fails closed if ciphertext is malformed or tampered
    secret = decryptSecret(row);
  } else if (row.secret) {
    // Backward-compatible fallback for unmigrated legacy plaintext records
    secret = row.secret;
  } else {
    throw new Error(`Endpoint ${row.id} has no secret configured`);
  }

  let previousSecret = null;
  if (row.previous_secret_ciphertext) {
    previousSecret = decryptSecret({
      ciphertext: row.previous_secret_ciphertext,
      iv: row.previous_secret_iv,
      tag: row.previous_secret_tag,
      version: row.previous_secret_version,
    });
  }

  const formatTs = (val) =>
    val ? (val instanceof Date ? val.toISOString() : val) : null;

  return createEndpoint({
    id: row.id,
    tenantId: row.tenant_id,
    url: row.url,
    secret,
    secretCiphertext: row.secret_ciphertext,
    secretIv: row.secret_iv,
    secretTag: row.secret_tag,
    secretVersion: row.secret_version,
    previousSecret,
    previousSecretCiphertext: row.previous_secret_ciphertext ?? null,
    previousSecretIv: row.previous_secret_iv ?? null,
    previousSecretTag: row.previous_secret_tag ?? null,
    previousSecretVersion: row.previous_secret_version ?? null,
    previousSecretExpiresAt: formatTs(row.previous_secret_expires_at),
    secretRotatedAt: formatTs(row.secret_rotated_at),
    active: row.active,
    rateLimitRps: row.rate_limit_rps,
    nextSeq: row.next_seq,
    circuitState: circuitState.fromString(row.circuit_state),
    circuitUntil: row.circuit_until
      ? row.circuit_until instanceof Date
        ? row.circuit_until.toISOString()
        : row.circuit_until
      : null,
    consecutiveFailures: row.consecutive_failures,
    retryStrategy: row.retry_strategy || 'EXPONENTIAL',
    retryMaxAttempts:
      row.retry_max_attempts !== undefined && row.retry_max_attempts !== null
        ? Number(row.retry_max_attempts)
        : 8,
    retryBaseDelayMs:
      row.retry_base_delay_ms !== undefined && row.retry_base_delay_ms !== null
        ? Number(row.retry_base_delay_ms)
        : 5000,
    retryMaxDelayMs:
      row.retry_max_delay_ms !== undefined && row.retry_max_delay_ms !== null
        ? Number(row.retry_max_delay_ms)
        : 3600000,
    retryBackoffMultiplier:
      row.retry_backoff_multiplier !== undefined && row.retry_backoff_multiplier !== null
        ? Number(row.retry_backoff_multiplier)
        : 2.0,
    createdAt: row.created_at
      ? row.created_at instanceof Date
        ? row.created_at.toISOString()
        : row.created_at
      : new Date().toISOString(),
  });
}

// ============ EndpointRepository Implementation ============

/**
 * Insert a new endpoint.
 * Encrypts the signing secret at rest using AES-256-GCM before database insertion.
 */
export async function insert(tenantId, url, secret, rateLimitRps, retryOptions = {}) {
  let encrypted;
  let plaintextSecret = null;

  if (typeof secret === 'string') {
    plaintextSecret = secret;
    encrypted = encryptSecret(secret);
  } else if (typeof secret === 'object' && secret !== null && secret.ciphertext) {
    encrypted = secret;
    plaintextSecret = secret.plaintext || null;
  } else {
    throw new Error('Secret must be provided as a string or encrypted secret object');
  }

  const hasCustomRetry =
    retryOptions &&
    (retryOptions.retryStrategy !== undefined ||
      retryOptions.retry_strategy !== undefined ||
      retryOptions.retryMaxAttempts !== undefined ||
      retryOptions.retry_max_attempts !== undefined ||
      retryOptions.retryBaseDelayMs !== undefined ||
      retryOptions.retry_base_delay_ms !== undefined ||
      retryOptions.retryDelayMs !== undefined ||
      retryOptions.retry_delay_ms !== undefined ||
      retryOptions.retryMaxDelayMs !== undefined ||
      retryOptions.retry_max_delay_ms !== undefined ||
      retryOptions.retryBackoffMultiplier !== undefined ||
      retryOptions.retry_backoff_multiplier !== undefined);

  let sql;
  let params;

  if (hasCustomRetry) {
    const retryStrategy = retryOptions.retryStrategy || retryOptions.retry_strategy || 'EXPONENTIAL';
    const retryMaxAttempts = retryOptions.retryMaxAttempts ?? retryOptions.retry_max_attempts ?? 8;
    const retryBaseDelayMs =
      retryOptions.retryBaseDelayMs ??
      retryOptions.retry_base_delay_ms ??
      retryOptions.retryDelayMs ??
      retryOptions.retry_delay_ms ??
      5000;
    const retryMaxDelayMs = retryOptions.retryMaxDelayMs ?? retryOptions.retry_max_delay_ms ?? 3600000;
    const retryBackoffMultiplier =
      retryOptions.retryBackoffMultiplier ?? retryOptions.retry_backoff_multiplier ?? 2.0;

    sql = `
      INSERT INTO endpoints (
        tenant_id,
        url,
        secret,
        rate_limit_rps,
        secret_ciphertext,
        secret_iv,
        secret_tag,
        secret_version,
        retry_strategy,
        retry_max_attempts,
        retry_base_delay_ms,
        retry_max_delay_ms,
        retry_backoff_multiplier
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *
    `;
    params = [
      tenantId,
      url,
      null, // legacy secret column stored as NULL for newly encrypted secrets
      rateLimitRps,
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.tag,
      encrypted.version,
      retryStrategy,
      retryMaxAttempts,
      retryBaseDelayMs,
      retryMaxDelayMs,
      retryBackoffMultiplier,
    ];
  } else {
    sql = `
      INSERT INTO endpoints (
        tenant_id,
        url,
        secret,
        rate_limit_rps,
        secret_ciphertext,
        secret_iv,
        secret_tag,
        secret_version
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *
    `;
    params = [
      tenantId,
      url,
      null, // legacy secret column stored as NULL for newly encrypted secrets
      rateLimitRps,
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.tag,
      encrypted.version,
    ];
  }

  try {
    const result = await query(sql, params);

    const created = mapRowToEndpoint(result.rows[0]);
    if (plaintextSecret && !created.secret) {
      return createEndpoint({ ...created, secret: plaintextSecret });
    }
    return created;
  } catch (error) {
    logger.error('Failed to insert endpoint', { error: error.message });
    throw error;
  }
}

/**
 * Find endpoint by ID (without tenant scoping).
 * @param {string} id - Endpoint UUID
 * @param {Object} [client=null] - Optional database client
 * @returns {Promise<Object|null>} Endpoint domain model or null
 */
export async function findById(id, client = null) {
  const sql = `
    SELECT *
    FROM endpoints
    WHERE id = $1
  `;

  const queryFn = client ? (text, params) => client.query(text, params) : query;

  try {
    const result = await queryFn(sql, [id]);
    if (result.rows.length === 0) {
      return null;
    }
    return mapRowToEndpoint(result.rows[0]);
  } catch (error) {
    logger.error('Failed to find endpoint by ID', {
      error: error.message,
      endpointId: id,
    });
    throw error;
  }
}

/**
 * Find endpoint by ID and tenant (tenant-scoped access).
 */
export async function findByIdAndTenant(id, tenantId) {
  const sql = `
    SELECT *
    FROM endpoints
    WHERE id = $1 AND tenant_id = $2
  `;

  try {
    const result = await query(sql, [id, tenantId]);
    if (result.rows.length === 0) {
      return null;
    }
    return mapRowToEndpoint(result.rows[0]);
  } catch (error) {
    logger.error('Failed to find endpoint by ID and tenant', {
      error: error.message,
    });
    throw error;
  }
}

/**
 * Find all endpoints for a tenant.
 */
export async function findAllByTenant(tenantId) {
  const sql = `
    SELECT *
    FROM endpoints
    WHERE tenant_id = $1
    ORDER BY created_at DESC
  `;

  try {
    const result = await query(sql, [tenantId]);
    return result.rows.map(mapRowToEndpoint);
  } catch (error) {
    logger.error('Failed to find all endpoints for tenant', {
      error: error.message,
    });
    throw error;
  }
}

/**
 * Find active endpoints for a tenant (ORDER BY id for stable lock order).
 */
export async function findActiveByTenant(tenantId, client = null) {
  const sql = `
    SELECT *
    FROM endpoints
    WHERE tenant_id = $1 AND active = true
    ORDER BY id
  `;

  const queryFn = client ? (text, params) => client.query(text, params) : query;

  try {
    const result = await queryFn(sql, [tenantId]);
    return result.rows.map(mapRowToEndpoint);
  } catch (error) {
    logger.error('Failed to find active endpoints for tenant', {
      error: error.message,
    });
    throw error;
  }
}

/**
 * Find active endpoints with deliveries due for dispatch, ordered by earliest due delivery.
 * Uses queue-driven discovery to avoid blind polling of all tenants and endpoints.
 * Preserves strict FIFO ordering by only discovering endpoints whose head-of-line delivery is due.
 *
 * @param {number} limit - Maximum number of candidate endpoints to return
 * @param {Object} [client=null] - Optional database client
 * @returns {Promise<Array<Object>>} List of candidate Endpoint domain models
 */
export async function findDueEndpoints(limit = 50, client = null) {
  const sql = `
    WITH due_endpoints AS (
      SELECT
        e.*,
        MIN(d.next_attempt_at) AS earliest_due
      FROM deliveries d
      JOIN endpoints e ON d.endpoint_id = e.id
      WHERE d.state IN ('PENDING', 'RETRYING')
        AND d.next_attempt_at <= now()
        AND e.active = true
        AND (
          e.circuit_state IS NULL
          OR e.circuit_state != 'OPEN'
          OR e.circuit_until IS NULL
          OR e.circuit_until <= now()
        )
        AND d.seq = (
          SELECT MIN(d2.seq)
          FROM deliveries d2
          WHERE d2.endpoint_id = d.endpoint_id
            AND d2.state IN ('PENDING', 'RETRYING', 'IN_FLIGHT')
        )
      GROUP BY e.id
    ),
    ranked_endpoints AS (
      SELECT
        *,
        ROW_NUMBER() OVER (
          PARTITION BY tenant_id
          ORDER BY earliest_due ASC, id ASC
        ) AS tenant_rank
      FROM due_endpoints
    )
    SELECT *
    FROM ranked_endpoints
    ORDER BY tenant_rank ASC, earliest_due ASC
    LIMIT $1
  `;

  const queryFn = client ? (text, params) => client.query(text, params) : query;

  try {
    const result = await queryFn(sql, [limit]);
    return result.rows.map(mapRowToEndpoint);
  } catch (error) {
    logger.error('Failed to find due endpoints', { error: error.message });
    throw error;
  }
}

/**
 * Update an endpoint.
 */
export async function update(endpoint) {
  const retryStrategy = endpoint.retryStrategy || 'EXPONENTIAL';
  const retryMaxAttempts = endpoint.retryMaxAttempts !== undefined ? endpoint.retryMaxAttempts : 8;
  const retryBaseDelayMs = endpoint.retryBaseDelayMs !== undefined ? endpoint.retryBaseDelayMs : 5000;
  const retryMaxDelayMs = endpoint.retryMaxDelayMs !== undefined ? endpoint.retryMaxDelayMs : 3600000;
  const retryBackoffMultiplier =
    endpoint.retryBackoffMultiplier !== undefined ? endpoint.retryBackoffMultiplier : 2.0;

  const sql = `
    UPDATE endpoints
    SET url = $1,
        active = $2,
        rate_limit_rps = $3,
        circuit_state = $4,
        circuit_until = $5,
        consecutive_failures = $6,
        retry_strategy = $7,
        retry_max_attempts = $8,
        retry_base_delay_ms = $9,
        retry_max_delay_ms = $10,
        retry_backoff_multiplier = $11
    WHERE id = $12 AND tenant_id = $13
    RETURNING *
  `;

  try {
    const result = await query(sql, [
      endpoint.url,
      endpoint.active,
      endpoint.rateLimitRps,
      endpoint.circuitState ? endpoint.circuitState.toString() : 'CLOSED',
      endpoint.circuitUntil,
      endpoint.consecutiveFailures,
      retryStrategy,
      retryMaxAttempts,
      retryBaseDelayMs,
      retryMaxDelayMs,
      retryBackoffMultiplier,
      endpoint.id,
      endpoint.tenantId,
    ]);
    if (result.rows.length === 0) {
      return null;
    }
    return mapRowToEndpoint(result.rows[0]);
  } catch (error) {
    logger.error('Failed to update endpoint', { error: error.message });
    throw error;
  }
}

// ============ SequenceAllocator Implementation ============

/**
 * Allocate the next sequence number for an endpoint.
 * Atomically increments and returns the value BEFORE increment.
 */
export async function allocate(endpointId, client = null) {
  const sql = `
    UPDATE endpoints
    SET next_seq = next_seq + 1
    WHERE id = $1
    RETURNING next_seq - 1 AS allocated_seq
  `;

  const queryFn = client ? (text, params) => client.query(text, params) : query;

  try {
    const result = await queryFn(sql, [endpointId]);
    if (result.rows.length === 0) {
      throw new Error(`Endpoint not found: ${endpointId}`);
    }
    return result.rows[0].allocated_seq;
  } catch (error) {
    logger.error('Failed to allocate sequence number', {
      error: error.message,
      endpointId,
    });
    throw error;
  }
}

// ============ EndpointHealthStore Implementation ============

/**
 * Atomically claim a single HALF_OPEN recovery probe in PostgreSQL across instances.
 * Transitions expired OPEN or expired HALF_OPEN -> active HALF_OPEN with probe lease.
 * @param {string} endpointId
 * @param {number} [nowMs=Date.now()]
 * @param {number} [probeLeaseMs=30000]
 * @returns {Promise<Object|null>} Updated Endpoint domain model if claimed, else null
 */
export async function claimCircuitProbe(endpointId, nowMs = Date.now(), probeLeaseMs = 30000) {
  const nowIso = new Date(nowMs).toISOString();
  const probeUntilIso = new Date(nowMs + probeLeaseMs).toISOString();

  const sql = `
    UPDATE endpoints
    SET circuit_state = 'HALF_OPEN',
        circuit_until = $2::timestamptz
    WHERE id = $1
      AND (
        (circuit_state = 'OPEN' AND (circuit_until IS NULL OR circuit_until <= $3::timestamptz))
        OR
        (circuit_state = 'HALF_OPEN' AND (circuit_until IS NULL OR circuit_until <= $3::timestamptz))
      )
    RETURNING *
  `;

  try {
    const result = await query(sql, [endpointId, probeUntilIso, nowIso]);
    return result?.rows?.[0] ? mapRowToEndpoint(result.rows[0]) : null;
  } catch (error) {
    logger.error('Failed to claim circuit probe', {
      error: error.message,
      endpointId,
    });
    throw error;
  }
}

/**
 * Release an active HALF_OPEN probe lease on cancellation or error so another probe
 * can proceed immediately instead of waiting for probeLeaseMs to expire.
 * @param {string} endpointId
 * @param {string|Date|null} [expectedCircuitUntil=null] - Fencing timestamp from claimed probe
 * @param {string|Date} [restoreUntilIso=new Date().toISOString()]
 * @returns {Promise<Object|null>} Updated Endpoint domain model or null if fenced/not HALF_OPEN
 */
export async function releaseCircuitProbe(
  endpointId,
  expectedCircuitUntil = null,
  restoreUntilIso = new Date().toISOString()
) {
  const untilIso = restoreUntilIso instanceof Date ? restoreUntilIso.toISOString() : restoreUntilIso;
  const expectedIso = expectedCircuitUntil
    ? expectedCircuitUntil instanceof Date
      ? expectedCircuitUntil.toISOString()
      : expectedCircuitUntil
    : null;

  const params = expectedIso ? [endpointId, untilIso, expectedIso] : [endpointId, untilIso];
  const fencingClause = expectedIso ? ' AND circuit_until = $3::timestamptz' : '';

  const sql = `
    UPDATE endpoints
    SET circuit_state = 'OPEN',
        circuit_until = $2::timestamptz
    WHERE id = $1
      AND circuit_state = 'HALF_OPEN'${fencingClause}
    RETURNING *
  `;

  try {
    const result = await query(sql, params);
    const updated = result?.rows?.[0] ? mapRowToEndpoint(result.rows[0]) : null;
    if (updated) {
      invalidateEndpointCacheAsync(updated.tenantId, updated.id);
    }
    return updated;
  } catch (error) {
    logger.error('Failed to release circuit probe', {
      error: error.message,
      endpointId,
    });
    throw error;
  }
}

/**
 * Atomically persist circuit breaker state transition with stale-outcome protection.
 * Prevents concurrent failure counter lost-updates and fences out stale snapshots/probes.
 */
export async function saveCircuit(endpointId, update, options = {}) {
  const ctx = { ...(consumeCircuitUpdateContext(update) || {}), ...options };
  const stateStr = update?.circuitState?.toString() || update?.circuitState;

  if (stateStr === 'HALF_OPEN') {
    const rawUntil = update?.circuitUntil;
    const probeUntilIso = rawUntil
      ? rawUntil instanceof Date
        ? rawUntil.toISOString()
        : rawUntil
      : null;

    const sql = `
      UPDATE endpoints
      SET circuit_state = 'HALF_OPEN',
          circuit_until = $2::timestamptz
      WHERE id = $1
      RETURNING *
    `;

    try {
      const result = await query(sql, [endpointId, probeUntilIso]);
      return result?.rows?.[0] ? mapRowToEndpoint(result.rows[0]) : null;
    } catch (error) {
      logger.error('Failed to save circuit state', {
        error: error.message,
        endpointId,
      });
      throw error;
    }
  }

  const isFailure =
    ctx.isFailure !== undefined
      ? Boolean(ctx.isFailure)
      : Number(update?.consecutiveFailures) > 0 || stateStr === 'OPEN';
  const previousState = ctx.previousState?.toString() || ctx.previousState || null;
  const expectedCircuitUntil = ctx.expectedCircuitUntil
    ? ctx.expectedCircuitUntil instanceof Date
      ? ctx.expectedCircuitUntil.toISOString()
      : ctx.expectedCircuitUntil
    : null;
  const nowMs = Number.isFinite(ctx.now) ? ctx.now : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const threshold = ctx.failureThreshold ?? config?.circuit?.failureThreshold ?? 5;
  const openDurationMs = ctx.openDurationMs ?? config?.circuit?.openDurationMs ?? 60000;
  const rawUntil = update?.circuitUntil;
  const openUntilIso = rawUntil
    ? rawUntil instanceof Date
      ? rawUntil.toISOString()
      : rawUntil
    : new Date(nowMs + openDurationMs).toISOString();

  let sql;
  let params;

  if (isFailure) {
    if (previousState === 'HALF_OPEN') {
      params = expectedCircuitUntil
        ? [endpointId, openUntilIso, expectedCircuitUntil]
        : [endpointId, openUntilIso];
      const fencing = expectedCircuitUntil ? ' AND circuit_until = $3::timestamptz' : '';
      sql = `
        UPDATE endpoints
        SET circuit_state = 'OPEN',
            circuit_until = $2::timestamptz,
            consecutive_failures = consecutive_failures + 1
        WHERE id = $1
          AND circuit_state = 'HALF_OPEN'${fencing}
        RETURNING *
      `;
    } else if (previousState === 'CLOSED') {
      params = [endpointId, threshold, openUntilIso];
      sql = `
        UPDATE endpoints
        SET consecutive_failures = consecutive_failures + 1,
            circuit_state = CASE
              WHEN consecutive_failures + 1 >= $2 THEN 'OPEN'
              ELSE 'CLOSED'
            END,
            circuit_until = CASE
              WHEN consecutive_failures + 1 >= $2 THEN $3::timestamptz
              ELSE NULL
            END
        WHERE id = $1
          AND circuit_state = 'CLOSED'
        RETURNING *
      `;
    } else {
      params = [endpointId, threshold, openUntilIso, nowIso];
      sql = `
        UPDATE endpoints
        SET consecutive_failures = consecutive_failures + 1,
            circuit_state = CASE
              WHEN circuit_state IN ('HALF_OPEN', 'OPEN') THEN 'OPEN'
              WHEN consecutive_failures + 1 >= $2 THEN 'OPEN'
              ELSE 'CLOSED'
            END,
            circuit_until = CASE
              WHEN circuit_state IN ('HALF_OPEN', 'OPEN') OR consecutive_failures + 1 >= $2 THEN $3::timestamptz
              ELSE NULL
            END
        WHERE id = $1
          AND NOT (circuit_state = 'OPEN' AND circuit_until > $4::timestamptz)
        RETURNING *
      `;
    }
  } else {
    // Success / reset to CLOSED
    if (previousState === 'HALF_OPEN') {
      params = expectedCircuitUntil ? [endpointId, expectedCircuitUntil] : [endpointId];
      const fencing = expectedCircuitUntil ? ' AND circuit_until = $2::timestamptz' : '';
      sql = `
        UPDATE endpoints
        SET circuit_state = 'CLOSED',
            circuit_until = NULL,
            consecutive_failures = 0
        WHERE id = $1
          AND circuit_state = 'HALF_OPEN'${fencing}
        RETURNING *
      `;
    } else if (previousState === 'CLOSED') {
      params = [endpointId];
      sql = `
        UPDATE endpoints
        SET circuit_state = 'CLOSED',
            circuit_until = NULL,
            consecutive_failures = 0
        WHERE id = $1
          AND circuit_state = 'CLOSED'
        RETURNING *
      `;
    } else {
      params = [endpointId];
      sql = `
        UPDATE endpoints
        SET circuit_state = 'CLOSED',
            circuit_until = NULL,
            consecutive_failures = 0
        WHERE id = $1
        RETURNING *
      `;
    }
  }

  try {
    const result = await query(sql, params);
    const updated = result?.rows?.[0] ? mapRowToEndpoint(result.rows[0]) : null;
    if (updated && (isFailure || previousState !== 'CLOSED')) {
      invalidateEndpointCacheAsync(updated.tenantId, updated.id);
    }
    return updated;
  } catch (error) {
    logger.error('Failed to save circuit state', {
      error: error.message,
      endpointId,
    });
    throw error;
  }
}

/**
 * Deactivate an endpoint.
 */
export async function deactivate(endpointId, client = null) {
  const sql = `
    UPDATE endpoints
    SET active = false
    WHERE id = $1
    RETURNING id, tenant_id
  `;

  const queryFn = client ? (text, params) => client.query(text, params) : query;

  try {
    const result = await queryFn(sql, [endpointId]);
    const row = result?.rows?.[0];
    if (row) {
      if (client && isManagedTransactionClient(client)) {
        registerTransactionHooks(client, {
          onCommit: async () => {
            invalidateEndpointCacheAsync(row.tenant_id, row.id);
          },
        });
      } else {
        invalidateEndpointCacheAsync(row.tenant_id, row.id);
      }
      return { id: row.id, tenantId: row.tenant_id, active: false };
    }
    return null;
  } catch (error) {
    logger.error('Failed to deactivate endpoint', {
      error: error.message,
      endpointId,
    });
    throw error;
  }
}

/**
 * Rotate an endpoint's webhook signing secret atomically, encrypting both the new secret
 * and optional grace-period previous secret at rest via AES-256-GCM.
 *
 * @param {string} endpointId - Endpoint UUID
 * @param {string} tenantId - Tenant UUID for tenant-scoped isolation
 * @param {string} newSecret - Newly generated signing secret (plaintext before encryption)
 * @param {string|null} [previousSecret=null] - Previous secret to retain during grace period
 * @param {string|Date|null} [previousSecretExpiresAt=null] - Expiration timestamp for previous secret
 * @returns {Promise<Object|null>} Updated Endpoint domain model or null if not found
 */
export async function rotateSecret(
  endpointId,
  tenantId,
  newSecret,
  previousSecret = null,
  previousSecretExpiresAt = null
) {
  const encryptedNew = encryptSecret(newSecret);
  const encryptedPrev =
    previousSecret && previousSecretExpiresAt ? encryptSecret(previousSecret) : null;

  const sql = `
    UPDATE endpoints
    SET secret = NULL,
        secret_ciphertext = $1,
        secret_iv = $2,
        secret_tag = $3,
        secret_version = $4,
        previous_secret_ciphertext = $5,
        previous_secret_iv = $6,
        previous_secret_tag = $7,
        previous_secret_version = $8,
        previous_secret_expires_at = $9,
        secret_rotated_at = now()
    WHERE id = $10 AND tenant_id = $11
    RETURNING *
  `;

  try {
    const result = await query(sql, [
      encryptedNew.ciphertext,
      encryptedNew.iv,
      encryptedNew.tag,
      encryptedNew.version,
      encryptedPrev ? encryptedPrev.ciphertext : null,
      encryptedPrev ? encryptedPrev.iv : null,
      encryptedPrev ? encryptedPrev.tag : null,
      encryptedPrev ? encryptedPrev.version : null,
      encryptedPrev ? previousSecretExpiresAt : null,
      endpointId,
      tenantId,
    ]);

    if (result.rows.length === 0) {
      return null;
    }

    const updated = mapRowToEndpoint(result.rows[0]);
    return updated.secret
      ? updated
      : createEndpoint({ ...updated, secret: newSecret, previousSecret });
  } catch (error) {
    logger.error('Failed to rotate endpoint signing secret', {
      error: error.message,
      endpointId,
    });
    throw error;
  }
}

export default {
  // EndpointRepository
  insert,
  findById,
  findByIdAndTenant,
  findAllByTenant,
  findActiveByTenant,
  findDueEndpoints,
  update,
  rotateSecret,
  // SequenceAllocator
  allocate,
  // EndpointHealthStore
  claimCircuitProbe,
  releaseCircuitProbe,
  saveCircuit,
  deactivate,
};
