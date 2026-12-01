/**
 * PostgreSQL connection pool configuration.
 * Uses pg library with connection pooling, bounded startup retries, and sanitized logging.
 */

import pg from 'pg';
import config from './index.js';
import logger from '../utils/logger.js';
import { sanitizeErrorMessage } from '../utils/redaction.js';

const { Pool } = pg;

/**
 * Build pg Pool configuration from validated config.database.
 */
export function buildPoolConfig(dbConfig = config.database) {
  const base = {
    max: dbConfig.poolMax,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  };
  if (dbConfig.ssl) {
    base.ssl = dbConfig.ssl;
  }
  if (dbConfig.url) {
    return {
      ...base,
      connectionString: dbConfig.url,
    };
  }
  return {
    ...base,
    host: dbConfig.host,
    port: dbConfig.port,
    database: dbConfig.database,
    user: dbConfig.user,
    password: dbConfig.password,
  };
}

const poolConfig = buildPoolConfig(config.database);
const pool = new Pool(poolConfig);
let poolClosed = false;

// Log idle client errors without leaking credentials or hard-crashing active requests;
// pg-pool automatically evicts the errored idle client and opens a fresh one on demand.
pool.on('error', (err) => {
  logger.error('Unexpected error on idle PostgreSQL client', {
    error: sanitizeErrorMessage(err?.message) || 'Unknown PostgreSQL idle client error',
    code: err?.code,
  });
});

/**
 * Test database connection with optional bounded startup retries.
 */
export async function testConnection({ maxAttempts = 1, retryDelayMs = 1000 } = {}) {
  const attempts = Math.max(1, Number(maxAttempts) || 1);

  for (let attempt = 1; attempt <= attempts; attempt++) {
    let client = null;
    try {
      client = await pool.connect();
      const result = await client.query('SELECT NOW()');
      logger.info('Database connection successful', { timestamp: result.rows[0].now });
      return true;
    } catch (error) {
      const safeError = sanitizeErrorMessage(error?.message) || 'Database connection failed';
      if (attempt >= attempts) {
        logger.error('Database connection failed', { attempt, maxAttempts: attempts, error: safeError });
        throw error;
      }
      logger.warn('Database connection attempt failed, retrying...', {
        attempt,
        maxAttempts: attempts,
        retryDelayMs,
        error: safeError,
      });
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    } finally {
      if (client) {
        client.release();
      }
    }
  }
  return false;
}

/**
 * Get a client from the pool for transactional operations
 */
export async function getClient() {
  return await pool.connect();
}

/**
 * Execute a query with the pool
 */
export async function query(text, params) {
  const start = Date.now();
  try {
    const result = await pool.query(text, params);
    const duration = Date.now() - start;
    logger.debug('Executed query', { duration, rows: result.rowCount });
    return result;
  } catch (error) {
    const duration = Date.now() - start;
    logger.error('Query failed', {
      duration,
      error: sanitizeErrorMessage(error?.message) || 'Query execution error',
    });
    throw error;
  }
}

/**
 * Execute a transaction with a callback.
 * Ensures broken clients are discarded cleanly if ROLLBACK fails.
 */
export async function transaction(callback) {
  const client = await pool.connect();
  let rollbackError = null;
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      rollbackError = rbErr;
      logger.warn('Transaction rollback failed', {
        error: sanitizeErrorMessage(rbErr?.message) || 'Rollback failed',
      });
    }
    throw error;
  } finally {
    client.release(Boolean(rollbackError));
  }
}

/**
 * Close the pool gracefully (idempotent)
 */
export async function closePool() {
  if (poolClosed) {
    return;
  }
  poolClosed = true;
  try {
    await pool.end();
    logger.info('Database pool closed');
  } catch (error) {
    logger.error('Error closing database pool', {
      error: sanitizeErrorMessage(error?.message) || 'Pool close error',
    });
    throw error;
  }
}

export default pool;
