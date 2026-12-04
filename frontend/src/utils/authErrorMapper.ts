import { ApiError } from '../api/client'

export type AuthAction =
  | 'login'
  | 'register'
  | 'passwordResetRequest'
  | 'passwordResetConfirm'

export interface AuthFeedback {
  title: string
  description: string
}

export const AUTH_FOOTER_TEXT =
  'HookForge — Event-driven webhook delivery. Built for reliability.'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function validateEmail(email: string): string | null {
  const trimmed = email.trim()
  if (!trimmed) {
    return 'Please enter your email address.'
  }
  if (!EMAIL_PATTERN.test(trimmed)) {
    return 'Please enter a valid email address.'
  }
  return null
}

export function validateLoginFields(input: { email: string; password: string }): {
  email?: string
  password?: string
} {
  const errors: { email?: string; password?: string } = {}
  const emailError = validateEmail(input.email)
  if (emailError) {
    errors.email = emailError
  }
  if (!input.password) {
    errors.password = 'Please enter your password.'
  }
  return errors
}

export function validateRegisterFields(input: {
  fullName: string
  email: string
  password: string
  confirmPassword: string
}): {
  fullName?: string
  email?: string
  password?: string
  confirmPassword?: string
} {
  const errors: {
    fullName?: string
    email?: string
    password?: string
    confirmPassword?: string
  } = {}

  if (!input.fullName.trim()) {
    errors.fullName = 'Please enter your full name.'
  }

  const emailError = validateEmail(input.email)
  if (emailError) {
    errors.email = emailError
  }

  if (!input.password) {
    errors.password = 'Please enter a password.'
  } else if (input.password.length < 8) {
    errors.password = 'Password must be at least 8 characters long.'
  }

  if (!input.confirmPassword) {
    errors.confirmPassword = 'Please confirm your password.'
  } else if (input.password && input.password !== input.confirmPassword) {
    errors.confirmPassword = 'Passwords do not match.'
  }

  return errors
}

interface ExtractedErrorContext {
  status: number | null
  errorType: string
  rawMessage: string
}

function extractErrorContext(err: unknown): ExtractedErrorContext {
  if (err instanceof ApiError) {
    let errorType = ''
    if (err.details && typeof err.details === 'object') {
      const detailsObj = err.details as Record<string, unknown>
      if (typeof detailsObj.error === 'string') {
        errorType = detailsObj.error
      } else if (detailsObj.error && typeof detailsObj.error === 'object') {
        const nested = detailsObj.error as Record<string, unknown>
        if (typeof nested.type === 'string') {
          errorType = nested.type
        }
      }
    }
    return {
      status: err.status,
      errorType: errorType.toLowerCase(),
      rawMessage: (err.message || '').toLowerCase(),
    }
  }

  if (err instanceof Error) {
    return {
      status: null,
      errorType: err.name.toLowerCase(),
      rawMessage: (err.message || '').toLowerCase(),
    }
  }

  if (typeof err === 'object' && err !== null) {
    const obj = err as Record<string, unknown>
    const status = typeof obj.status === 'number' ? obj.status : null
    const rawMessage =
      typeof obj.message === 'string'
        ? obj.message.toLowerCase()
        : typeof obj.error === 'string'
          ? obj.error.toLowerCase()
          : ''
    return { status, errorType: '', rawMessage }
  }

  return {
    status: null,
    errorType: '',
    rawMessage: typeof err === 'string' ? err.toLowerCase() : '',
  }
}

function isNetworkOrTimeoutError(ctx: ExtractedErrorContext): boolean {
  return (
    ctx.status === 0 ||
    ctx.status === 408 ||
    ctx.rawMessage.includes('failed to connect') ||
    ctx.rawMessage.includes('failed to fetch') ||
    ctx.rawMessage.includes('network') ||
    ctx.rawMessage.includes('timed out') ||
    ctx.rawMessage.includes('aborted')
  )
}

function isRateLimitError(ctx: ExtractedErrorContext): boolean {
  return (
    ctx.status === 429 ||
    ctx.errorType.includes('rate_limit') ||
    ctx.errorType.includes('ratelimit') ||
    ctx.rawMessage.includes('too many requests') ||
    ctx.rawMessage.includes('rate limit')
  )
}

function isServerError(ctx: ExtractedErrorContext): boolean {
  return (
    (ctx.status !== null && ctx.status >= 500) ||
    ctx.errorType.includes('internal') ||
    ctx.errorType.includes('service_unavailable') ||
    ctx.rawMessage.includes('internal server error') ||
    ctx.rawMessage.includes('server error') ||
    ctx.rawMessage.includes('service temporarily unavailable')
  )
}

