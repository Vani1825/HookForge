// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import {
  isDemoModeAllowed,
  resolveDefaultApiBaseUrl,
  resolveInitialApiBaseUrl,
  resolveInitialAppMode,
} from '../utils/appMode'
import {
  parseLocalDateBoundary,
  toLocalDateBoundaryIso,
  isLocalDateRangeInvalid,
} from '../utils/formatters'
import { apiClient } from '../api/client'
import * as authApi from '../api/auth'
import { getRedisMonitoring } from '../api/monitoring'
import { AppProvider } from '../context/AppContext'
import { AuthProvider, useAuth } from '../context/AuthContext'
import { ToastContainer } from '../components/ui/Toast'
import { JsonViewer } from '../components/ui/JsonViewer'
import { SettingsPage } from '../pages/SettingsPage'
import { RedisMonitoringPage } from '../pages/RedisMonitoringPage'
import { DeliveryDetailDrawer } from '../components/DeliveryDetailDrawer'
import type { Delivery } from '../types'

const originalFetch = globalThis.fetch

function UnmountedAuthProbe() {
  const auth = useAuth()
  return (
    <div>
      <span data-testid="auth-flag">{String(auth.isAuthenticated)}</span>
      <span data-testid="auth-user">{auth.user ? auth.user.email : 'none'}</span>
    </div>
  )
}

