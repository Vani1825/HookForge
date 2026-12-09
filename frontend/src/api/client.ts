/**
 * Centralized API Client for HookForge
 * Handles HTTP requests, authentication headers, error wrapping, and timeouts.
 */

export class ApiError extends Error {
  public status: number
  public details?: unknown

  constructor(message: string, status: number, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.details = details
  }
}

/**
 * Safely extract a human-readable error string from any thrown error or response payload.
 * Never returns "[object Object]".
 */
export function formatErrorMessage(err: unknown): string {
  if (!err) return 'An unexpected error occurred'
  if (err instanceof ApiError) {
    if (typeof err.message === 'string' && err.message !== '[object Object]' && err.message.trim()) {
      return err.message
    }
    if (err.details && typeof err.details === 'object') {
      const d = err.details as Record<string, unknown>
      if (typeof d.message === 'string' && d.message.trim()) return d.message
      if (typeof d.error === 'string' && d.error.trim()) return d.error
      if (typeof d.error === 'object' && d.error !== null) {
        const nested = d.error as Record<string, unknown>
        if (typeof nested.message === 'string' && nested.message.trim()) return nested.message
        if (typeof nested.type === 'string') return `Error: ${nested.type}`
      }
      try {
        return JSON.stringify(err.details)
      } catch {
        // fallback
      }
    }
  }
  if (err instanceof Error) {
    if (err.message && err.message !== '[object Object]' && err.message.trim()) {
      return err.message
    }
  }
  if (typeof err === 'object') {
    const obj = err as Record<string, unknown>
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message
    if (typeof obj.error === 'string' && obj.error.trim()) return obj.error
    if (typeof obj.error === 'object' && obj.error !== null) {
      const nested = obj.error as Record<string, unknown>
      if (typeof nested.message === 'string' && nested.message.trim()) return nested.message
    }
    try {
      return JSON.stringify(err)
    } catch {
      return String(err)
    }
  }
  return String(err)
}

export interface RequestOptions extends RequestInit {
  timeoutMs?: number
  params?: Record<string, string | number | boolean | undefined | null>
}

import { STORAGE_KEY_BASE_URL, resolveInitialApiBaseUrl } from '../utils/appMode'

