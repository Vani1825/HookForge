/**
 * Configuration loader for HookForge.
 * All tunables live here with defaults from the reference implementation.
 * Environment variables override defaults.
 */

import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseAndValidateKey } from '../utils/secretEncryption.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_NODE_ENVS = new Set(['development', 'test', 'production', 'staging']);

const DISALLOWED_PRODUCTION_ENCRYPTION_KEYS = new Set([
  'your-32-byte-base64-encryption-key-here',
  'xtjJgOfow8xiWAGfiGe6t0aS9tD2ml8WQyA+524ki7A=',
]);

const WEAK_PASSWORDS = new Set([
  'webhooks',
  'password',
  'postgres',
  'changeme',
  'admin',
  'hookforge',
  '123456',
  'secret',
]);

// Load local .env files only outside production so container/orchestrator env
// is never supplemented or masked by stray dotenv files on disk.
const initialEnv = (process.env.NODE_ENV || process.env.APP_ENV || 'development')
  .trim()
  .toLowerCase();
if (initialEnv !== 'production') {
  // 1. Current working directory .env
  dotenv.config();
  // 2. backend/.env (if executed from project root)
  dotenv.config({ path: path.resolve(__dirname, '../../.env') });
  // 3. Root .env (if executed from backend directory)
  dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
}

/**
 * Parse and validate NODE_ENV / APP_ENV.
 */
export function parseNodeEnv(val) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return 'development';
  }
  const normalized = String(val).trim().toLowerCase();
  if (!ALLOWED_NODE_ENVS.has(normalized)) {
    throw new Error(
      `NODE_ENV/APP_ENV must be one of: ${Array.from(ALLOWED_NODE_ENVS).join(', ')}`
    );
  }
  return normalized;
}

/**
 * Parse TCP port number (1..65535).
 */
