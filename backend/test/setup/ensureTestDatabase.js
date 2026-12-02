/**
 * Vitest globalSetup: ensures the isolated test database exists and has all
 * migrations applied when PostgreSQL is reachable. If PostgreSQL is offline
 * (e.g. running unit tests in an environment without DB), skips silently.
 */

import pg from 'pg';
import { applyTestDbEnv, DEV_DB_NAME } from './testDbEnv.js';

const { Pool } = pg;

const CONNECT_TIMEOUT_MS = 2500;

function quoteIdent(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function isUnreachableDbError(err) {
  const code = err?.code;
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EHOSTUNREACH' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    msg.includes('connection terminated') ||
    msg.includes('timeout expired')
  );
}

function replaceDbInUrl(urlStr, newDbName) {
  const parsed = new URL(urlStr);
  parsed.pathname = `/${newDbName}`;
  return parsed.toString();
}

function buildAdminDbConfig(dbConfig, adminDbName) {
  if (dbConfig.url) {
    return {
      ...dbConfig,
      url: replaceDbInUrl(dbConfig.url, adminDbName),
      database: adminDbName,
    };
  }
  return {
    ...dbConfig,
    database: adminDbName,
  };
}

function getTargetDatabaseName(dbConfig) {
  if (dbConfig.url) {
    try {
      const name = new URL(dbConfig.url).pathname.replace(/^\/+/, '');
      if (name) return name;
    } catch {
      // Fallback to discrete database field
    }
  }
  return dbConfig.database;
}

async function createDatabaseIfMissing(dbConfig, buildPoolConfig) {
  const targetDb = getTargetDatabaseName(dbConfig);
  if (!targetDb) return;

  const adminCandidates = ['postgres', 'webhooks'];
  let lastErr = null;

  for (const adminDb of adminCandidates) {
    if (adminDb === targetDb) continue;
    const adminPool = new Pool({
      ...buildPoolConfig(buildAdminDbConfig(dbConfig, adminDb)),
      max: 1,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    });
    try {
      const existing = await adminPool.query(
        'SELECT 1 FROM pg_database WHERE datname = $1',
        [targetDb]
      );
      if (existing.rowCount === 0) {
        await adminPool.query(`CREATE DATABASE ${quoteIdent(targetDb)}`);
      }
      return;
    } catch (err) {
      lastErr = err;
      if (isUnreachableDbError(err)) {
        throw err;
      }
    } finally {
      await adminPool.end().catch(() => {});
    }
  }

  if (lastErr) {
    throw lastErr;
  }
}

export default async function setup() {
  applyTestDbEnv(process.env);

  const [{ default: config }, { buildPoolConfig }, { runMigrations }] = await Promise.all([
    import('../../src/config/index.js'),
    import('../../src/config/database.js'),
    import('../../scripts/migrate.js'),
  ]);

  const dbConfig = config.database;
  if (!dbConfig?.url && !dbConfig?.host) {
    return;
  }

  const targetDb = getTargetDatabaseName(dbConfig);
  if (!targetDb || targetDb === DEV_DB_NAME) {
    throw new Error(
      `Refusing to run test database setup against development database "${targetDb || 'unknown'}"`
    );
  }

  const probePool = new Pool({
    ...buildPoolConfig(dbConfig),
    max: 1,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });

  let needsCreate = false;
  try {
    await probePool.query('SELECT 1');
  } catch (err) {
    if (err?.code === '3D000') {
      needsCreate = true;
    } else if (isUnreachableDbError(err) || err?.code === '28P01') {
      // PostgreSQL unavailable or not configured for local tests; let unit tests run
      // and let integration tests report connection state directly.
      return;
    } else {
      throw err;
    }
  } finally {
    await probePool.end().catch(() => {});
  }

  if (needsCreate) {
    await createDatabaseIfMissing(dbConfig, buildPoolConfig);
  }

  await runMigrations({ dbConfig, quiet: true, throwOnError: true });
}