describe('Phase 5 Frontend Audit Fixes & Hardening', () => {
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

  describe('Task 5.1: Demo Mode & Production Live Guards', () => {
    it('disables demo mode unconditionally when PROD is true', () => {
      expect(
        isDemoModeAllowed({
          PROD: true,
          MODE: 'production',
          VITE_DEMO_MODE: 'true',
          VITE_ALLOW_DEMO_MODE: 'true',
        })
      ).toBe(false)

      expect(
        resolveInitialAppMode(
          {
            PROD: true,
            MODE: 'production',
            VITE_DEMO_MODE: 'true',
            VITE_ALLOW_DEMO_MODE: 'true',
          },
          'demo'
        )
      ).toBe('live')
    })

    it('defaults to live mode in development unless explicit demo opt-in is set', () => {
      expect(
        isDemoModeAllowed({
          PROD: false,
          DEV: true,
          MODE: 'development',
        })
      ).toBe(false)

      expect(
        resolveInitialAppMode(
          {
            PROD: false,
            DEV: true,
            MODE: 'development',
          },
          'demo'
        )
      ).toBe('live')

      expect(
        isDemoModeAllowed({
          PROD: false,
          DEV: true,
          MODE: 'development',
          VITE_ALLOW_DEMO_MODE: 'true',
        })
      ).toBe(true)

      expect(
        resolveInitialAppMode(
          {
            PROD: false,
            DEV: true,
            MODE: 'development',
            VITE_DEMO_MODE: 'true',
          },
          null
        )
      ).toBe('demo')
    })

    it('resolves production API URL from VITE_API_BASE_URL and never falls back to localhost in PROD', () => {
      expect(
        resolveDefaultApiBaseUrl({
          PROD: true,
          MODE: 'production',
          VITE_API_BASE_URL: 'https://hookforge-api.onrender.com/',
        })
      ).toBe('https://hookforge-api.onrender.com')

      expect(
        resolveDefaultApiBaseUrl({
          PROD: true,
          MODE: 'production',
          VITE_API_BASE_URL: '   ',
        })
      ).toBe('')

      expect(
        resolveInitialApiBaseUrl(
          {
            PROD: true,
            MODE: 'production',
            VITE_API_BASE_URL: 'https://hookforge-api.onrender.com',
          },
          'http://localhost:8081'
        )
      ).toBe('https://hookforge-api.onrender.com')

      expect(
        resolveInitialApiBaseUrl(
          {
            PROD: true,
            MODE: 'production',
            VITE_API_BASE_URL: 'https://hookforge-api.onrender.com',
          },
          'https://custom-api.hookforge.dev/'
        )
      ).toBe('https://custom-api.hookforge.dev')
    })
  })

  describe('Task 5.2 & 5.7: Auth Storage, API Client Security, and JsonViewer XSS', () => {
    it('does not persist sessionToken or apiKey into localStorage on login or register', async () => {
      globalThis.fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              user: { id: 'u1', fullName: 'Alice', email: 'alice@example.com', status: 'ACTIVE' },
              currentWorkspace: { id: 'ws-1', name: 'Acme', role: 'OWNER' },
              workspaces: [{ id: 'ws-1', name: 'Acme', role: 'OWNER' }],
              sessionToken: 'secret-session-token-should-not-persist',
              apiKey: 'whkey_secret_should_not_persist',
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }
          )
        )
      ) as typeof fetch

      await authApi.loginUser({ email: 'alice@example.com', password: 'Password123!' })

      expect(localStorage.getItem('hookforge_session_token')).toBeNull()
      expect(localStorage.getItem('hookforge_api_key')).toBeNull()
      expect(localStorage.getItem('hookforge_workspace_id')).toBe('ws-1')
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/auth/login'),
        expect.objectContaining({ credentials: 'include' })
      )

      await authApi.registerUser({
        fullName: 'Alice',
        email: 'alice@example.com',
        password: 'Password123!',
      })
      expect(localStorage.getItem('hookforge_session_token')).toBeNull()
      expect(localStorage.getItem('hookforge_api_key')).toBeNull()
    })

    it('clears credentials and emits unauthorized event on HTTP 401, formats 429 and sanitizes 500 HTML', async () => {
      const onUnauth = vi.fn()
      const unsub = apiClient.onUnauthorized(onUnauth)
      localStorage.setItem('hookforge_workspace_id', 'ws-stale')

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'Invalid session' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'Too many requests' }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '15' },
          })
        )
        .mockResolvedValueOnce(
          new Response('<html><body>502 Bad Gateway internal stack trace</body></html>', {
            status: 502,
            headers: { 'content-type': 'text/html' },
          })
        ) as typeof fetch

      await expect(apiClient.get('/endpoints')).rejects.toThrow(/Session expired or authentication required/i)
      expect(onUnauth).toHaveBeenCalledTimes(1)
      expect(localStorage.getItem('hookforge_workspace_id')).toBeNull()

      await expect(apiClient.get('/endpoints')).rejects.toThrow(/Retry after 15s/i)

      await expect(apiClient.get('/endpoints')).rejects.toThrow(/Server error occurred/i)

      unsub()
    })

    it('returns unauthenticated fallback when useAuth is used outside AuthProvider', () => {
      render(<UnmountedAuthProbe />)
      expect(screen.getByTestId('auth-flag').textContent).toBe('false')
      expect(screen.getByTestId('auth-user').textContent).toBe('none')
    })

    it('renders XSS payloads in JsonViewer as inert text without script/img DOM injection', () => {
      const { container } = render(
        <JsonViewer
          data={{
            xss: '<img src=x onerror=alert(1)>',
            script: '<script>window.__xss = true</script>',
          }}
        />
      )

      expect(container.querySelector('img')).toBeNull()
      expect(container.querySelector('script')).toBeNull()
      expect(container.textContent).toContain('<img src=x onerror=alert(1)>')
      expect(container.textContent).toContain('<script>window.__xss = true</script>')
    })
  })

  describe('Task 5.3: SettingsPage Test Health Stale Closure Fix', () => {
    it('displays accurate toast reflecting the fresh /health result rather than stale state', async () => {
      localStorage.setItem('hookforge_app_mode', 'live')

      let callCount = 0
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/health')) {
          callCount += 1
          if (callCount === 1) {
            return new Response(JSON.stringify({ error: 'Offline initially' }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response(
            JSON.stringify({
              status: 'up',
              timestamp: '2026-12-01T10:00:00.000Z',
              checks: { database: { status: 'up' }, redis: { status: 'up', latencyMs: 2 } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(JSON.stringify({ items: [], apiKeys: [], members: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch

      render(
        <MemoryRouter>
          <AppProvider>
            <AuthProvider>
              <SettingsPage />
              <ToastContainer />
            </AuthProvider>
          </AppProvider>
        </MemoryRouter>
      )

      await waitFor(() => {
        expect(screen.getByText(/Offline/i)).toBeDefined()
      })

      const testHealthBtn = screen.getByRole('button', { name: /Test Health/i })
      await act(async () => {
        fireEvent.click(testHealthBtn)
      })

      await waitFor(() => {
        expect(screen.getByText('Successfully connected to backend /health.')).toBeDefined()
      })
    })
  })

  describe('Task 5.4: Monitoring Metrics Honesty (No Fake Zeroes)', () => {
    it('marks cache and rate-limit counters as unavailable (null) in live mode', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: 'up',
            timestamp: '2026-12-01T10:00:00.000Z',
            checks: { database: { status: 'up' }, redis: { status: 'up', latencyMs: 4 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      ) as typeof fetch

      const overview = await getRedisMonitoring()
      expect(overview.cache.telemetryAvailable).toBe(false)
      expect(overview.cache.hits).toBeNull()
      expect(overview.cache.hitRatio).toBeNull()
      expect(overview.rateLimiting.telemetryAvailable).toBe(false)
      expect(overview.rateLimiting.allowedRequests).toBeNull()
      expect(overview.rateLimiting.totalEvaluated).toBeNull()
    })

    it('renders Unavailable instead of fake 0.0% in live mode on RedisMonitoringPage', async () => {
      localStorage.setItem('hookforge_app_mode', 'live')
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: 'up',
            timestamp: '2026-12-01T10:00:00.000Z',
            checks: { database: { status: 'up' }, redis: { status: 'up', latencyMs: 4 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      ) as typeof fetch

      render(
        <MemoryRouter>
          <AppProvider>
            <RedisMonitoringPage />
          </AppProvider>
        </MemoryRouter>
      )

      await waitFor(() => {
        expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0)
        expect(
          screen.getByText(/Live cache hit\/miss counters require a Phase 6 backend telemetry endpoint/i)
        ).toBeDefined()
      })
      expect(screen.queryByText('0.0%')).toBeNull()
    })
  })

  describe('Task 5.5: Local Timezone Calendar Date Filtering', () => {
    it('anchors YYYY-MM-DD dates to local midnight and local end-of-day across month/year boundaries', () => {
      const start = parseLocalDateBoundary('2026-12-31', 'start')!
      const end = parseLocalDateBoundary('2026-12-31', 'end')!

      expect(start.getFullYear()).toBe(2026)
      expect(start.getMonth()).toBe(11)
      expect(start.getDate()).toBe(31)
      expect(start.getHours()).toBe(0)
      expect(start.getMinutes()).toBe(0)
      expect(start.getSeconds()).toBe(0)
      expect(start.getMilliseconds()).toBe(0)

      expect(end.getFullYear()).toBe(2026)
      expect(end.getMonth()).toBe(11)
      expect(end.getDate()).toBe(31)
      expect(end.getHours()).toBe(23)
      expect(end.getMinutes()).toBe(59)
      expect(end.getSeconds()).toBe(59)
      expect(end.getMilliseconds()).toBe(999)

      expect(toLocalDateBoundaryIso('2026-12-31', 'start')).toBe(
        new Date(2026, 11, 31, 0, 0, 0, 0).toISOString()
      )
      expect(toLocalDateBoundaryIso('2026-12-31', 'end')).toBe(
        new Date(2026, 11, 31, 23, 59, 59, 999).toISOString()
      )
    })

    it('rejects calendar rollover dates and validates single-day vs reversed ranges', () => {
      expect(parseLocalDateBoundary('2026-02-30', 'start')).toBeNull()
      expect(isLocalDateRangeInvalid('2026-12-01', '2026-12-01')).toBe(false)
      expect(isLocalDateRangeInvalid('2026-12-31', '2027-01-01')).toBe(false)
      expect(isLocalDateRangeInvalid('2027-01-01', '2026-12-31')).toBe(true)
    })
  })

  describe('Task 5.6: DeliveryDetailDrawer Out-of-Order Request Protection', () => {
    it('discards stale responses when delivery prop changes rapidly', async () => {
      localStorage.setItem('hookforge_app_mode', 'live')

      let resolveSlowAttempt!: (val: Response) => void
      const slowAttemptPromise = new Promise<Response>((resolve) => {
        resolveSlowAttempt = resolve
      })

      globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('del-A/attempts')) {
          return slowAttemptPromise
        }
        if (url.includes('del-B/attempts')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                deliveryId: 'del-B',
                totalAttempts: 1,
                attempts: [
                  {
                    id: 'att-B-1',
                    delivery_id: 'del-B',
                    attempt_no: 1,
                    started_at: '2026-12-01T12:00:00.000Z',
                    status_code: 200,
                    latency_ms: 42,
                    response_body: 'FRESH_DELIVERY_B_OK',
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          )
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status: 'up',
              deliveryId: url.includes('del-B') ? 'del-B' : 'del-A',
              state: 'SUCCEEDED',
              attemptCount: 1,
              logs: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        )
      }) as typeof fetch

      const deliveryA: Delivery = {
        id: 'del-A',
        event_id: 'evt-A',
        endpoint_id: 'ep-1',
        state: 'DEAD',
        seq: 1,
        attempt_count: 1,
        last_status_code: 500,
        next_attempt_at: '2026-12-01T10:05:00.000Z',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z',
      }
      const deliveryB: Delivery = {
        id: 'del-B',
        event_id: 'evt-B',
        endpoint_id: 'ep-1',
        state: 'SUCCEEDED',
        seq: 2,
        attempt_count: 1,
        last_status_code: 200,
        next_attempt_at: '2026-12-01T12:05:00.000Z',
        created_at: '2026-12-01T12:00:00.000Z',
        updated_at: '2026-12-01T12:00:00.000Z',
      }

      const { rerender } = render(
        <MemoryRouter>
          <AppProvider>
            <DeliveryDetailDrawer delivery={deliveryA} isOpen={true} onClose={vi.fn()} />
          </AppProvider>
        </MemoryRouter>
      )

      rerender(
        <MemoryRouter>
          <AppProvider>
            <DeliveryDetailDrawer delivery={deliveryB} isOpen={true} onClose={vi.fn()} />
          </AppProvider>
        </MemoryRouter>
      )

      fireEvent.click(screen.getByRole('button', { name: /Attempt History/i }))

      await waitFor(() => {
        expect(screen.getByText(/42 ms/i)).toBeDefined()
      })

      // Resolve slow delivery A response late; should NOT overwrite delivery B attempts
      await act(async () => {
        resolveSlowAttempt(
          new Response(
            JSON.stringify({
              deliveryId: 'del-A',
              totalAttempts: 1,
              attempts: [
                {
                  id: 'att-A-stale',
                  delivery_id: 'del-A',
                  attempt_no: 1,
                  started_at: '2026-12-01T10:00:00.000Z',
                  status_code: 500,
                  latency_ms: 9999,
                  response_body: 'STALE_DELIVERY_A',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        )
      })

      expect(screen.queryByText(/9\.99|9999 ms/i)).toBeNull()
      expect(screen.getByText(/42 ms/i)).toBeDefined()
    })
  })
})
