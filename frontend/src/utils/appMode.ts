export type AppMode = 'live' | 'demo'

export interface AppModeEnv {
  PROD?: boolean
  DEV?: boolean
  MODE?: string
  VITE_DEMO_MODE?: string
  VITE_ALLOW_DEMO_MODE?: string
  VITE_API_BASE_URL?: string
}

export const STORAGE_KEY_MODE = 'hookforge_app_mode'
export const STORAGE_KEY_BASE_URL = 'hookforge_api_base_url'

const DEFAULT_DEV_API_BASE_URL = 'http://localhost:8081'

export function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim())
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

export function resolveDefaultApiBaseUrl(env: AppModeEnv = import.meta.env): string {
  const configured = typeof env.VITE_API_BASE_URL === 'string' ? env.VITE_API_BASE_URL.trim() : ''
  if (configured) {
    return configured.replace(/\/+$/, '')
  }
  return env.PROD ? '' : DEFAULT_DEV_API_BASE_URL
}

export function resolveInitialApiBaseUrl(
  env: AppModeEnv = import.meta.env,
  savedBaseUrl: string | null = typeof window !== 'undefined'
    ? window.localStorage.getItem(STORAGE_KEY_BASE_URL)
    : null
): string {
  const trimmedSaved = savedBaseUrl?.trim() || ''
  if (trimmedSaved) {
    if (!env.PROD || !isLocalhostUrl(trimmedSaved)) {
      return trimmedSaved.replace(/\/+$/, '')
    }
  }
  return resolveDefaultApiBaseUrl(env)
}

/**
 * Determine whether Demo Mode (in-memory fixtures) is permitted in the active runtime.
 * Production builds disable demo mode unconditionally; non-production development permits
 * it when explicitly opted in via VITE_ALLOW_DEMO_MODE=true or VITE_DEMO_MODE=true (and during Vitest).
 */
export function isDemoModeAllowed(env: AppModeEnv = import.meta.env): boolean {
  if (env.PROD) {
    return false
  }
  if (env.MODE === 'test') {
    return true
  }
  return env.VITE_ALLOW_DEMO_MODE === 'true' || env.VITE_DEMO_MODE === 'true'
}

/**
 * Resolve the initial application mode without ever defaulting production builds
 * or unconfigured runtimes to mock fixtures.
 */
export function resolveInitialAppMode(
  env: AppModeEnv = import.meta.env,
  savedMode: string | null = typeof window !== 'undefined'
    ? window.localStorage.getItem(STORAGE_KEY_MODE)
    : null
): AppMode {
  if (!isDemoModeAllowed(env)) {
    return 'live'
  }

  if (env.MODE === 'test') {
    if (savedMode === 'live' || savedMode === 'demo') {
      return savedMode
    }
    return env.VITE_DEMO_MODE === 'false' ? 'live' : 'demo'
  }

  if (savedMode === 'live' || savedMode === 'demo') {
    return savedMode
  }

  return env.VITE_DEMO_MODE === 'true' ? 'demo' : 'live'
}