export function parsePort(val, defaultVal, varName) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return defaultVal;
  }
  const parsed = Number(String(val).trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${varName} must be an integer between 1 and 65535`);
  }
  return parsed;
}

/**
 * Parse positive safe integer from string/number.
 */
export function parsePositiveSafeInt(val, defaultVal, varName) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return defaultVal;
  }
  const parsed = Number(String(val).trim());
  if (!Number.isInteger(parsed) || parsed <= 0 || !Number.isSafeInteger(parsed)) {
    throw new Error(`${varName} must be a positive safe integer`);
  }
  return parsed;
}

/**
 * Parse non-negative safe integer from string/number.
 */
export function parseNonNegativeSafeInt(val, defaultVal, varName) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return defaultVal;
  }
  const parsed = Number(String(val).trim());
  if (!Number.isInteger(parsed) || parsed < 0 || !Number.isSafeInteger(parsed)) {
    throw new Error(`${varName} must be a non-negative safe integer`);
  }
  return parsed;
}

/**
 * Strictly parse boolean configuration values ('true'/'false'/'1'/'0').
 */
export function parseBoolean(val, defaultVal, varName) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return defaultVal;
  }
  if (typeof val === 'boolean') return val;
  const normalized = String(val).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`${varName} must be a boolean ('true' or 'false')`);
}

/**
 * Parse timeout in milliseconds (supports duration string like "3s", "10s" or integer ms).
 */
function parseTimeoutMs(val, defaultMs, varName) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return defaultMs;
  }
  const ms = parseDuration(val, { allowZero: false, varName });
  if (!Number.isInteger(ms) || ms <= 0 || !Number.isSafeInteger(ms)) {
    throw new Error(`${varName} must be a positive safe integer`);
  }
  return ms;
}

/**
 * Parse PostgreSQL SSL configuration.
 * Supports: false/0 (disabled), true/1/require (verify CA), no-verify (TLS without CA check).
 */
export function parseDatabaseSsl(val) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return false;
  }
  const normalized = String(val).trim().toLowerCase();
  if (normalized === 'false' || normalized === '0' || normalized === 'disable') {
    return false;
  }
  if (normalized === 'true' || normalized === '1' || normalized === 'require') {
    return { rejectUnauthorized: true };
  }
  if (normalized === 'no-verify' || normalized === 'allow-unauthorized') {
    return { rejectUnauthorized: false };
  }
  throw new Error(
    "DATABASE_SSL must be one of: 'true', 'false', 'require', 'disable', 'no-verify'"
  );
}

/**
 * Parse trust proxy configuration.
 *
 * SECURITY INVARIANT:
 * Default MUST remain false so HookForge never trusts arbitrary client-supplied
 * X-Forwarded-For headers. Setting trust proxy to true is safe ONLY when HookForge is
 * deployed directly behind a trusted reverse proxy (e.g. AWS ALB, Cloudflare, NGINX)
 * that is guaranteed to sanitize or overwrite inbound X-Forwarded-For headers.
 * When false, Express sets req.ip exclusively from the direct TCP socket remoteAddress.
 */
function parseTrustProxy(val) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return false;
  }
  const str = String(val).trim().toLowerCase();
  if (str === 'false') return false;
  if (str === 'true') return true;
  const num = Number(str);
  if (Number.isInteger(num) && num >= 0 && Number.isSafeInteger(num)) return num;
  return String(val).trim();
}

/**
 * Parse duration string (e.g. "5s", "1m", "1h", "500ms", "0.5s") to milliseconds.
 */
export function parseDuration(str, { allowZero = false, varName = 'duration' } = {}) {
  if (typeof str === 'number') {
    if (!Number.isFinite(str) || str < 0 || (!allowZero && str === 0)) {
      throw new Error(`Invalid duration for ${varName}: ${str}`);
    }
    return str;
  }
  if (str === undefined || str === null || String(str).trim() === '') {
    if (allowZero) return 0;
    throw new Error(`Invalid duration format for ${varName}: ${str}`);
  }

  const trimmed = String(str).trim();
  const match = trimmed.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i);
  if (!match) {
    throw new Error(`Invalid duration format for ${varName}: ${str}`);
  }

  const value = parseFloat(match[1]);
  const unit = (match[2] || 'ms').toLowerCase();

  let ms;
  switch (unit) {
    case 'ms':
      ms = value;
      break;
    case 's':
      ms = value * 1000;
      break;
    case 'm':
      ms = value * 60 * 1000;
      break;
    case 'h':
      ms = value * 60 * 60 * 1000;
      break;
    default:
      throw new Error(`Unknown duration unit: ${unit}`);
  }

  if (!Number.isFinite(ms) || ms < 0 || (!allowZero && ms <= 0)) {
    throw new Error(`${varName} must be a positive duration`);
  }
  return ms;
}

/**
 * Parse allowed origins for CORS.
 * In production, unrestricted '*' is strictly disallowed.
 */
export function parseAllowedOrigins(originsStr, nodeEnv) {
  if (originsStr) {
    const list = originsStr
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (nodeEnv === 'production') {
      return list.filter((origin) => origin !== '*');
    }
    return list;
  }
  if (nodeEnv === 'production') {
    return [];
  }
  return [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:8080',
    'http://127.0.0.1:8080',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ];
}

function resolveDuration(rawVal, defaultStr, { allowZero = false, varName }) {
  const effective =
    rawVal === undefined || rawVal === null || String(rawVal).trim() === ''
      ? defaultStr
      : rawVal;
  return parseDuration(effective, { allowZero, varName });
}

function buildDatabaseUrl({ user, password, host, port, database }) {
  const encodedUser = encodeURIComponent(user);
  const encodedPass = encodeURIComponent(password);
  const encodedDb = encodeURIComponent(database);
  return `postgresql://${encodedUser}:${encodedPass}@${host}:${port}/${encodedDb}`;
}

