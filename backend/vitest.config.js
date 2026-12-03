import { defineConfig } from 'vitest/config';
import { resolveTestDbEnv } from './test/setup/testDbEnv.js';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    testTimeout: 15000,
    hookTimeout: 15000,
    globalSetup: ['./test/setup/ensureTestDatabase.js'],
    env: {
      WEBHOOK_SECRET_ENCRYPTION_KEY: 'xtjJgOfow8xiWAGfiGe6t0aS9tD2ml8WQyA+524ki7A=',
      REDIS_DB: '1',
      REDIS_KEY_PREFIX: 'hookforge_test:',
      ...resolveTestDbEnv(process.env, { readDotenv: true }),
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
});
