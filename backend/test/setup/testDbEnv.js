/**
 * Resolves database environment overrides so Vitest integration tests run against
 * an isolated test database (default: webhooks_test) rather than the live dev
 * database polled by Docker services.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

export const DEV_DB_NAME = 'webhooks';
export const DEFAULT_TEST_DB_NAME = 'webhooks_test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readDotenvValue(key) {
  const candidates = [
    path.resolve(__dirname, '../../.env'),
    path.resolve(__dirname, '../../../.env'),
  ];
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = dotenv.parse(fs.readFileSync(filePath));
      if (parsed[key] && parsed[key].trim() !== '') {
        return parsed[key].trim();
      }
    } catch {
      // Ignore unreadable optional .env files
    }
  }
  return null;
}

function extractDbNameFromUrl(urlStr) {
  try {
    const name = new URL(urlStr).pathname.replace(/^\/+/, '');
    return name || null;
  } catch {
    return null;
  }
}

/**
 * Resolve environment variables for the isolated test database.
 * Respects explicit TEST_DATABASE_URL / TEST_DATABASE_NAME overrides and
 * preserves CI-provided non-dev DATABASE_NAME / DATABASE_URL values.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @param {Object} [options]
 * @param {boolean} [options.readDotenv=false] - Inspect local .env files for DATABASE_URL/DATABASE_NAME
 * @returns {Record<string, string>}
 */
export function resolveTestDbEnv(env = process.env, { readDotenv = false } = {}) {
  if (env.TEST_DATABASE_URL && env.TEST_DATABASE_URL.trim() !== '') {
    const testUrl = env.TEST_DATABASE_URL.trim();
    const dbFromUrl = extractDbNameFromUrl(testUrl);
    if (dbFromUrl === DEV_DB_NAME) {
      throw new Error(`Refusing to target development database "${DEV_DB_NAME}" via TEST_DATABASE_URL`);
    }
    return dbFromUrl
      ? { DATABASE_URL: testUrl, DATABASE_NAME: dbFromUrl }
      : { DATABASE_URL: testUrl };
  }

  const explicitTestDb =
    env.TEST_DATABASE_NAME && env.TEST_DATABASE_NAME.trim() !== ''
      ? env.TEST_DATABASE_NAME.trim()
      : null;

  if (explicitTestDb === DEV_DB_NAME) {
    throw new Error(`Refusing to target development database "${DEV_DB_NAME}" via TEST_DATABASE_NAME`);
  }

  const envDbName =
    env.DATABASE_NAME && env.DATABASE_NAME.trim() !== ''
      ? env.DATABASE_NAME.trim()
      : readDotenv
        ? readDotenvValue('DATABASE_NAME')
        : null;

  const targetDbName =
    explicitTestDb ||
    (envDbName && envDbName !== DEV_DB_NAME ? envDbName : DEFAULT_TEST_DB_NAME);

  const rawDbUrl =
    env.DATABASE_URL && env.DATABASE_URL.trim() !== ''
      ? env.DATABASE_URL.trim()
      : readDotenv
        ? readDotenvValue('DATABASE_URL')
        : null;

  if (rawDbUrl) {
    try {
      const parsed = new URL(rawDbUrl);
      const urlDbName = parsed.pathname.replace(/^\/+/, '');
      if (explicitTestDb || urlDbName === DEV_DB_NAME || urlDbName === '') {
        parsed.pathname = `/${targetDbName}`;
        return {
          DATABASE_URL: parsed.toString(),
          DATABASE_NAME: targetDbName,
        };
      }
      return { DATABASE_NAME: urlDbName };
    } catch {
      return { DATABASE_NAME: targetDbName };
    }
  }

  return { DATABASE_NAME: targetDbName };
}

/**
 * Apply resolved test database environment variables to process.env before
 * loading config/index.js (which loads .env files without overriding existing vars).
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
export function applyTestDbEnv(env = process.env) {
  const overrides = resolveTestDbEnv(env, { readDotenv: true });
  for (const [key, value] of Object.entries(overrides)) {
    env[key] = value;
  }
}

/**
 * Verify at runtime against PostgreSQL that the active connection is NOT the
 * shared development database before any destructive test setup/cleanup runs.
 *
 * @param {Function} queryFn - Query function returning { rows: [{ db }] }
 * @returns {Promise<string>} Connected database name
 */
export async function assertIsolatedTestDatabase(queryFn) {
  const res = await queryFn('SELECT current_database() AS db');
  const currentDb = res?.rows?.[0]?.db;
  if (!currentDb || currentDb === DEV_DB_NAME) {
    throw new Error(
      `Refusing destructive test operation against database "${currentDb || 'unknown'}"`
    );
  }
  return currentDb;
}