function validateEncryptionKey(rawKey, nodeEnv) {
  const hasKey = rawKey !== undefined && rawKey !== null && String(rawKey).trim() !== '';

  if (nodeEnv === 'production') {
    if (!hasKey) {
      throw new Error(
        'WEBHOOK_SECRET_ENCRYPTION_KEY is required in production and must not be empty'
      );
    }
    if (DISALLOWED_PRODUCTION_ENCRYPTION_KEYS.has(String(rawKey).trim())) {
      throw new Error(
        'WEBHOOK_SECRET_ENCRYPTION_KEY must not use a placeholder or committed test key in production'
      );
    }
    const keyBuf = parseAndValidateKey(rawKey);
    if (new Set(keyBuf).size <= 1) {
      throw new Error(
        'WEBHOOK_SECRET_ENCRYPTION_KEY has insufficient entropy for production use'
      );
    }
    return;
  }

  // Outside production, allow unset (e.g. schema migration runs before key provisioning),
  // but fail fast if a malformed or placeholder value was explicitly provided.
  if (hasKey) {
    parseAndValidateKey(rawKey);
  }
}

function validateDatabaseConfig(dbCfg, env, nodeEnv) {
  if (nodeEnv !== 'production') {
    return;
  }

  if (env.DATABASE_URL && String(env.DATABASE_URL).trim() !== '') {
    let parsed;
    try {
      parsed = new URL(String(env.DATABASE_URL).trim());
    } catch {
      throw new Error('DATABASE_URL must be a valid PostgreSQL connection URL in production');
    }
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
      throw new Error('DATABASE_URL must use postgres:// or postgresql:// protocol');
    }
    if (!parsed.username || !parsed.password) {
      throw new Error('DATABASE_URL must include username and password in production');
    }
    const decodedPass = decodeURIComponent(parsed.password);
    if (WEAK_PASSWORDS.has(decodedPass.toLowerCase())) {
      throw new Error(
        'DATABASE_URL password must not use a weak or default value in production'
      );
    }
    return;
  }

  const requiredVars = [
    ['DATABASE_HOST', env.DATABASE_HOST],
    ['DATABASE_USER', env.DATABASE_USER],
    ['DATABASE_PASSWORD', env.DATABASE_PASSWORD],
    ['DATABASE_NAME', env.DATABASE_NAME],
  ];
  for (const [name, value] of requiredVars) {
    if (!value || String(value).trim() === '') {
      throw new Error(`${name} (or DATABASE_URL) is required in production`);
    }
  }
  if (WEAK_PASSWORDS.has(String(env.DATABASE_PASSWORD).trim().toLowerCase())) {
    throw new Error(
      'DATABASE_PASSWORD must not use a weak or default value in production'
    );
  }
}

function validateRedisConfig(redisCfg, env, nodeEnv) {
  if (nodeEnv !== 'production' || !redisCfg.enabled) {
    return;
  }

  let effectivePassword = redisCfg.password;
  if (!effectivePassword && redisCfg.url) {
    try {
      const parsed = new URL(redisCfg.url);
      effectivePassword = parsed.password ? decodeURIComponent(parsed.password) : null;
    } catch {
      throw new Error('REDIS_URL must be a valid Redis connection URL in production');
    }
  }

  if (!effectivePassword || String(effectivePassword).trim() === '') {
    throw new Error(
      'REDIS_PASSWORD (or password in REDIS_URL) is required in production when Redis is enabled'
    );
  }
  if (WEAK_PASSWORDS.has(String(effectivePassword).trim().toLowerCase())) {
    throw new Error('REDIS_PASSWORD must not use a weak or default value in production');
  }
}

/**
 * Validate a loaded configuration object against invariants and environment policy.
 */
