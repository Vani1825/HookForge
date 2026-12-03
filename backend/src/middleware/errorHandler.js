/**
 * Global error handling middleware.
 * Mirrors the reference GlobalExceptionHandler.java.
 */

import logger from '../utils/logger.js';
import config from '../config/index.js';
import { sanitizeErrorMessage } from '../utils/redaction.js';

/**
 * Custom error classes
 */
export class ApiError extends Error {
  constructor(type, message, statusCode = 500) {
    super(message);
    this.name = 'ApiError';
    this.type = type;
    this.statusCode = statusCode;
  }
}

export class NotFoundError extends ApiError {
  constructor(message = 'Resource not found') {
    super('not_found', message, 404);
    this.name = 'NotFoundError';
  }
}

export class UnauthorizedError extends ApiError {
  constructor(message = 'Unauthorized') {
    super('unauthorized', message, 401);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends ApiError {
  constructor(message = 'Forbidden') {
    super('forbidden', message, 403);
    this.name = 'ForbiddenError';
  }
}

export class ConflictError extends ApiError {
  constructor(message = 'Resource conflict') {
    super('conflict', message, 409);
    this.name = 'ConflictError';
  }
}

export class ValidationError extends ApiError {
  constructor(message = 'Validation failed') {
    super('validation_error', message, 400);
    this.name = 'ValidationError';
  }
}

export class PayloadTooLargeError extends ApiError {
  constructor(message = 'Payload too large') {
    super('payload_too_large', message, 413);
    this.name = 'PayloadTooLargeError';
  }
}

export class RateLimitError extends ApiError {
  constructor(message = 'Too many requests', retryAfterSeconds = 1) {
    super('rate_limit_exceeded', message, 429);
    this.name = 'RateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class ServiceUnavailableError extends ApiError {
  constructor(message = 'Service temporarily unavailable') {
    super('service_unavailable', message, 503);
    this.name = 'ServiceUnavailableError';
  }
}

export class QueueCapacityExceededError extends ApiError {
  constructor(
    message = 'System is currently saturated with pending webhook deliveries; please retry later',
    retryAfterSeconds = 30,
    scope = 'system'
  ) {
    super('queue_capacity_exceeded', message, 429);
    this.name = 'QueueCapacityExceededError';
    this.retryAfterSeconds = retryAfterSeconds;
    this.scope = scope;
  }
}

/**
 * Error handler middleware
 */
export function errorHandler(err, req, res, next) {
  // Log the error
  logger.error('Request error', {
    error: sanitizeErrorMessage(err.message) || 'Request failed',
    path: req.path,
    method: req.method,
  });

  // Determine status code (support err.statusCode or err.status e.g. from body-parser)
  const statusCode = err.statusCode || err.status || 500;

  // Determine error type
  let type = err.type;
  if (statusCode === 413 || err.type === 'entity.too.large') {
    type = 'payload_too_large';
  } else if (statusCode === 429 || err.type === 'rate_limit_exceeded') {
    type = 'rate_limit_exceeded';
  } else if (!type) {
    type = statusCode === 500 ? 'internal_error' : 'error';
  }

  // Set Retry-After header for 429 if present
  if (statusCode === 429 && err.retryAfterSeconds && typeof res.setHeader === 'function') {
    res.setHeader('Retry-After', String(err.retryAfterSeconds));
  }

  // Determine message (don't expose internal errors in production)
  const isDevelopment = config.nodeEnv === 'development';
  const message = statusCode === 500 && !isDevelopment ? 'Internal server error' : err.message;

  // Send error response
  res.status(statusCode).json({
    error: {
      type,
      message,
    },
  });
}

/**
 * 404 handler
 */
export function notFoundHandler(req, res, next) {
  next(new NotFoundError(`Path ${req.path} not found`));
}

/**
 * Async handler wrapper to catch async errors
 */
export function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
