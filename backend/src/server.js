/**
 * Server entry point.
 * Starts the Express server and handles graceful shutdown.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import app from './app.js';
import config from './config/index.js';
import logger from './utils/logger.js';
import { testConnection, closePool } from './config/database.js';
import { initRedis, closeRedis } from './config/redis.js';
import { start as startDispatcher, stop as stopDispatcher } from './services/delivery/dispatcher.js';
import { sanitizeErrorMessage } from './utils/redaction.js';

let server;
let handlersRegistered = false;

function registerProcessHandlers() {
  if (handlersRegistered) {
    return;
  }
  handlersRegistered = true;

  // Handle graceful shutdown
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  // Handle uncaught exceptions
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception', {
      error: sanitizeErrorMessage(err?.message) || 'Uncaught exception',
    });
    process.exit(1);
  });

  // Handle unhandled promise rejections
  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    logger.error('Unhandled rejection', {
      error: sanitizeErrorMessage(message) || 'Unhandled rejection',
    });
    process.exit(1);
  });
}

async function startServer() {
  try {
    // Test database connection with bounded startup retries
    logger.info('Testing database connection...');
    await testConnection({ maxAttempts: 5, retryDelayMs: 1500 });

    // Initialize Redis client before listening so first requests & dispatcher polls see Redis ready
    logger.info('Initializing Redis connection...');
    await initRedis();

    // Register lifecycle signal handlers before binding port or starting background workers
    registerProcessHandlers();

    // Start HTTP server and wait until port is listening
    await new Promise((resolve, reject) => {
      server = app.listen(config.port, config.host || '0.0.0.0', () => {
        const addr = server.address();
        logger.info('HookForge server started', {
          port: typeof addr === 'object' && addr ? addr.port : config.port,
          host: typeof addr === 'object' && addr ? addr.address : (config.host || '0.0.0.0'),
          env: config.nodeEnv,
          serviceRole: config.serviceRole || 'all',
        });
        resolve(server);
      });

      server.on('error', (err) => {
        reject(err);
      });
    });

    // Start delivery dispatcher unless running in API-only role
    if (config.serviceRole !== 'api') {
      logger.info('Starting delivery dispatcher...');
      startDispatcher();
    } else {
      logger.info('Skipping dispatcher startup because SERVICE_ROLE=api');
    }
  } catch (error) {
    logger.error('Failed to start server', {
      error: sanitizeErrorMessage(error?.message) || 'Server startup failed',
    });
    process.exit(1);
  }
}

const DEFAULT_DISPATCHER_SHUTDOWN_TIMEOUT_MS =
  (config?.http?.connectTimeoutMs ?? 3000) + (config?.http?.readTimeoutMs ?? 10000) + 2000;
const DEFAULT_FORCE_SHUTDOWN_TIMEOUT_MS = DEFAULT_DISPATCHER_SHUTDOWN_TIMEOUT_MS + 5000;

/**
 * Create an idempotent graceful shutdown handler.
 * Stops accepting HTTP requests, awaits dispatcher shutdown/timeout handling completely,
 * and only then closes PostgreSQL and Redis connections.
 */
export function createGracefulShutdown({
  getServer = () => server,
  stopDispatcherFn = stopDispatcher,
  closePoolFn = closePool,
  closeRedisFn = closeRedis,
  exitFn = process.exit,
  dispatcherTimeoutMs = DEFAULT_DISPATCHER_SHUTDOWN_TIMEOUT_MS,
  forceTimeoutMs = DEFAULT_FORCE_SHUTDOWN_TIMEOUT_MS,
} = {}) {
  let shutdownPromise = null;

  return function handleGracefulShutdown(signal) {
    if (shutdownPromise) {
      logger.info('Graceful shutdown already in progress, ignoring duplicate signal', { signal });
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      logger.info(`Received ${signal}, shutting down gracefully...`);

      // Force shutdown after timeout if graceful close hangs
      const forceTimer = setTimeout(() => {
        logger.error('Forced shutdown after timeout');
        exitFn(1);
      }, forceTimeoutMs);
      if (forceTimer?.unref) {
        forceTimer.unref();
      }

      let serverCloseError = null;
      let httpClosed = false;
      const httpServer = getServer();

      // Stop accepting new HTTP requests immediately while draining in-flight HTTP work & dispatcher
      const closeServerPromise = httpServer
        ? new Promise((resolve) => {
            let forceHttpTimer = null;
            httpServer.close((err) => {
              httpClosed = true;
              if (forceHttpTimer) {
                clearTimeout(forceHttpTimer);
                forceHttpTimer = null;
              }
              if (err) {
                serverCloseError = err;
                logger.error('Error closing HTTP server', { error: err.message });
              } else {
                logger.info('HTTP server closed');
              }
              resolve();
            });
            if (typeof httpServer.closeIdleConnections === 'function') {
              httpServer.closeIdleConnections();
            }
            if (typeof httpServer.closeAllConnections === 'function') {
              const httpDrainCapMs = Math.min(dispatcherTimeoutMs, 5000);
              forceHttpTimer = setTimeout(() => {
                if (!httpClosed) {
                  logger.warn('Forcing remaining open HTTP connections closed during shutdown', {
                    httpDrainCapMs,
                  });
                  httpServer.closeAllConnections();
                }
              }, httpDrainCapMs);
              if (forceHttpTimer?.unref) {
                forceHttpTimer.unref();
              }
            }
          })
        : Promise.resolve();

      const stopDispatcherPromise = (async () => {
        logger.info('Stopping delivery dispatcher...');
        try {
          const result = await stopDispatcherFn({ timeoutMs: dispatcherTimeoutMs });
          if (result?.remainingWorkers > 0) {
            logger.warn('Dispatcher stopped with active workers still in flight; leases will recover via LeaseReaper', {
              remainingWorkers: result.remainingWorkers,
              timedOut: Boolean(result.timedOut),
            });
          } else {
            logger.info('Delivery dispatcher stopped cleanly');
          }
        } catch (error) {
          logger.error('Error stopping delivery dispatcher', { error: error.message });
        }
      })();

      // Never close PostgreSQL or Redis until HTTP drain & dispatcher shutdown/timeout have finished
      await Promise.all([closeServerPromise, stopDispatcherPromise]);

      try {
        await closePoolFn();
        logger.info('Database pool closed');
      } catch (error) {
        logger.error('Error closing database pool', { error: error.message });
      }

      try {
        await closeRedisFn();
        logger.info('Redis connection closed');
      } catch (error) {
        logger.error('Error closing Redis connection', { error: error.message });
      }

      clearTimeout(forceTimer);
      exitFn(serverCloseError ? 1 : 0);
    })();

    return shutdownPromise;
  };
}

export const gracefulShutdown = createGracefulShutdown();
export { startServer };

function isDirectExecution() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    const modulePath = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? entryPath.toLowerCase() === modulePath.toLowerCase()
      : entryPath === modulePath;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  startServer();
}