export function validateConfig(cfg, env = process.env) {
  if (cfg.retry.maxAttempts < 1) {
    throw new Error('RETRY_MAX_ATTEMPTS must be at least 1');
  }
  if (cfg.retry.maxDelayMs < cfg.retry.baseDelayMs) {
    throw new Error('RETRY_MAX_DELAY must be greater than or equal to RETRY_BASE_DELAY');
  }
  if (cfg.dispatcher.batchSize < 1) {
    throw new Error('DISPATCHER_BATCH_SIZE must be at least 1');
  }
  if (cfg.dispatcher.workerConcurrency < 1) {
    throw new Error('DISPATCHER_WORKER_CONCURRENCY must be at least 1');
  }
  if (cfg.circuit.failureThreshold < 1) {
    throw new Error('CIRCUIT_FAILURE_THRESHOLD must be at least 1');
  }
  if (
    !Number.isInteger(cfg.ingest.maxPayloadBytes) ||
    cfg.ingest.maxPayloadBytes <= 0 ||
    !Number.isSafeInteger(cfg.ingest.maxPayloadBytes)
  ) {
    throw new Error('INGEST_MAX_PAYLOAD_BYTES must be a positive safe integer');
  }
  for (const [name, rlCfg] of Object.entries(cfg.rateLimit)) {
    if (!Number.isInteger(rlCfg.limit) || rlCfg.limit <= 0 || !Number.isSafeInteger(rlCfg.limit)) {
      throw new Error(`RATE_LIMIT_${name.toUpperCase()}_LIMIT must be a positive safe integer`);
    }
    if (
      !Number.isInteger(rlCfg.windowMs) ||
      rlCfg.windowMs <= 0 ||
      !Number.isSafeInteger(rlCfg.windowMs)
    ) {
      throw new Error(
        `RATE_LIMIT_${name.toUpperCase()}_WINDOW_MS must be a positive safe integer`
      );
    }
  }
  if (
    !Number.isInteger(cfg.http.connectTimeoutMs) ||
    cfg.http.connectTimeoutMs <= 0 ||
    !Number.isSafeInteger(cfg.http.connectTimeoutMs)
  ) {
    throw new Error('HTTP_CONNECT_TIMEOUT must be a positive safe integer');
  }
  if (
    !Number.isInteger(cfg.http.readTimeoutMs) ||
    cfg.http.readTimeoutMs <= 0 ||
    !Number.isSafeInteger(cfg.http.readTimeoutMs)
  ) {
    throw new Error('HTTP_READ_TIMEOUT must be a positive safe integer');
  }
  if (
    !Number.isInteger(cfg.http.maxResponseBytes) ||
    cfg.http.maxResponseBytes <= 0 ||
    !Number.isSafeInteger(cfg.http.maxResponseBytes)
  ) {
    throw new Error('HTTP_RESPONSE_MAX_BYTES must be a positive safe integer');
  }
  if (
    !Number.isInteger(cfg.authCache.ttlMs) ||
    cfg.authCache.ttlMs <= 0 ||
    !Number.isSafeInteger(cfg.authCache.ttlMs)
  ) {
    throw new Error('AUTH_CACHE_TTL_MS must be a positive safe integer');
  }
  if (
    !Number.isInteger(cfg.authCache.maxEntries) ||
    cfg.authCache.maxEntries <= 0 ||
    !Number.isSafeInteger(cfg.authCache.maxEntries)
  ) {
    throw new Error('AUTH_CACHE_MAX_ENTRIES must be a positive safe integer');
  }

  if (cfg.nodeEnv === 'production') {
    const rawOrigins = env.ALLOWED_ORIGINS || env.CORS_ALLOWED_ORIGINS || '';
    if (
      rawOrigins
        .split(',')
        .map((s) => s.trim())
        .includes('*')
    ) {
      throw new Error('ALLOWED_ORIGINS must not contain wildcard "*" in production');
    }
    if (
      parseBoolean(env.SSRF_ALLOW_LOCAL, false, 'SSRF_ALLOW_LOCAL') ||
      parseBoolean(env.ALLOW_LOCAL_WEBHOOKS, false, 'ALLOW_LOCAL_WEBHOOKS')
    ) {
      throw new Error('SSRF_ALLOW_LOCAL must not be enabled in production');
    }
  }

  validateEncryptionKey(cfg.security.webhookSecretEncryptionKey, cfg.nodeEnv);
  validateDatabaseConfig(cfg.database, env, cfg.nodeEnv);
  validateRedisConfig(cfg.redis, env, cfg.nodeEnv);

  return cfg;
}

/**
 * Load and validate configuration from an environment object.
 */
