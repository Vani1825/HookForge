/**
 * Redis client connection and lifecycle management.
 * Provides resilient connection handling, exponential backoff with jitter,
 * connection circuit breaker recovery, safe error logging (credentials never leaked),
 * and race-free graceful shutdown.
 */

import Redis from 'ioredis';
import config from './index.js';
import logger from '../utils/logger.js';
import { recordRedisReconnection } from '../metrics/deliveryMetrics.js';

let redisClient = null;
let isExplicitlyClosed = false;
let activeClosePromise = null;
let lastRecreateAt = 0;

const RECREATE_COOLDOWN_MS = 1000;

// Connection circuit breaker state tracking Redis outages across reconnect cycles
const circuitState = {
  state: 'CLOSED', // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
  consecutiveFailures: 0,
  openedAt: null,
  lastFailureAt: null,
  lastError: null,
};

function getCircuitSettings() {
  const redisCfg = config.redis || {};
  return {
    failureThreshold: redisCfg.circuitFailureThreshold ?? 5,
    cooldownMs: redisCfg.circuitCooldownMs ?? 10000,
  };
}

/**
 * Redact Redis credentials from error strings or connection URLs.
 */
export function sanitizeRedisErrorMessage(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'string') {
    return 'Unknown Redis error';
  }
  return rawMessage
    .replace(/password=[^\s]+/gi, 'password=[REDACTED]')
    .replace(/rediss?:\/\/[^@]*@/gi, (match) => {
      const scheme = match.toLowerCase().startsWith('rediss://') ? 'rediss://' : 'redis://';
      return `${scheme}[REDACTED]@`;
    });
}

/**
 * Build sanitized Redis options without credentials for safe logging.
 *
 * @param {Object} opts
 * @returns {Object}
 */
export function sanitizeRedisOptions(opts = {}) {
  const sanitized = { ...opts };
  if (sanitized.password) {
    sanitized.password = '[REDACTED]';
  }
  if (sanitized.url) {
    sanitized.url = sanitized.url.replace(/:\/\/[^@]*@/, '://[REDACTED]@[REDACTED]');
  }
  return sanitized;
}

/**
 * Record a Redis connectivity or command-level transport failure.
 */
export function recordRedisFailure(err = null) {
  const { failureThreshold } = getCircuitSettings();
  const now = Date.now();
  circuitState.consecutiveFailures += 1;
  circuitState.lastFailureAt = now;
  circuitState.lastError = err ? sanitizeRedisErrorMessage(err?.message) : circuitState.lastError;

  if (circuitState.consecutiveFailures >= failureThreshold && circuitState.state !== 'OPEN') {
    circuitState.state = 'OPEN';
    circuitState.openedAt = now;
    logger.warn('Redis circuit breaker transitioned to OPEN', {
      consecutiveFailures: circuitState.consecutiveFailures,
      error: circuitState.lastError,
    });
  }
}

/**
 * Record a successful Redis connection/command, closing any open circuit.
 */
export function recordRedisSuccess() {
  if (circuitState.state !== 'CLOSED' || circuitState.consecutiveFailures > 0) {
    if (circuitState.state !== 'CLOSED') {
      logger.info('Redis circuit breaker recovered to CLOSED', {
        previousFailures: circuitState.consecutiveFailures,
      });
    }
    circuitState.state = 'CLOSED';
    circuitState.consecutiveFailures = 0;
    circuitState.openedAt = null;
    circuitState.lastError = null;
  }
}

/**
 * Inspect the current Redis connection circuit breaker snapshot.
 */
export function getRedisCircuitState(now = Date.now()) {
  const { cooldownMs } = getCircuitSettings();
  if (
    circuitState.state === 'OPEN' &&
    circuitState.openedAt !== null &&
    now - circuitState.openedAt >= cooldownMs
  ) {
    return {
      state: 'HALF_OPEN',
      consecutiveFailures: circuitState.consecutiveFailures,
      openedAt: circuitState.openedAt,
      lastFailureAt: circuitState.lastFailureAt,
      lastError: circuitState.lastError,
    };
  }
  return { ...circuitState };
}

