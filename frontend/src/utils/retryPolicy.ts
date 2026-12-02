import type { RetryPolicy, RetryStrategy } from '../types'

export interface RetryPolicyFormData {
  retryStrategy: 'EXPONENTIAL' | 'FIXED'
  retryMaxAttempts: string | number
  retryBaseDelayMs: string | number
  retryMaxDelayMs: string | number
  retryBackoffMultiplier: string | number
}

export interface RetryPolicyFormErrors {
  retryStrategy?: string
  retryMaxAttempts?: string
  retryBaseDelayMs?: string
  retryMaxDelayMs?: string
  retryBackoffMultiplier?: string
}

export const DEFAULT_RETRY_FORM_DATA: RetryPolicyFormData = {
  retryStrategy: 'EXPONENTIAL',
  retryMaxAttempts: '8',
  retryBaseDelayMs: '5000',
  retryMaxDelayMs: '3600000',
  retryBackoffMultiplier: '2.0',
}

export function validateRetryPolicyForm(values: RetryPolicyFormData): {
  isValid: boolean
  errors: RetryPolicyFormErrors
  cleanValues: {
    retryStrategy: 'EXPONENTIAL' | 'FIXED'
    retryMaxAttempts: number
    retryBaseDelayMs: number
    retryMaxDelayMs: number
    retryBackoffMultiplier: number
  }
} {
  const errors: RetryPolicyFormErrors = {}
  const strategy = values.retryStrategy || 'EXPONENTIAL'

  const maxAttempts =
    typeof values.retryMaxAttempts === 'number'
      ? values.retryMaxAttempts
      : parseInt(String(values.retryMaxAttempts || ''), 10)
  if (isNaN(maxAttempts) || maxAttempts < 1 || maxAttempts > 50) {
    errors.retryMaxAttempts = 'Maximum retry attempts must be between 1 and 50.'
  }

  const baseDelayMs =
    typeof values.retryBaseDelayMs === 'number'
      ? values.retryBaseDelayMs
      : parseInt(String(values.retryBaseDelayMs || ''), 10)
  if (isNaN(baseDelayMs) || baseDelayMs < 100 || baseDelayMs > 86400000) {
    errors.retryBaseDelayMs = 'Base delay must be between 100 ms and 86,400,000 ms (24 hours).'
  }

  let maxDelayMs = baseDelayMs
  let backoffMultiplier = 1.0

  if (strategy === 'EXPONENTIAL') {
    maxDelayMs =
      typeof values.retryMaxDelayMs === 'number'
        ? values.retryMaxDelayMs
        : parseInt(String(values.retryMaxDelayMs || ''), 10)
    if (isNaN(maxDelayMs) || maxDelayMs < 100 || maxDelayMs > 86400000) {
      errors.retryMaxDelayMs = 'Maximum delay cap must be between 100 ms and 86,400,000 ms (24 hours).'
    } else if (!isNaN(baseDelayMs) && maxDelayMs < baseDelayMs) {
      errors.retryMaxDelayMs = 'Maximum delay cap must be greater than or equal to base delay.'
    }

    backoffMultiplier =
      typeof values.retryBackoffMultiplier === 'number'
        ? values.retryBackoffMultiplier
        : parseFloat(String(values.retryBackoffMultiplier || ''))
    if (isNaN(backoffMultiplier) || backoffMultiplier < 1.0 || backoffMultiplier > 10.0) {
      errors.retryBackoffMultiplier = 'Backoff multiplier must be between 1.0 and 10.0.'
    }
  } else {
    maxDelayMs = isNaN(baseDelayMs) ? 5000 : baseDelayMs
    backoffMultiplier = 1.0
  }

  return {
    isValid: Object.keys(errors).length === 0,
    errors,
    cleanValues: {
      retryStrategy: strategy,
      retryMaxAttempts: isNaN(maxAttempts) ? 8 : maxAttempts,
      retryBaseDelayMs: isNaN(baseDelayMs) ? 5000 : baseDelayMs,
      retryMaxDelayMs: isNaN(maxDelayMs) ? 3600000 : maxDelayMs,
      retryBackoffMultiplier: isNaN(backoffMultiplier) ? 2.0 : backoffMultiplier,
    },
  }
}

type JsonRecord = Record<string, unknown>

function parseRetryStrategy(value: unknown): RetryStrategy {
  const normalized = String(value || 'EXPONENTIAL').trim().toUpperCase()
  return normalized === 'FIXED' ? 'FIXED' : 'EXPONENTIAL'
}

