/**
 * Configuration validation script.
 * Loads and validates HookForge environment configuration without printing secrets.
 */

import config from '../src/config/index.js';

console.log('HookForge configuration validated successfully:', {
  nodeEnv: config.nodeEnv,
  host: config.host,
  port: config.port,
  databaseHost: config.database.host || '(from DATABASE_URL)',
  databaseSsl: Boolean(config.database.ssl),
  redisEnabled: config.redis.enabled,
  redisAllowUnauthenticated: config.redis.allowUnauthenticated,
  cookieSameSite: config.cookie.sameSite,
  trustProxy: Boolean(config.trustProxy),
  encryptionKeyConfigured: Boolean(config.security.webhookSecretEncryptionKey),
  actuatorTokenConfigured: Boolean(config.actuator.token),
});