/**
 * Resilient retry strategy for Redis connection failures.
 * Implements capped exponential backoff with equal jitter so extended outages
 * recover automatically without permanent termination or synchronized reconnect storms.
 * Only terminates retries when the client is explicitly shutting down.
 *
 * @param {number} times - Number of reconnect attempts so far (1-based)
 * @param {Object} [options] - Optional overrides for deterministic testing
 * @returns {number|null} Reconnect delay in ms or null when explicitly closed
 */
export function calculateRetryDelay(times, options = {}) {
  if (isExplicitlyClosed || options.closed === true) {
    return null;
  }

  const redisCfg = config.redis || {};
  const attempt = Math.max(1, Number(times) || 1);
  const baseDelayMs = Math.max(50, Number(options.baseDelayMs ?? redisCfg.reconnectBaseDelayMs ?? 150));
  const maxDelayMs = Math.max(baseDelayMs, Number(options.maxDelayMs ?? redisCfg.reconnectMaxDelayMs ?? 30000));
  const randomFn = typeof options.randomFn === 'function' ? options.randomFn : Math.random;

  // Cap exponent to avoid floating-point overflow during hours-long outages
  const exponent = Math.min(attempt - 1, 16);
  const exponential = Math.min(baseDelayMs * Math.pow(2, exponent), maxDelayMs);

  // Equal jitter in [0.5 * exponential, 1.0 * exponential] prevents thundering-herd storms
  const jitterFactor = options.jitter === false ? 1 : 0.5 + 0.5 * Math.min(1, Math.max(0, randomFn()));
  const delay = Math.max(50, Math.min(maxDelayMs, Math.round(exponential * jitterFactor)));

  if (attempt === 1 || attempt === 5 || attempt % 10 === 0) {
    logger.warn('Redis reconnecting with exponential backoff', {
      attempt,
      delayMs: delay,
      maxDelayMs,
    });
  }

  return delay;
}

function attachClientListeners(client) {
  client.on('connect', () => {
    logger.info('Redis connection established');
  });

  client.on('ready', () => {
    recordRedisSuccess();
    logger.info('Redis client ready to receive commands');
  });

  client.on('error', (err) => {
    recordRedisFailure(err);
    // Avoid crashing the application; log warning with sanitized error
    logger.warn('Redis connection error', { error: sanitizeRedisErrorMessage(err?.message) });
  });

  client.on('close', () => {
    if (!isExplicitlyClosed) {
      logger.debug('Redis connection closed');
    }
  });

  client.on('end', () => {
    if (!isExplicitlyClosed) {
      logger.warn('Redis client entered end state unexpectedly; eligible for recreation');
    }
  });

  client.on('reconnecting', (delay) => {
    recordRedisReconnection();
    logger.debug('Redis reconnecting', { delayMs: delay });
  });
}

/**
 * Strip empty URL credentials (for example `redis://default:@host:6379`) when no
 * password is supplied so ioredis connects without issuing an `AUTH` command.
 *
 * @param {string} rawUrl
 * @param {boolean} hasExplicitPassword
 * @returns {string}
 */
