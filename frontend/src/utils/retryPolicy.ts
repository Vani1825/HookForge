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
