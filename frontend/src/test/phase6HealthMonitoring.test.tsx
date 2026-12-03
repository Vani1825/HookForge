// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { apiClient } from '../api/client'
import * as metricsApi from '../api/metrics'
import * as monitoringApi from '../api/monitoring'
import { AppProvider, useApp } from '../context/AppContext'
import { WorkerHealthCard } from '../components/WorkerHealthCard'
import { Sidebar } from '../layouts/Sidebar'
import {
  deriveOverallHealthStatus,
  deriveBackendHealthError,
  normalizeWorkerStatus,
  isDatabaseHealthy,
} from '../utils/healthStatus'

const originalFetch = globalThis.fetch

function HealthProbeHarness() {
  const { backendHealth } = useApp()
  return (
    <div>
      <span data-testid="overall-status">{backendHealth.status}</span>
      <span data-testid="db-status">{backendHealth.checks?.database?.status || 'none'}</span>
      <span data-testid="redis-status">{backendHealth.checks?.redis?.status || 'none'}</span>
      <span data-testid="worker-status">{backendHealth.checks?.worker?.status || 'none'}</span>
      <span data-testid="health-error">{backendHealth.error || 'none'}</span>
    </div>
  )
}

describe('Phase 6 Group 2 (Task 6.5): Health Status Semantics & Monitoring Alignment', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('hookforge_app_mode', 'live')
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

  it('normalizes worker statuses consistently between /health and /metrics/workers', async () => {
    expect(normalizeWorkerStatus('healthy')).toBe('up')
    expect(normalizeWorkerStatus('up')).toBe('up')
    expect(normalizeWorkerStatus('unhealthy')).toBe('degraded')
    expect(normalizeWorkerStatus('degraded')).toBe('degraded')
    expect(normalizeWorkerStatus('stopped')).toBe('down')
    expect(normalizeWorkerStatus('down')).toBe('down')
    expect(normalizeWorkerStatus('unavailable')).toBe('unavailable')
    expect(normalizeWorkerStatus('something-else')).toBe('unknown')

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'healthy',
          isRunning: true,
          activeWorkers: 25,
          currentlyProcessing: 2,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch

    const worker = await metricsApi.fetchWorkerHealth()
    expect(worker.status).toBe('up')
    expect(worker.activeWorkers).toBe(25)
  })

  it('derives up/degraded/down accurately without penalizing disabled Redis', () => {
    expect(
      deriveOverallHealthStatus({
        status: 'up',
        checks: {
          database: { status: 'up' },
          worker: { status: 'up' },
          redis: { status: 'disabled' },
        },
      })
    ).toBe('up')

    expect(
      deriveOverallHealthStatus({
        status: 'up', // Even if an upstream payload reported stale 'up'
        checks: {
          database: { status: 'up' },
          worker: { status: 'up' },
          redis: { status: 'down', error: 'ECONNREFUSED' },
        },
      })
    ).toBe('degraded')

    expect(
      deriveOverallHealthStatus({
        status: 'up',
        checks: {
          database: { status: 'up' },
          worker: { status: 'stopped' },
          redis: { status: 'disabled' },
        },
      })
    ).toBe('degraded')

    expect(
      deriveOverallHealthStatus({
        status: 'down',
        checks: {
          database: { status: 'down', error: 'DB offline' },
          worker: { status: 'down' },
          redis: { status: 'up' },
        },
      })
    ).toBe('down')

    expect(
      deriveBackendHealthError({
        checks: {
          database: { status: 'up' },
          worker: { status: 'stopped' },
        },
      })
    ).toBe('Delivery worker dispatcher is stopped')

    expect(
      isDatabaseHealthy({
        status: 'degraded',
        checks: { database: { status: 'up' } },
      })
    ).toBe(true)
  })

  it('handles degraded Redis and HTTP 503 DB-down health payloads in AppContext while preserving component status', async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 'degraded',
          timestamp: '2026-12-02T08:00:00.000Z',
          checks: {
            database: { status: 'up' },
            worker: { status: 'up', activeWorkers: 50, currentlyProcessing: 1 },
            redis: { status: 'down', error: 'Redis ping timeout' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch

    render(
      <AppProvider>
        <HealthProbeHarness />
      </AppProvider>
    )

    await waitFor(() => {
      expect(screen.getByTestId('overall-status').textContent).toBe('degraded')
      expect(screen.getByTestId('db-status').textContent).toBe('up')
      expect(screen.getByTestId('redis-status').textContent).toBe('down')
      expect(screen.getByTestId('worker-status').textContent).toBe('up')
      expect(screen.getByTestId('health-error').textContent).toBe('Redis ping timeout')
    })

    cleanup()

    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 'down',
          timestamp: '2026-12-02T08:01:00.000Z',
          checks: {
            database: { status: 'down', error: 'ECONNREFUSED postgres:5432' },
            worker: { status: 'down', activeWorkers: 0, currentlyProcessing: 0 },
            redis: { status: 'up', latencyMs: 1 },
          },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch

    render(
      <AppProvider>
        <HealthProbeHarness />
      </AppProvider>
    )

    await waitFor(() => {
      expect(screen.getByTestId('overall-status').textContent).toBe('down')
      expect(screen.getByTestId('db-status').textContent).toBe('down')
      expect(screen.getByTestId('redis-status').textContent).toBe('up')
    })
  })

  it('keeps unavailable Redis cache and rate-limiter telemetry explicitly unavailable', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'up',
          timestamp: '2026-12-02T08:00:00.000Z',
          checks: {
            database: { status: 'up' },
            worker: { status: 'up' },
            redis: { status: 'up', latencyMs: 2 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch

    const overview = await monitoringApi.getRedisMonitoring()
    expect(overview.systemStatus).toBe('up')
    expect(overview.cache.telemetryAvailable).toBe(false)
    expect(overview.cache.hits).toBeNull()
    expect(overview.cache.hitRatio).toBeNull()
    expect(overview.rateLimiting.telemetryAvailable).toBe(false)
    expect(overview.rateLimiting.allowedRequests).toBeNull()
  })

  it('preserves dependency details from the 503 readiness response', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 'down',
      timestamp: '2026-12-02T08:00:00.000Z',
      checks: { database: { status: 'down' }, worker: { status: 'down' }, redis: { status: 'down' } },
    }), { status: 503, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch

    const overview = await monitoringApi.getRedisMonitoring()
    expect(overview.health.status).toBe('down')
    expect(overview.systemStatus).toBe('down')
    expect(overview.cache.telemetryAvailable).toBe(false)
    expect(overview.cache.hits).toBeNull()
    expect(overview.rateLimiting.telemetryAvailable).toBe(false)
  })

  it('renders WorkerHealthCard identically for /metrics/workers and /health status values', () => {
    const { rerender } = render(
      <WorkerHealthCard
        health={{
          status: 'up',
          timestamp: '2026-12-02T08:00:00.000Z',
          checks: {
            database: { status: 'up' },
            worker: { status: 'healthy', activeWorkers: 12, currentlyProcessing: 0 },
          },
        }}
      />
    )
    expect(screen.getByTestId('worker-status-badge').textContent).toContain('Healthy')

    rerender(
      <WorkerHealthCard
        health={{
          status: 'degraded',
          timestamp: '2026-12-02T08:00:00.000Z',
          checks: {
            database: { status: 'up' },
            worker: { status: 'unhealthy', activeWorkers: 12, currentlyProcessing: 1 },
          },
        }}
      />
    )
    expect(screen.getByTestId('worker-status-badge').textContent).toContain('Degraded')
    expect(screen.getByText('Worker Health Degraded')).toBeDefined()

    rerender(
      <WorkerHealthCard
        health={{
          status: 'degraded',
          timestamp: '2026-12-02T08:00:00.000Z',
          checks: {
            database: { status: 'up' },
            worker: { status: 'stopped', activeWorkers: 0, currentlyProcessing: 0 },
          },
        }}
      />
    )
    expect(screen.getByTestId('worker-status-badge').textContent).toContain('Unavailable')
    expect(screen.getByText('Worker Service Unavailable')).toBeDefined()
  })

  it('renders degraded Sidebar system widget accurately when Redis falls back but DB stays connected', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/health')) {
        return new Response(
          JSON.stringify({
            status: 'degraded',
            timestamp: '2026-12-02T08:00:00.000Z',
            checks: {
              database: { status: 'up' },
              worker: { status: 'up', activeWorkers: 50, currentlyProcessing: 0 },
              redis: { status: 'down', error: 'ECONNREFUSED' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ deliveries: [], pagination: { totalRecords: 0 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    render(
      <AppProvider>
        <MemoryRouter>
          <Sidebar isOpen={true} onClose={() => {}} />
        </MemoryRouter>
      </AppProvider>
    )

    await waitFor(() => {
      expect(screen.getByText('Degraded')).toBeDefined()
      expect(screen.getByText('Connected')).toBeDefined()
      expect(screen.getByText('Fallback')).toBeDefined()
      expect(screen.getByText('Active')).toBeDefined()
    })
  })
})
