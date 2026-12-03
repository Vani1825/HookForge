/**
 * JdbcApiKeyRepository - Multiple workspace API keys per tenant with revocation, rotation, and security auditing.
 */

import { query, transaction } from '../../config/database.js';
import logger from '../../utils/logger.js';
import { recordRevokedKeyUsage } from '../../services/security/securityAlertService.js';
import { sharedApiKeyCache } from '../../services/tenant/tenantKeyCache.js';
import { getRedisClient, isRedisCommandReady } from '../../config/redis.js';

/**
 * Create a new API key record for a tenant.
 * @param {Object} data
 * @param {string} data.tenantId
 * @param {string} data.name
 * @param {string} data.keyPrefix
 * @param {string} data.keyHash - SHA-256 hash of API key
 * @param {Object} [client]
 * @returns {Promise<Object>}
 */
export async function createApiKey({ tenantId, name, keyPrefix, keyHash }, client = null) {
  const sql = `
    INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, created_at)
    VALUES ($1, $2, $3, $4, NOW())
    RETURNING id, tenant_id, name, key_prefix, created_at, last_used_at, revoked_at
  `;
  const params = [tenantId, name.trim(), keyPrefix, keyHash];
  try {
    const res = client ? await client.query(sql, params) : await query(sql, params);
    return res.rows[0];
  } catch (err) {
    logger.error('Failed to create api key record', { error: err.message, tenantId });
    throw err;
  }
}

/**
 * Find API key by ID and tenantId.
 * @param {string} keyId
 * @param {string} tenantId
 * @returns {Promise<Object|null>}
 */
export async function findKeyById(keyId, tenantId) {
  const sql = `
    SELECT id, tenant_id, name, key_prefix, created_at, last_used_at, revoked_at
    FROM api_keys
    WHERE id = $1 AND tenant_id = $2
    LIMIT 1
  `;
  try {
    const res = await query(sql, [keyId, tenantId]);
    return res.rows[0] || null;
  } catch (err) {
    logger.error('Failed to find api key by id', { error: err.message, keyId, tenantId });
    throw err;
  }
}

/**
 * Find active API key by its SHA-256 hash.
 * If key was revoked, detects and records a revoked-key security alert.
 * @param {string} keyHash
 * @returns {Promise<Object|null>}
 */