export function loadConfig(env = process.env) {
  const nodeEnv = parseNodeEnv(env.NODE_ENV || env.APP_ENV);
  const isProduction = nodeEnv === 'production';

  const dbUser = isProduction ? env.DATABASE_USER || '' : env.DATABASE_USER || 'webhooks';
  const dbPassword = isProduction
    ? env.DATABASE_PASSWORD || ''
    : env.DATABASE_PASSWORD || env.POSTGRES_PASSWORD || 'webhooks';
  const dbHost = isProduction ? env.DATABASE_HOST || '' : env.DATABASE_HOST || 'localhost';
  const dbPort = parsePort(env.DATABASE_PORT, 5434, 'DATABASE_PORT');
  const dbName = isProduction ? env.DATABASE_NAME || '' : env.DATABASE_NAME || 'webhooks';
  const dbUrl =
    env.DATABASE_URL && String(env.DATABASE_URL).trim() !== ''
      ? String(env.DATABASE_URL).trim()
      : dbUser && dbHost && dbName
        ? buildDatabaseUrl({
            user: dbUser,
            password: dbPassword,
            host: dbHost,
            port: dbPort,
            database: dbName,
          })
        : '';

  const explicitRedisEnabled = parseBoolean(env.REDIS_ENABLED, null, 'REDIS_ENABLED');
  const redisEnabled =
    explicitRedisEnabled !== null
      ? explicitRedisEnabled
      : Boolean(env.REDIS_URL || env.REDIS_HOST);

  const cfg = {
    // Server
    port: parsePort(env.PORT, 8080, 'PORT'),
    host: env.HOST || '0.0.0.0',
    nodeEnv,

    // Database
    database: {
      url: dbUrl,
      user: dbUser,
      password: dbPassword,
      host: dbHost,
      port: dbPort,
      database: dbName,
      poolMax: parsePositiveSafeInt(env.DATABASE_POOL_MAX, 20, 'DATABASE_POOL_MAX'),
      ssl: parseDatabaseSsl(env.DATABASE_SSL),
    },

    // Retry policy (from reference: maxAttempts=8, baseDelay=5s, maxDelay=1h)
    retry: {
      maxAttempts: parsePositiveSafeInt(env.RETRY_MAX_ATTEMPTS, 8, 'RETRY_MAX_ATTEMPTS'),
      baseDelayMs: resolveDuration(env.RETRY_BASE_DELAY, '5s', {
        allowZero: true,
        varName: 'RETRY_BASE_DELAY',
      }),
      maxDelayMs: resolveDuration(env.RETRY_MAX_DELAY, '1h', {
        allowZero: true,
        varName: 'RETRY_MAX_DELAY',
      }),
    },

    // Dispatcher (from reference: pollInterval=1s, batchSize=50, workerConcurrency=50, leaseMargin=30s, reaperInterval=60s)
    dispatcher: {
      pollIntervalMs: resolveDuration(env.DISPATCHER_POLL_INTERVAL, '1s', {
        varName: 'DISPATCHER_POLL_INTERVAL',
      }),
      batchSize: parsePositiveSafeInt(env.DISPATCHER_BATCH_SIZE, 50, 'DISPATCHER_BATCH_SIZE'),
      workerConcurrency: parsePositiveSafeInt(
        env.DISPATCHER_WORKER_CONCURRENCY,
        50,
        'DISPATCHER_WORKER_CONCURRENCY'
      ),
      leaseMarginMs: resolveDuration(env.DISPATCHER_LEASE_MARGIN, '30s', {
        varName: 'DISPATCHER_LEASE_MARGIN',
      }),
      reaperIntervalMs: resolveDuration(env.DISPATCHER_REAPER_INTERVAL, '60s', {
        varName: 'DISPATCHER_REAPER_INTERVAL',
      }),
    },

    // Circuit breaker (from reference: failureThreshold=5, openDuration=1m)
    circuit: {
      failureThreshold: parsePositiveSafeInt(
        env.CIRCUIT_FAILURE_THRESHOLD,
        5,
        'CIRCUIT_FAILURE_THRESHOLD'
      ),
      openDurationMs: resolveDuration(env.CIRCUIT_OPEN_DURATION, '1m', {
        varName: 'CIRCUIT_OPEN_DURATION',
      }),
    },

    // HTTP (timeouts and response limits)
    http: {
      connectTimeoutMs: parseTimeoutMs(
        env.HTTP_CONNECT_TIMEOUT,
        3000,
        'HTTP_CONNECT_TIMEOUT'
      ),
      readTimeoutMs: parseTimeoutMs(env.HTTP_READ_TIMEOUT, 10000, 'HTTP_READ_TIMEOUT'),
      maxResponseBytes: parsePositiveSafeInt(
        env.HTTP_RESPONSE_MAX_BYTES,
        1048576, // 1MB default (1024 * 1024 bytes)
        'HTTP_RESPONSE_MAX_BYTES'
      ),
    },

    // Ingest
    ingest: {
      maxPayloadBytes: parsePositiveSafeInt(
        env.INGEST_MAX_PAYLOAD_BYTES,
        262144,
        'INGEST_MAX_PAYLOAD_BYTES'
      ), // default 256KB
    },

    // Ingestion Backpressure & Queue Depth Safeguards
    backpressure: {
      enabled: parseBoolean(env.BACKPRESSURE_ENABLED, true, 'BACKPRESSURE_ENABLED'),
      maxPendingSystem: parsePositiveSafeInt(
        env.BACKPRESSURE_MAX_PENDING_SYSTEM,
        50000,
        'BACKPRESSURE_MAX_PENDING_SYSTEM'
      ),
      maxPendingTenant: parsePositiveSafeInt(
        env.BACKPRESSURE_MAX_PENDING_TENANT,
        5000,
        'BACKPRESSURE_MAX_PENDING_TENANT'
      ),
      retryAfterSeconds: parsePositiveSafeInt(
        env.BACKPRESSURE_RETRY_AFTER_SECONDS,
        30,
        'BACKPRESSURE_RETRY_AFTER_SECONDS'
      ),
      cacheTtlMs: parsePositiveSafeInt(
        env.BACKPRESSURE_CACHE_TTL_MS,
        500,
        'BACKPRESSURE_CACHE_TTL_MS'
      ),
    },

    // SSRF protection configuration
    ssrf: {
      allowLocal:
        !isProduction &&
        (parseBoolean(env.SSRF_ALLOW_LOCAL, false, 'SSRF_ALLOW_LOCAL') ||
          parseBoolean(env.ALLOW_LOCAL_WEBHOOKS, false, 'ALLOW_LOCAL_WEBHOOKS')),
      enforceDns: parseBoolean(env.SSRF_ENFORCE_DNS, true, 'SSRF_ENFORCE_DNS'),
    },

    // CORS configuration
    cors: {
      allowedOrigins: parseAllowedOrigins(
        env.ALLOWED_ORIGINS || env.CORS_ALLOWED_ORIGINS,
        nodeEnv
      ),
    },

    // Security & Encryption configuration
    security: {
      webhookSecretEncryptionKey: env.WEBHOOK_SECRET_ENCRYPTION_KEY,
    },
    webhookSecretEncryptionKey: env.WEBHOOK_SECRET_ENCRYPTION_KEY,

    // Actuator / Prometheus scrape protection
    actuator: {
      token:
        (env.ACTUATOR_TOKEN && String(env.ACTUATOR_TOKEN).trim()) ||
        (env.PROMETHEUS_SCRAPE_TOKEN && String(env.PROMETHEUS_SCRAPE_TOKEN).trim()) ||
        null,
      allowPublic: parseBoolean(env.ACTUATOR_ALLOW_PUBLIC, false, 'ACTUATOR_ALLOW_PUBLIC'),
    },

    // Inbound API Rate Limiting configuration
    rateLimit: {
      authFail: {
        limit: parsePositiveSafeInt(
          env.RATE_LIMIT_AUTH_FAIL_LIMIT,
          10,
          'RATE_LIMIT_AUTH_FAIL_LIMIT'
        ),
        windowMs: parsePositiveSafeInt(
          env.RATE_LIMIT_AUTH_FAIL_WINDOW_MS,
          60000,
          'RATE_LIMIT_AUTH_FAIL_WINDOW_MS'
        ),
      },
      authEndpoint: {
        limit: parsePositiveSafeInt(
          env.RATE_LIMIT_AUTH_ENDPOINT_LIMIT,
          20,
          'RATE_LIMIT_AUTH_ENDPOINT_LIMIT'
        ),
        windowMs: parsePositiveSafeInt(
          env.RATE_LIMIT_AUTH_ENDPOINT_WINDOW_MS,
          60000,
          'RATE_LIMIT_AUTH_ENDPOINT_WINDOW_MS'
        ),
      },
      authAccountFail: {
        limit: parsePositiveSafeInt(
          env.RATE_LIMIT_AUTH_ACCOUNT_FAIL_LIMIT,
          10,
          'RATE_LIMIT_AUTH_ACCOUNT_FAIL_LIMIT'
        ),
        windowMs: parsePositiveSafeInt(
          env.RATE_LIMIT_AUTH_ACCOUNT_FAIL_WINDOW_MS,
          60000,
          'RATE_LIMIT_AUTH_ACCOUNT_FAIL_WINDOW_MS'
        ),
      },
      tenant: {
        limit: parsePositiveSafeInt(
          env.RATE_LIMIT_TENANT_LIMIT,
          100,
          'RATE_LIMIT_TENANT_LIMIT'
        ),
        windowMs: parsePositiveSafeInt(
          env.RATE_LIMIT_TENANT_WINDOW_MS,
          1000,
          'RATE_LIMIT_TENANT_WINDOW_MS'
        ),
      },
      health: {
        limit: parsePositiveSafeInt(
          env.RATE_LIMIT_HEALTH_LIMIT,
          30,
          'RATE_LIMIT_HEALTH_LIMIT'
        ),
        windowMs: parsePositiveSafeInt(
          env.RATE_LIMIT_HEALTH_WINDOW_MS,
          60000,
          'RATE_LIMIT_HEALTH_WINDOW_MS'
        ),
      },
    },

    // Tenant API-Key Authentication Cache
    authCache: {
      enabled: parseBoolean(env.AUTH_CACHE_ENABLED, true, 'AUTH_CACHE_ENABLED'),
      ttlMs: parsePositiveSafeInt(env.AUTH_CACHE_TTL_MS, 60000, 'AUTH_CACHE_TTL_MS'),
      maxEntries: parsePositiveSafeInt(
        env.AUTH_CACHE_MAX_ENTRIES,
        10000,
        'AUTH_CACHE_MAX_ENTRIES'
      ),
    },

    // Redis Caching and Distributed Rate Limiting configuration
    redis: {
      enabled: redisEnabled,
      url: env.REDIS_URL || null,
      host: env.REDIS_HOST || 'localhost',
      port: parsePort(env.REDIS_PORT, 6379, 'REDIS_PORT'),
      password: env.REDIS_PASSWORD || null,
      db: parseNonNegativeSafeInt(env.REDIS_DB, 0, 'REDIS_DB'),
      keyPrefix: env.REDIS_KEY_PREFIX || 'hookforge:',
      connectTimeoutMs: parsePositiveSafeInt(
        env.REDIS_CONNECT_TIMEOUT_MS,
        3000,
        'REDIS_CONNECT_TIMEOUT_MS'
      ),
      cacheTtlSeconds: {
        endpoint: parsePositiveSafeInt(
          env.CACHE_TTL_ENDPOINT,
          300,
          'CACHE_TTL_ENDPOINT'
        ),
        endpointsList: parsePositiveSafeInt(
          env.CACHE_TTL_ENDPOINTS_LIST,
          300,
          'CACHE_TTL_ENDPOINTS_LIST'
        ),
        analyticsOverview: parsePositiveSafeInt(
          env.CACHE_TTL_ANALYTICS,
          60,
          'CACHE_TTL_ANALYTICS'
        ),
      },
    },

    // Trust proxy configuration (defaults to false to prevent spoofed X-Forwarded-For headers)
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
  };

  return validateConfig(cfg, env);
}

const config = loadConfig(process.env);

export default config;
