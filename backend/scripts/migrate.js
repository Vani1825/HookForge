/**
 * Database migration script.
 * Runs SQL migrations from the migrations directory.
 */

import pg from 'pg';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import config from '../src/config/index.js';
import { buildPoolConfig } from '../src/config/database.js';
import { sanitizeErrorMessage } from '../src/utils/redaction.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const { Pool } = pg;

/**
 * Extract numeric version prefix from a Flyway-style migration filename (`V10__name.sql`).
 * @param {string} filename
 * @returns {number|null}
 */
export function parseMigrationVersion(filename) {
  const match = /^V(\d+)__.+\.sql$/i.exec(String(filename || ''));
  return match ? Number(match[1]) : null;
}

/**
 * Sort migration filenames numerically by version (`V2` < `V9` < `V10`) with
 * lexicographic tie-breaking, and reject duplicate version prefixes >= 10.
 * Existing applied V9 migrations (`V9__endpoint_secret_rotation.sql` and
 * `V9__rbac_audit_and_security_alerts.sql`) remain supported without renaming.
 *
 * @param {Array<string>} files
 * @returns {Array<string>}
 */
export function sortAndValidateMigrationFiles(files) {
  const sqlFiles = files.filter((file) => file.endsWith('.sql'));
  const byVersion = new Map();

  for (const file of sqlFiles) {
    const version = parseMigrationVersion(file);
    if (version !== null && version >= 10) {
      const existing = byVersion.get(version) || [];
      existing.push(file);
      byVersion.set(version, existing);
    }
  }

  for (const [version, matches] of byVersion.entries()) {
    if (matches.length > 1) {
      throw new Error(
        `Duplicate migration version prefix V${version} detected (${matches.join(', ')}). Allocate sequential unique prefixes.`
      );
    }
  }

  return [...sqlFiles].sort((a, b) => {
    const va = parseMigrationVersion(a);
    const vb = parseMigrationVersion(b);
    if (va !== null && vb !== null && va !== vb) {
      return va - vb;
    }
    return a.localeCompare(b);
  });
}

/**
 * Run pending SQL migrations against the configured PostgreSQL database.
 * @param {Object} [options]
 * @param {Object} [options.dbConfig=config.database] - Database connection config
 * @param {boolean} [options.quiet=false] - Suppress progress logs when invoked from test setup
 * @param {boolean} [options.throwOnError=false] - Rethrow errors instead of setting process.exitCode
 */
export async function runMigrations({
  dbConfig = config.database,
  quiet = false,
  throwOnError = false,
} = {}) {
  const pool = new Pool(buildPoolConfig(dbConfig));
  const log = quiet ? () => {} : console.log;
  let client = null;
  try {
    client = await pool.connect();
    log('Running database migrations...');

    // Ensure migration tracking table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // Check existing applied migrations
    const { rows: appliedRows } = await client.query(
      'SELECT name FROM schema_migrations'
    );
    const appliedSet = new Set(appliedRows.map((r) => r.name));

    // Get all migration files sorted numerically by version
    const migrationsDir = path.join(__dirname, '../migrations');
    const files = sortAndValidateMigrationFiles(fs.readdirSync(migrationsDir));

    for (const file of files) {
      if (appliedSet.has(file)) {
        log(`Migration ${file} already applied, skipping.`);
        continue;
      }

      // If this is V1__init.sql and the tenants table already exists from earlier setup
      if (file === 'V1__init.sql') {
        const checkTable = await client.query(
          "SELECT to_regclass('public.tenants') as exists"
        );
        if (checkTable.rows[0].exists) {
          log(
            `Tables already initialized; recording ${file} as applied.`
          );
          await client.query(
            'INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING',
            [file]
          );
          continue;
        }
      }

      log(`Applying migration ${file}...`);
      const filePath = path.join(migrationsDir, file);
      const sql = fs.readFileSync(filePath, 'utf8');

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (name) VALUES ($1)',
          [file]
        );
        await client.query('COMMIT');
        log(`Migration ${file} applied successfully.`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    log('All migrations completed successfully');
  } catch (error) {
    if (throwOnError) {
      throw error;
    }
    console.error(
      'Migration failed:',
      sanitizeErrorMessage(error?.message) || 'Unknown migration error'
    );
    process.exitCode = 1;
  } finally {
    if (client) {
      client.release();
    }
    await pool.end();
  }
}

function isDirectExecution() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return path.resolve(process.argv[1]) === __filename;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runMigrations();
}
