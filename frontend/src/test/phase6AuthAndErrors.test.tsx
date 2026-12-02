// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { apiClient, ApiError } from '../api/client'
import { AppProvider } from '../context/AppContext'
import { AuthProvider, useAuth } from '../context/AuthContext'

const originalFetch = globalThis.fetch

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
  })
}

function WorkspaceSwitchHarness() {
  const { currentWorkspace, workspaces, switchWorkspace, isAuthenticated } = useAuth()
  return (
    <div>
      <span data-testid="ws-auth">{String(isAuthenticated)}</span>
      <span data-testid="ws-active">{currentWorkspace?.name || 'none'}</span>
      <span data-testid="ws-count">{workspaces.length}</span>
      <button
        type="button"
        onClick={() => {
          void switchWorkspace('ws-2')
        }}
      >
        Switch Workspace
      </button>
    </div>
  )
}

describe('Phase 6 Group 1: Auth, CSRF Header & Error Contract Handling', () => {
  beforeEach(() => {
    localStorage.clear()
    apiClient.clearAuthCredentials()
    apiClient.setRuntimeBaseUrl('http://localhost:8081')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    globalThis.fetch = originalFetch
    localStorage.clear()
    apiClient.clearAuthCredentials()
  })

  it('sends X-Requested-With and credentials=include on API calls', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(jsonResponse({ status: 'up' }))
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    await apiClient.get('/health')

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [, init] = fetchSpy.mock.calls[0]
    expect(init.credentials).toBe('include')
    expect((init.headers as Record<string, string>)['X-Requested-With']).toBe('XMLHttpRequest')
  })

  it('extracts error messages cleanly from express-validator errors arrays and standardized envelopes', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            errors: [{ msg: 'Invalid delivery ID', param: 'id' }],
          },
          400
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: 'Validation Error',
            message: 'Invalid delivery ID',
            errors: [{ msg: 'Invalid delivery ID', param: 'id' }],
          },
          400
        )
      ) as unknown as typeof fetch

    await expect(apiClient.get('/deliveries/bad-id')).rejects.toMatchObject({
      status: 400,
      message: 'Invalid delivery ID',
    })

    await expect(apiClient.get('/deliveries/bad-id')).rejects.toMatchObject({
      status: 400,
      message: 'Validation Error: Invalid delivery ID',
    })
  })

  it('preserves 429 backend message alongside Retry-After hint and handles 409/403', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: { type: 'RateLimitError', message: 'Workspace burst limit reached' },
          },
          429,
          { 'Retry-After': '12' }
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: { type: 'ConflictError', message: 'Endpoint URL already exists' },
          },
          409
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: { type: 'ForbiddenError', message: 'CSRF verification failed' },
          },
          403
        )
      ) as unknown as typeof fetch

    await expect(apiClient.post('/events', {})).rejects.toMatchObject({
      status: 429,
      message: '[RateLimitError] Workspace burst limit reached (Retry after 12s.)',
    })

    await expect(apiClient.post('/endpoints', {})).rejects.toMatchObject({
      status: 409,
      message: '[ConflictError] Endpoint URL already exists',
    })

    await expect(apiClient.post('/endpoints', {})).rejects.toMatchObject({
      status: 403,
      message: '[ForbiddenError] CSRF verification failed (Insufficient permissions to access this workspace resource.)',
    })
  })

  it('surfaces structured 503 messages while keeping 500 and HTML errors sanitized', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: 'Service Unavailable',
            message: 'PostgreSQL connection unavailable',
          },
          503
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: 'InternalError',
            message: 'SELECT * FROM secret_table failed',
          },
          500
        )
      )
      .mockResolvedValueOnce(
        new Response('<html><body>Bad Gateway</body></html>', {
          status: 503,
          headers: { 'Content-Type': 'text/html' },
        })
      ) as unknown as typeof fetch

    await expect(apiClient.get('/metrics/overview')).rejects.toMatchObject({
      status: 503,
      message: 'PostgreSQL connection unavailable',
    })

    await expect(apiClient.get('/metrics/overview')).rejects.toMatchObject({
      status: 500,
      message: 'Server error occurred while processing your request. Please try again.',
    })

    try {
      await apiClient.get('/metrics/overview')
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).status).toBe(503)
      expect((err as ApiError).message).not.toContain('<html>')
    }
  })

  it('switchActiveWorkspace returns WorkspaceSwitchResponse and AuthContext updates workspace state', async () => {
    localStorage.setItem('hookforge_app_mode', 'live')
    const ws1 = { id: 'ws-1', name: 'Primary', role: 'OWNER' as const }
    const ws2 = { id: 'ws-2', name: 'Staging', role: 'ADMIN' as const }

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/auth/me')) {
        return jsonResponse({
          user: {
            id: 'u-1',
            fullName: 'Test User',
            email: 'test@hookforge.dev',
            status: 'ACTIVE',
          },
          currentWorkspace: ws1,
          workspaces: [ws1, ws2],
        })
      }
      if (url.includes('/auth/switch-workspace')) {
        return jsonResponse({
          currentWorkspace: ws2,
          workspaces: [ws2, ws1],
        })
      }
      return jsonResponse({ status: 'up', checks: { database: { status: 'up' } } })
    })
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    render(
      <AppProvider>
        <AuthProvider>
          <WorkspaceSwitchHarness />
        </AuthProvider>
      </AppProvider>
    )

    await waitFor(() => {
      expect(screen.getByTestId('ws-auth').textContent).toBe('true')
      expect(screen.getByTestId('ws-active').textContent).toBe('Primary')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Switch Workspace' }))

    await waitFor(() => {
      expect(screen.getByTestId('ws-active').textContent).toBe('Staging')
      expect(screen.getByTestId('ws-count').textContent).toBe('2')
      expect(localStorage.getItem('hookforge_workspace_id')).toBe('ws-2')
    })

    const switchCall = fetchSpy.mock.calls.find(([input]) =>
      String(input).includes('/auth/switch-workspace')
    )
    expect(switchCall).toBeDefined()
  })
})