export async function findActiveByKeyHash(keyHash) {
  const sql = `
    SELECT ak.id, ak.tenant_id, ak.name, ak.key_prefix, ak.created_at, ak.last_used_at, ak.revoked_at,
           t.name as tenant_name
    FROM api_keys ak
    JOIN tenants t ON ak.tenant_id = t.id
    WHERE ak.key_hash = $1
    LIMIT 1
  `;
  try {
    const res = await query(sql, [keyHash]);
    if (res.rows.length === 0) return null;

    const row = res.rows[0];

    // If key is revoked, reject authentication and trigger security alert
    if (row.revoked_at) {
      logger.warn('Authentication attempted with revoked API key', {
        keyId: row.id,
        tenantId: row.tenant_id,
        keyName: row.name,
      });
      recordRevokedKeyUsage(row.tenant_id, {
        keyId: row.id,
        keyName: row.name,
      }).catch(() => {});
      return null;
    }

    // Asynchronously update last_used_at
    query('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [row.id]).catch(() => {});

    return {
      id: row.id,
      tenantId: row.tenant_id,
      name: row.name,
      tenantName: row.tenant_name,
    };
  } catch (err) {
    logger.error('Failed to find active api key by hash', { error: err.message });
    throw err;
  }
}

/**
 * Resolve an API key while preserving revoked-key state for authentication.
 * Returning the revoked state prevents legacy tenant-key compatibility from
 * accidentally accepting a managed key after it has been revoked.
 * @param {string} keyHash
 * @returns {Promise<Object|null>}
 */
export async function findByKeyHash(keyHash) {
  if (!keyHash) return null;

  const client = getRedisClient();
  const useRedisCache = Boolean(client && isRedisCommandReady(client));

  const fetchFromDb = async () => {
    const sql = `
      SELECT ak.id, ak.tenant_id, ak.name, ak.key_prefix, ak.created_at,
             ak.last_used_at, ak.revoked_at, t.name as tenant_name
      FROM api_keys ak
      JOIN tenants t ON ak.tenant_id = t.id
      WHERE ak.key_hash = $1
      LIMIT 1
    `;
    try {
      const res = await query(sql, [keyHash]);
      const row = res.rows[0];
      if (!row) return null;

      if (row.revoked_at) {
        logger.warn('Authentication attempted with revoked API key', {
          keyId: row.id,
          tenantId: row.tenant_id,
          keyName: row.name,
        });
        recordRevokedKeyUsage(row.tenant_id, {
          keyId: row.id,
          keyName: row.name,
        }).catch(() => {});
        return {
          revoked: true,
          keyId: row.id,
          tenantId: row.tenant_id,
          keyName: row.name,
        };
      }

      query('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [row.id]).catch(() => {});
      return {
        id: row.id,
        tenantId: row.tenant_id,
        name: row.name,
        tenantName: row.tenant_name,
        revoked: false,
      };
    } catch (err) {
      logger.error('Failed to resolve api key status', { error: err.message });
      throw err;
    }
  };

  if (!useRedisCache) {
    const res = await fetchFromDb();
    if (res?.revoked) {
      return { revoked: true };
    }
    return res;
  }

  let fromDb = false;
  const resolved = await sharedApiKeyCache.getOrFetch(
    keyHash,
    async () => {
      fromDb = true;
      return await fetchFromDb();
    },
    { cacheValuePredicate: (val) => Boolean(val && (val.id || val.revoked)) }
  );

  if (!resolved) {
    return null;
  }

  if (resolved.revoked) {
    if (!fromDb && resolved.tenantId) {
      logger.warn('Authentication attempted with cached revoked API key', {
        keyId: resolved.keyId,
        tenantId: resolved.tenantId,
        keyName: resolved.keyName,
      });
      recordRevokedKeyUsage(resolved.tenantId, {
        keyId: resolved.keyId,
        keyName: resolved.keyName,
      }).catch(() => {});
    }
    return { revoked: true };
  }

  if (!fromDb && resolved.id) {
    // Debounce last_used_at writes across high-throughput cached hits (max 1 write/60s per key)
    client
      .set(`auth:apikey:used:${resolved.id}`, '1', 'EX', 60, 'NX')
      .then((acquired) => {
        if (acquired === 'OK') {
          return query('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [resolved.id]);
        }
        return null;
      })
      .catch(() => {});
  }

  return resolved;
}

/**
 * List all API keys for a tenant.
 * Note: Never returns key hashes.
 * @param {string} tenantId
 * @returns {Promise<Array<Object>>}
 */
export async function listByTenantId(tenantId) {
  const sql = `
    SELECT id, tenant_id, name, key_prefix, created_at, last_used_at, revoked_at
    FROM api_keys
    WHERE tenant_id = $1
    ORDER BY created_at DESC
  `;
  try {
    const res = await query(sql, [tenantId]);
    return res.rows;
  } catch (err) {
    logger.error('Failed to list api keys by tenant', { error: err.message, tenantId });
    throw err;
  }
}

/**
 * Revoke an API key.
 * @param {string} keyId
 * @param {string} tenantId
 * @returns {Promise<boolean>}
 */
export async function revokeApiKey(keyId, tenantId) {
  const sql = `
    UPDATE api_keys
    SET revoked_at = NOW()
    WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL
    RETURNING id, name, key_hash
  `;
  try {
    const res = await query(sql, [keyId, tenantId]);
    if (res.rowCount > 0) {
      const revokedRow = res.rows?.[0];
      if (revokedRow?.key_hash) {
        await sharedApiKeyCache.markRevoked(revokedRow.key_hash, {
          keyId: revokedRow.id,
          tenantId,
          keyName: revokedRow.name,
        });
      }
      return true;
    }
    return false;
  } catch (err) {
    logger.error('Failed to revoke api key', { error: err.message, keyId, tenantId });
    throw err;
  }
}

/**
 * Rotate an existing API key.
 * Revokes the old key and creates a replacement key with the same name.
 * @param {Object} params
 * @param {string} params.keyId - ID of key being rotated
 * @param {string} params.tenantId
 * @param {string} params.newKeyPrefix
 * @param {string} params.newKeyHash
 * @param {string} [params.name]
 * @returns {Promise<Object>} The newly created API key record
 */
export async function rotateApiKey({ keyId, tenantId, newKeyPrefix, newKeyHash, name = null }) {
  let revokedKeyHash = null;
  let revokedKeyMeta = null;

  const rotated = await transaction(async (client) => {
    const existingResult = await client.query(
      `SELECT id, tenant_id, name, key_hash, revoked_at
       FROM api_keys
       WHERE id = $1 AND tenant_id = $2
       FOR UPDATE`,
      [keyId, tenantId]
    );
    const existingKey = existingResult.rows[0];
    if (!existingKey) {
      throw new Error('API key to rotate not found');
    }
    if (existingKey.revoked_at) {
      throw new Error('Cannot rotate an already revoked API key');
    }

    revokedKeyHash = existingKey.key_hash || null;
    revokedKeyMeta = {
      keyId: existingKey.id,
      tenantId,
      keyName: existingKey.name,
    };

    const effectiveName = name || existingKey.name;
    await client.query(
      `UPDATE api_keys
       SET revoked_at = NOW()
       WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL`,
      [keyId, tenantId]
    );
    const newKey = await createApiKey({
      tenantId,
      name: effectiveName,
      keyPrefix: newKeyPrefix,
      keyHash: newKeyHash,
    }, client);

    return {
      ...newKey,
      previousKeyId: keyId,
    };
  });

  if (revokedKeyHash) {
    await sharedApiKeyCache.markRevoked(revokedKeyHash, revokedKeyMeta);
  }

  return rotated;
}

export default {
  createApiKey,
  findKeyById,
  findActiveByKeyHash,
  findByKeyHash,
  listByTenantId,
  revokeApiKey,
  rotateApiKey,
};