/**
 * Maps authentication errors into safe, consistent user-facing feedback while
 * keeping technical details in developer logs only.
 */
export function mapAuthError(err: unknown, action: AuthAction = 'login'): AuthFeedback {
  const ctx = extractErrorContext(err)

  // Preserve technical details in developer logs without exposing raw codes in UI
  console.debug('[HookForge Auth]', {
    action,
    status: ctx.status,
    errorType: ctx.errorType || undefined,
    error: err,
  })

  if (isNetworkOrTimeoutError(ctx)) {
    return {
      title: 'Connection issue',
      description:
        'Unable to reach HookForge right now. Please check your internet connection and try again.',
    }
  }

  if (isRateLimitError(ctx)) {
    return {
      title: 'Too many attempts',
      description:
        'You have made too many attempts in a short period. Please wait a moment and try again.',
    }
  }

  if (isServerError(ctx)) {
    return {
      title: 'Service temporarily unavailable',
      description:
        'We encountered a temporary issue on our end. Please try again in a few moments.',
    }
  }

  if (action === 'login') {
    const isCredentialFailure =
      ctx.status === 401 ||
      ctx.errorType.includes('unauthorized') ||
      ctx.rawMessage.includes('unauthorized') ||
      ctx.rawMessage.includes('invalid email or password') ||
      ctx.rawMessage.includes('invalid credentials') ||
      ctx.rawMessage.includes('authentication failed')

    if (isCredentialFailure) {
      return {
        title: 'Unable to sign in',
        description:
          'The email or password you entered is incorrect. Please check your credentials and try again.',
      }
    }

    if (ctx.status === 403 || ctx.errorType.includes('forbidden')) {
      return {
        title: 'Unable to sign in',
        description:
          'Your sign-in request could not be verified. Please refresh the page and try again.',
      }
    }

    if (ctx.status === 400 || ctx.status === 422 || ctx.errorType.includes('validation')) {
      return {
        title: 'Check your details',
        description: 'Please enter a valid email address and password to continue.',
      }
    }

    return {
      title: 'Unable to sign in',
      description: 'Something went wrong while signing you in. Please try again.',
    }
  }

  if (action === 'register') {
    const isConflict =
      ctx.status === 409 ||
      ctx.errorType.includes('conflict') ||
      ctx.rawMessage.includes('already exists') ||
      ctx.rawMessage.includes('duplicate')

    if (isConflict) {
      return {
        title: 'Unable to create account',
        description:
          'We could not create an account with this email address. If you already have an account, try signing in or resetting your password.',
      }
    }

    if (ctx.status === 400 || ctx.status === 422 || ctx.errorType.includes('validation')) {
      if (ctx.rawMessage.includes('password') && ctx.rawMessage.includes('8')) {
        return {
          title: 'Password requirements not met',
          description: 'Please choose a password with at least 8 characters.',
        }
      }
      if (ctx.rawMessage.includes('email')) {
        return {
          title: 'Invalid email address',
          description: 'Please enter a valid work email address to create your workspace.',
        }
      }
      return {
        title: 'Check your details',
        description: 'Please review the highlighted information and try again.',
      }
    }

    if (ctx.status === 403 || ctx.errorType.includes('forbidden')) {
      return {
        title: 'Unable to create account',
        description:
          'Your registration request could not be verified. Please refresh the page and try again.',
      }
    }

    return {
      title: 'Unable to create account',
      description: 'Something went wrong while setting up your workspace. Please try again.',
    }
  }

  if (action === 'passwordResetRequest') {
    if (ctx.status === 400 || ctx.status === 422 || ctx.errorType.includes('validation')) {
      return {
        title: 'Invalid email address',
        description: 'Please enter a valid email address to receive recovery instructions.',
      }
    }

    return {
      title: 'Unable to send recovery instructions',
      description: 'Something went wrong while processing your request. Please try again.',
    }
  }

  // passwordResetConfirm
  if (
    ctx.status === 401 ||
    ctx.errorType.includes('unauthorized') ||
    ctx.rawMessage.includes('invalid or has expired')
  ) {
    return {
      title: 'Reset link invalid or expired',
      description:
        'This password reset token is invalid or has expired. Please request a new reset link.',
    }
  }

  if (ctx.status === 400 || ctx.status === 422 || ctx.errorType.includes('validation')) {
    return {
      title: 'Unable to reset password',
      description: 'Please enter a valid reset token and a password of at least 8 characters.',
    }
  }

  return {
    title: 'Unable to reset password',
    description: 'Something went wrong while updating your password. Please try again.',
  }
}