/**
 * Default request timeout. Hosted backends on scale-to-zero plans (e.g. Render free tier)
 * can take 30-60s to cold start, so an 8s budget aborted the first login / session-restore
 * request after every idle period.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30000

class ApiClient {
  private runtimeBaseUrl: string | null = null
  private runtimeApiKey: string | null = null
  private unauthorizedListeners = new Set<() => void>()

  public setRuntimeBaseUrl(url: string | null): void {
    const trimmed = url?.trim() || ''
    this.runtimeBaseUrl = trimmed ? trimmed.replace(/\/+$/, '') : null
  }

  public setRuntimeApiKey(key: string | null): void {
    const trimmed = key?.trim() || ''
    this.runtimeApiKey = trimmed || null
  }

  public clearAuthCredentials(): void {
    this.runtimeApiKey = null
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem('hookforge_session_token')
      window.localStorage.removeItem('hookforge_api_key')
      window.localStorage.removeItem('hookforge_workspace_id')
    }
  }

  public onUnauthorized(listener: () => void): () => void {
    this.unauthorizedListeners.add(listener)
    return () => {
      this.unauthorizedListeners.delete(listener)
    }
  }

  private notifyUnauthorized(): void {
    this.unauthorizedListeners.forEach((listener) => {
      try {
        listener()
      } catch {
        // Isolate subscriber errors
      }
    })
  }

  private getBaseUrl(): string {
    if (this.runtimeBaseUrl) return this.runtimeBaseUrl
    const customBase =
      typeof window !== 'undefined' ? window.localStorage.getItem(STORAGE_KEY_BASE_URL) : null
    return resolveInitialApiBaseUrl(import.meta.env, customBase)
  }

  private getApiKey(): string | null {
    if (this.runtimeApiKey) return this.runtimeApiKey
    if (import.meta.env.PROD) return null
    return import.meta.env.VITE_API_KEY || null
  }

  public getActiveConfig(): { baseUrl: string; hasApiKey: boolean } {
    return {
      baseUrl: this.getBaseUrl(),
      hasApiKey: Boolean(this.getApiKey()),
    }
  }

  public async request<T>(endpoint: string, options: RequestOptions = {}): Promise<T> {
    const { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, params, headers: customHeaders, ...fetchOptions } = options

    const baseUrl = this.getBaseUrl()
    const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`
    let url = `${baseUrl}${cleanEndpoint}`

    if (params) {
      const searchParams = new URLSearchParams()
      Object.entries(params).forEach(([key, val]) => {
        if (val !== undefined && val !== null && val !== '') {
          searchParams.append(key, String(val))
        }
      })
      const queryString = searchParams.toString()
      if (queryString) {
        url += (url.includes('?') ? '&' : '?') + queryString
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      ...((customHeaders as Record<string, string>) || {}),
    }

    const isPublicAuthRoute =
      cleanEndpoint.startsWith('/auth/login') ||
      cleanEndpoint.startsWith('/auth/register') ||
      cleanEndpoint.startsWith('/auth/logout') ||
      cleanEndpoint.startsWith('/auth/password-reset')

    if (!isPublicAuthRoute) {
      const apiKey = this.getApiKey()
      if (apiKey) {
        headers['X-Api-Key'] = apiKey
        headers['Authorization'] = `Bearer ${apiKey}`
      }

      const currentWorkspaceId =
        typeof window !== 'undefined' ? window.localStorage.getItem('hookforge_workspace_id') : null
      if (currentWorkspaceId) {
        headers['X-Tenant-Id'] = currentWorkspaceId
      }
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const response = await fetch(url, {
        credentials: fetchOptions.credentials || 'include',
        ...fetchOptions,
        headers,
        signal: controller.signal,
      })

      clearTimeout(timeoutId)

      let data: unknown
      const contentType = response.headers.get('content-type')
      if (contentType && contentType.includes('application/json')) {
        try {
          data = await response.json()
        } catch {
          data = null
        }
      } else {
        data = await response.text()
      }

      if (!response.ok) {
        let errorMessage: string

        if (response.status >= 500) {
          if (response.status === 503 && typeof data === 'object' && data !== null) {
            const obj = data as Record<string, unknown>
            const structuredMsg =
              typeof obj.message === 'string' && obj.message.trim()
                ? obj.message.trim()
                : typeof obj.error === 'string' && obj.error.trim()
                ? obj.error.trim()
                : ''
            errorMessage =
              structuredMsg && !/<[a-z][\s\S]*>/i.test(structuredMsg)
                ? structuredMsg
                : 'Service temporarily unavailable. Please try again.'
          } else {
            errorMessage = 'Server error occurred while processing your request. Please try again.'
          }
        } else if (typeof data === 'object' && data !== null) {
          const obj = data as Record<string, unknown>
          if (typeof obj.error === 'string' && obj.error.trim()) {
            errorMessage =
              typeof obj.message === 'string' && obj.message.trim()
                ? `${obj.error}: ${obj.message}`
                : obj.error
          } else if (typeof obj.error === 'object' && obj.error !== null) {
            const nested = obj.error as Record<string, unknown>
            if (typeof nested.message === 'string' && nested.message.trim()) {
              errorMessage = nested.type ? `[${nested.type}] ${nested.message}` : nested.message
            } else if (typeof nested.type === 'string') {
              errorMessage = `Error type: ${nested.type}`
            } else {
              errorMessage = `Request failed with status ${response.status}`
            }
          } else if (typeof obj.message === 'string' && obj.message.trim()) {
            errorMessage = obj.message
          } else if (Array.isArray(obj.errors) && obj.errors.length > 0) {
            const msgs = obj.errors
              .map((item) => {
                if (typeof item === 'string') return item
                if (item && typeof item === 'object') {
                  const rec = item as Record<string, unknown>
                  return (rec.msg || rec.message) as string | undefined
                }
                return undefined
              })
              .filter((m): m is string => Boolean(m && m.trim()))
            errorMessage =
              msgs.length > 0 ? msgs.join(', ') : `Validation failed (${response.status})`
          } else {
            errorMessage = `Request failed with status ${response.status}`
          }
        } else if (typeof data === 'string' && data.trim() && !/<[a-z][\s\S]*>/i.test(data)) {
          errorMessage = data.trim()
        } else {
          errorMessage = `Request failed with status ${response.status}`
        }

        if (response.status === 401) {
          if (!isPublicAuthRoute) {
            this.clearAuthCredentials()
            this.notifyUnauthorized()
            errorMessage = `${errorMessage} (Session expired or authentication required. Please sign in again.)`
          }
        } else if (response.status === 403) {
          errorMessage = `${errorMessage} (Insufficient permissions to access this workspace resource.)`
        } else if (response.status === 404) {
          errorMessage = `${errorMessage} (Resource path not found on backend.)`
        } else if (response.status === 429) {
          const retryAfter = response.headers.get('retry-after')
          const base429 = errorMessage || 'Rate limit exceeded.'
          errorMessage = retryAfter
            ? `${base429} (Retry after ${retryAfter}s.)`
            : `${base429} (Please wait before retrying.)`
        }

        throw new ApiError(errorMessage, response.status, data)
      }

      return data as T
    } catch (error: unknown) {
      clearTimeout(timeoutId)

      if (error instanceof ApiError) {
        throw error
      }

      if (error instanceof DOMException && error.name === 'AbortError') {
        throw new ApiError(
          `Request timed out after ${Math.round(timeoutMs / 1000)}s. The server may be starting up; please try again in a moment.`,
          408
        )
      }

      const message = error instanceof Error ? error.message : 'Network request failed'
      const targetDescription = baseUrl || 'current origin (VITE_API_BASE_URL is not configured)'
      throw new ApiError(
        `Failed to connect to HookForge backend at ${targetDescription}. Ensure backend is running. (${message})`,
        0,
        error
      )
    }
  }

  public get<T>(endpoint: string, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, { ...options, method: 'GET' })
  }

  public post<T>(endpoint: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: 'POST',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  }

  public patch<T>(endpoint: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: 'PATCH',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  }

  public delete<T>(endpoint: string, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, { ...options, method: 'DELETE' })
  }
}

export const apiClient = new ApiClient()