export function extractRetryPolicy(raw: JsonRecord): {
  retryStrategy: RetryStrategy
  retryMaxAttempts: number
  retryBaseDelayMs: number
  retryMaxDelayMs: number
  retryBackoffMultiplier: number
  retryPolicy: RetryPolicy
} {
  const nestedPolicy =
    raw.retryPolicy && typeof raw.retryPolicy === 'object'
      ? (raw.retryPolicy as JsonRecord)
      : raw.retry_policy && typeof raw.retry_policy === 'object'
        ? (raw.retry_policy as JsonRecord)
        : undefined

  const retryStrategy = parseRetryStrategy(
    raw.retry_strategy ?? raw.retryStrategy ?? nestedPolicy?.strategy
  )

  const retryMaxAttempts = Number(
    raw.retry_max_attempts ?? raw.retryMaxAttempts ?? nestedPolicy?.maxAttempts ?? 8
  )

  const retryBaseDelayMs = Number(
    raw.retry_base_delay_ms ??
      raw.retryBaseDelayMs ??
      raw.retry_delay_ms ??
      raw.retryDelayMs ??
      nestedPolicy?.baseDelayMs ??
      5000
  )

  const defaultMaxDelay = retryStrategy === 'FIXED' ? retryBaseDelayMs : 3600000
  const retryMaxDelayMs = Number(
    raw.retry_max_delay_ms ??
      raw.retryMaxDelayMs ??
      nestedPolicy?.maxDelayMs ??
      defaultMaxDelay
  )

  const defaultMultiplier = retryStrategy === 'FIXED' ? 1.0 : 2.0
  const retryBackoffMultiplier = Number(
    raw.retry_backoff_multiplier ??
      raw.retryBackoffMultiplier ??
      nestedPolicy?.backoffMultiplier ??
      defaultMultiplier
  )

  return {
    retryStrategy,
    retryMaxAttempts,
    retryBaseDelayMs,
    retryMaxDelayMs,
    retryBackoffMultiplier,
    retryPolicy: {
      strategy: retryStrategy,
      maxAttempts: retryMaxAttempts,
      baseDelayMs: retryBaseDelayMs,
      maxDelayMs: retryMaxDelayMs,
      backoffMultiplier: retryBackoffMultiplier,
    },
  }
}

export interface RetryPolicyInputLike {
  retryStrategy?: RetryStrategy
  retry_strategy?: RetryStrategy
  retryMaxAttempts?: number
  retry_max_attempts?: number
  retryBaseDelayMs?: number
  retry_base_delay_ms?: number
  retryDelayMs?: number
  retry_delay_ms?: number
  retryMaxDelayMs?: number
  retry_max_delay_ms?: number
  retryBackoffMultiplier?: number
  retry_backoff_multiplier?: number
  retryPolicy?: Partial<RetryPolicy>
  retry_policy?: Partial<RetryPolicy>
}

export function applyRetryPolicyPayload(
  payload: Record<string, unknown>,
  input: RetryPolicyInputLike
): void {
  const nested = input.retryPolicy ?? input.retry_policy
  const strategy = input.retryStrategy ?? input.retry_strategy ?? nested?.strategy
  const maxAttempts = input.retryMaxAttempts ?? input.retry_max_attempts ?? nested?.maxAttempts
  const baseDelay =
    input.retryBaseDelayMs ??
    input.retry_base_delay_ms ??
    input.retryDelayMs ??
    input.retry_delay_ms ??
    nested?.baseDelayMs
  const maxDelay = input.retryMaxDelayMs ?? input.retry_max_delay_ms ?? nested?.maxDelayMs
  const multiplier =
    input.retryBackoffMultiplier ?? input.retry_backoff_multiplier ?? nested?.backoffMultiplier

  if (strategy !== undefined) {
    payload.retryStrategy = strategy
    payload.retry_strategy = strategy
  }
  if (maxAttempts !== undefined) {
    payload.retryMaxAttempts = maxAttempts
    payload.retry_max_attempts = maxAttempts
  }
  if (baseDelay !== undefined) {
    payload.retryBaseDelayMs = baseDelay
    payload.retry_base_delay_ms = baseDelay
  }
  if (maxDelay !== undefined) {
    payload.retryMaxDelayMs = maxDelay
    payload.retry_max_delay_ms = maxDelay
  }
  if (multiplier !== undefined) {
    payload.retryBackoffMultiplier = multiplier
    payload.retry_backoff_multiplier = multiplier
  }
}