function normalizeRedisUrlCredentials(rawUrl, hasExplicitPassword) {
  if (!rawUrl || hasExplicitPassword) {
    return rawUrl;
  }
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * Create a new configured ioredis client.
 *
 * @param {Object} [overrides] - Custom options or mock overrides
 * @returns {Redis}
 */
export function createRedisClient(overrides = {}) {
  const redisConfig = config.redis || {};

  const baseOptions = {
    lazyConnect: true,
    enableOfflineQueue: false, // Fail fast rather than queuing unbounded commands when offline
    connectTimeout: redisConfig.connectTimeoutMs || 3000,
    commandTimeout: redisConfig.commandTimeoutMs || 3000,
    maxRetriesPerRequest: 1, // Don't hang indefinitely on disconnected requests
    retryStrategy: (times) => calculateRetryDelay(times),
    reconnectOnError: (err) => {
      const targetErrors = ['READONLY', 'ETIMEDOUT', 'ECONNRESET'];
      const msg = String(err?.message || '');
      return targetErrors.some((code) => msg.includes(code));
    },
    keyPrefix: redisConfig.keyPrefix || 'hookforge:',
    ...overrides,
  };

  if (
    baseOptions.password === null ||
    baseOptions.password === undefined ||
    (typeof baseOptions.password === 'string' && baseOptions.password.trim() === '')
  ) {
    delete baseOptions.password;
  }

  const configuredPassword =
    typeof redisConfig.password === 'string' && redisConfig.password.trim() !== ''
      ? redisConfig.password
      : null;

  if (configuredPassword && overrides.password === undefined) {
    baseOptions.password = configuredPassword;
  }
  if (redisConfig.db !== undefined && overrides.db === undefined) {
    baseOptions.db = redisConfig.db;
  }

  const hasExplicitPassword = Boolean(baseOptions.password);

  let client;
  if (redisConfig.url && !overrides.host) {
    const connectionUrl = normalizeRedisUrlCredentials(redisConfig.url, hasExplicitPassword);
    client = new Redis(connectionUrl, baseOptions);
  } else {
    client = new Redis({
      host: overrides.host || redisConfig.host || 'localhost',
      port: overrides.port || redisConfig.port || 6379,
      ...baseOptions,
    });
  }

  attachClientListeners(client);
  return client;
}

function disposeDeadClient(client) {
  if (!client) return;
  try {
    if (typeof client.removeAllListeners === 'function') {
      client.removeAllListeners();
    }
    if (typeof client.disconnect === 'function') {
      client.disconnect(false);
    }
  } catch {
    // Ignore cleanup errors on already-ended client
  }
}

/**
 * Determine whether a Redis client (real ioredis or unit test mock) is ready to
 * accept commands immediately without failing on an uninitialized/offline stream.
 *
 * @param {Object|null} client
 * @returns {boolean}
 */
export function isRedisCommandReady(client = getRedisClient()) {
  if (!client || isExplicitlyClosed) {
    return false;
  }
  if (!('status' in client) || client.status === undefined) {
    // Lightweight mock client without .status
    return true;
  }
  if (client.status === 'ready' || client.status === 'connect') {
    const cb = getRedisCircuitState();
    return cb.state !== 'OPEN';
  }
  return false;
}

/**
 * Get or create the singleton Redis client instance.
 * Automatically replaces clients that unexpectedly entered the 'end' state.
 *
 * @returns {Redis|null}
 */
export function getRedisClient() {
  const redisConfig = config.redis || {};
  if (!redisConfig.enabled || isExplicitlyClosed) {
    return null;
  }

  if (redisClient && redisClient.status === 'end') {
    const now = Date.now();
    if (now - lastRecreateAt >= RECREATE_COOLDOWN_MS) {
      lastRecreateAt = now;
      disposeDeadClient(redisClient);
      redisClient = createRedisClient();
      logger.info('Recreated Redis client after unexpected end state');
    } else {
      return null;
    }
  }

  if (!redisClient && !isExplicitlyClosed) {
    redisClient = createRedisClient();
  }
  return redisClient;
}

/**
 * Initialize and verify Redis connection safely.
 * Non-blocking outside production: catches failures and preserves reconnect lifecycle.
 *
 * @returns {Promise<boolean>} True if connected, false otherwise
 */
export async function initRedis() {
  const redisConfig = config.redis || {};
  isExplicitlyClosed = false;

  if (!redisConfig.enabled) {
    logger.info('Redis is disabled by configuration');
    return false;
  }

  try {
    const client = getRedisClient();
    if (!client) return false;

    if (client.status === 'wait' || client.status === 'end') {
      await client.connect();
    }
    const pong = await client.ping();
    recordRedisSuccess();
    logger.info('Redis initialization verified', { ping: pong });
    return true;
  } catch (error) {
    recordRedisFailure(error);
    logger.warn('Redis initialization failed', {
      error: sanitizeRedisErrorMessage(error?.message),
    });
    if (config.nodeEnv === 'production') {
      throw new Error('Redis is required but unavailable in production');
    }
    logger.warn('Continuing without Redis in non-production mode');
    return false;
  }
}

/**
 * Probe Redis connection health and latency cleanly without leaking timers.
 *
 * @returns {Promise<{ status: 'up'|'down'|'disabled', latencyMs?: number, error?: string, circuitState?: string }>}
 */
export async function isRedisHealthy() {
  const redisConfig = config.redis || {};
  if (!redisConfig.enabled) {
    return { status: 'disabled' };
  }

  const client = getRedisClient();
  if (!client) {
    return {
      status: 'down',
      error: 'Redis client not initialized',
      circuitState: getRedisCircuitState().state,
    };
  }

  const start = Date.now();
  let timeoutId = null;
  try {
    if (client.status === 'wait') {
      await client.connect();
    }
    const res = await Promise.race([
      client.ping(),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Redis ping timeout')), 1500);
        if (timeoutId?.unref) timeoutId.unref();
      }),
    ]);

    const latencyMs = Date.now() - start;
    if (res === 'PONG') {
      recordRedisSuccess();
      return { status: 'up', latencyMs, circuitState: getRedisCircuitState().state };
    }
    return {
      status: 'down',
      latencyMs,
      error: `Unexpected ping response: ${res}`,
      circuitState: getRedisCircuitState().state,
    };
  } catch (err) {
    recordRedisFailure(err);
    return {
      status: 'down',
      latencyMs: Date.now() - start,
      error: sanitizeRedisErrorMessage(err?.message || 'Redis health probe failed'),
      circuitState: getRedisCircuitState().state,
    };
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * Cleanly close the Redis connection on application shutdown without reconnect races.
 */
export async function closeRedis() {
  isExplicitlyClosed = true;
  if (activeClosePromise) {
    return activeClosePromise;
  }

  const clientToClose = redisClient;
  redisClient = null;

  if (!clientToClose) {
    return;
  }

  let closeTask = null;
  closeTask = (async () => {
    await Promise.resolve();
    let quitTimer = null;
    try {
      if (
        typeof clientToClose.quit === 'function' &&
        (clientToClose.status === 'ready' || clientToClose.status === 'connecting')
      ) {
        await Promise.race([
          clientToClose.quit(),
          new Promise((_, reject) => {
            quitTimer = setTimeout(() => reject(new Error('Redis quit timeout')), 1500);
            if (quitTimer?.unref) quitTimer.unref();
          }),
        ]);
      } else if (typeof clientToClose.disconnect === 'function') {
        clientToClose.disconnect();
      }
      logger.info('Redis connection closed cleanly');
    } catch (err) {
      logger.warn('Error during Redis client shutdown', {
        error: sanitizeRedisErrorMessage(err?.message),
      });
      if (typeof clientToClose.disconnect === 'function') {
        try {
          clientToClose.disconnect();
        } catch {
          // Ignore disconnect errors on shutdown
        }
      }
    } finally {
      if (quitTimer !== null) {
        clearTimeout(quitTimer);
      }
      if (typeof clientToClose.removeAllListeners === 'function') {
        clientToClose.removeAllListeners();
      }
      if (activeClosePromise === closeTask) {
        activeClosePromise = null;
      }
    }
  })();

  activeClosePromise = closeTask;
  return closeTask;
}

/**
 * Reset circuit state & custom client instance for tests.
 *
 * @param {Object|null} mockClient
 */
export function setRedisClientForTesting(mockClient) {
  redisClient = mockClient;
  isExplicitlyClosed = false;
  activeClosePromise = null;
  lastRecreateAt = 0;
  circuitState.state = 'CLOSED';
  circuitState.consecutiveFailures = 0;
  circuitState.openedAt = null;
  circuitState.lastFailureAt = null;
  circuitState.lastError = null;
}

export default {
  getRedisClient,
  initRedis,
  isRedisHealthy,
  isRedisCommandReady,
  closeRedis,
  createRedisClient,
  calculateRetryDelay,
  sanitizeRedisOptions,
  sanitizeRedisErrorMessage,
  recordRedisFailure,
  recordRedisSuccess,
  getRedisCircuitState,
  setRedisClientForTesting,
};
