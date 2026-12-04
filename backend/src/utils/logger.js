/**
 * Logger configuration using Pino.
 * Provides structured logging with appropriate levels.
 */

import { createRequire } from 'module';
import pino from 'pino';
import config from '../config/index.js';
import { requestContext } from './requestContext.js';

const require = createRequire(import.meta.url);
const logLevel = config.nodeEnv === 'production' ? 'info' : 'debug';

function resolvePrettyTransport() {
  if (config.nodeEnv !== 'development') {
    return undefined;
  }
  try {
    require.resolve('pino-pretty');
    return {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'HH:MM:ss Z',
        ignore: 'pid,hostname',
      },
    };
  } catch {
    // Graceful fallback to structured JSON logging when pino-pretty (devDependency) is omitted
    return undefined;
  }
}

const logger = pino({
  mixin: () => requestContext.getStore() || {},
  level: logLevel,
  hooks: {
    logMethod(inputArgs, method) {
      if (
        typeof inputArgs[0] === 'string' &&
        typeof inputArgs[1] === 'object' &&
        inputArgs[1] !== null
      ) {
        const [msg, obj, ...rest] = inputArgs;
        return method.call(this, obj, msg, ...rest);
      }
      return method.apply(this, inputArgs);
    },
  },
  transport: resolvePrettyTransport(),
  serializers: {
    error: pino.stdSerializers.err,
  },
  base: {
    env: config.nodeEnv,
  },
});

export default logger;
