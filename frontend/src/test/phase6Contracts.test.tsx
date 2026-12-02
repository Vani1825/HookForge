// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { apiClient } from '../api/client'
import * as deliveriesApi from '../api/deliveries'
import * as eventsApi from '../api/events'
import * as endpointsApi from '../api/endpoints'
import * as metricsApi from '../api/metrics'
import { AppProvider } from '../context/AppContext'
import { DeadLettersPage } from '../pages/DeadLettersPage'
import { ReplayPage } from '../pages/ReplayPage'
import { ScheduledDeliveriesPage } from '../pages/ScheduledDeliveriesPage'
import { DeliveryDetailDrawer } from '../components/DeliveryDetailDrawer'
import { EventDetailDrawer } from '../components/EventDetailDrawer'
import type { Delivery, WebhookEvent } from '../types'

const originalFetch = globalThis.fetch

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function makeDeadDelivery(index: number): Delivery {
  return {
    id: `dead-${String(index).padStart(2, '0')}`,
    event_id: `evt-${index}`,
    eventId: `evt-${index}`,
    endpoint_id: 'ep-1',
    endpointId: 'ep-1',
    endpoint_url: 'https://hooks.example.com/target',
    seq: index,
    state: 'DEAD',
    attempt_count: 5,
    attemptCount: 5,
    next_attempt_at: null,
    nextAttemptAt: null,
    last_error: 'HTTP 502 Bad Gateway',
    created_at: '2026-12-02T09:00:00.000Z',
    updated_at: '2026-12-02T09:05:00.000Z',
  }
}

describe('Phase 6 Stage 8: Frontend–Backend Contract Regression Suite', () => {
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

  it('retrieves all 25 dead-letter records in fetchDeadLetterDeliveries without truncating at 20', async () => {
    const all25 = Array.from({ length: 25 }, (_, i) => makeDeadDelivery(i + 1))

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const page = Number(url.searchParams.get('page') || '1')
      if (page === 1) {
        return jsonResponse({
          data: all25.slice(0, 20),
          pagination: {
            page: 1,
            pageSize: 20,
            totalRecords: 25,
            totalPages: 2,
            hasNext: true,
            hasPrev: false,
          },
        })
      }
      return jsonResponse({
        data: all25.slice(20),
        pagination: {
          page: 2,
          pageSize: 20,
          totalRecords: 25,
          totalPages: 2,
          hasNext: false,
          hasPrev: true,
        },
      })
    }) as unknown as typeof fetch

    const result = await deliveriesApi.fetchDeadLetterDeliveries()
    expect(result).toHaveLength(25)
    expect(result[24].id).toBe('dead-25')
    expect(result[24].next_attempt_at).toBeNull()
    expect(result.pagination.totalRecords).toBe(25)
  })

  it('paginates across 25+ dead-letter records in DeadLettersPage and ReplayPage UI', async () => {
    const all25 = Array.from({ length: 25 }, (_, i) => makeDeadDelivery(i + 1))

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = String(input)
      if (urlStr.includes('/health')) {
        return jsonResponse({
          status: 'up',
          timestamp: '2026-12-02T09:00:00.000Z',
          checks: { database: { status: 'up' }, worker: { status: 'up' } },
        })
      }
      if (urlStr.includes('/deliveries')) {
        const url = new URL(urlStr)
        const page = Number(url.searchParams.get('page') || '1')
        const pageSize = Number(url.searchParams.get('pageSize') || '20')
        const start = (page - 1) * pageSize
        const slice = all25.slice(start, start + pageSize)
        return jsonResponse({
          data: slice,
          pagination: {
            page,
            pageSize,
            totalRecords: 25,
            totalPages: 2,
            hasNext: page === 1,
            hasPrev: page === 2,
          },
        })
      }
      return jsonResponse([])
    }) as unknown as typeof fetch

    render(
      <AppProvider>
        <DeadLettersPage />
      </AppProvider>
    )

    await waitFor(() => {
      expect(
        screen.getByText(
          (_, el) => el?.tagName === 'SPAN' && /Showing 1 to 20 of 25 dead letters/i.test(el.textContent || '')
        )
      ).toBeDefined()
    })

    const nextPageBtn = screen.getByRole('button', { name: /Go to next page/i })
    fireEvent.click(nextPageBtn)

    await waitFor(() => {
      expect(
        screen.getByText(
          (_, el) => el?.tagName === 'SPAN' && /Showing 21 to 25 of 25 dead letters/i.test(el.textContent || '')
        )
      ).toBeDefined()
      expect(screen.getByText('Seq #25')).toBeDefined()
    })

    cleanup()

    render(
      <AppProvider>
        <ReplayPage />
      </AppProvider>
    )

    await waitFor(() => {
      expect(screen.getByText(/Replayable Deliveries \(25\)/i)).toBeDefined()
      expect(
        screen.getByText(
          (_, el) => el?.tagName === 'SPAN' && /Showing 1 to 20 of 25 dead letters/i.test(el.textContent || '')
        )
      ).toBeDefined()
    })
  })

  it('forwards single and combined scheduled delivery filters (endpointId, search, from, to)', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: [],
        pagination: { page: 1, pageSize: 20, totalRecords: 0, totalPages: 0, hasNext: false, hasPrev: false },
      })
    )
    globalThis.fetch = fetchSpy

    await deliveriesApi.fetchScheduledDeliveries({ endpointId: 'ep-abc' })
    await deliveriesApi.fetchScheduledDeliveries({
      endpointId: 'ep-abc',
      search: 'billing',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-10T23:59:59.999Z',
      page: 2,
      pageSize: 10,
    })

    const firstUrl = new URL(String(fetchSpy.mock.calls[0][0]))
    expect(firstUrl.pathname).toBe('/deliveries/scheduled')
    expect(firstUrl.searchParams.get('endpoint_id')).toBe('ep-abc')

    const combinedUrl = new URL(String(fetchSpy.mock.calls[1][0]))
    expect(combinedUrl.searchParams.get('endpoint_id')).toBe('ep-abc')
    expect(combinedUrl.searchParams.get('q')).toBe('billing')
    expect(combinedUrl.searchParams.get('created_after')).toBe('2026-12-01T00:00:00.000Z')
    expect(combinedUrl.searchParams.get('created_before')).toBe('2026-12-10T23:59:59.999Z')
    expect(combinedUrl.searchParams.get('page')).toBe('2')
    expect(combinedUrl.searchParams.get('pageSize')).toBe('10')

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/endpoints')) {
        return jsonResponse([{ id: 'ep-abc', url: 'https://hooks.example.com/sched', active: true }])
      }
      if (url.includes('/deliveries/scheduled')) {
        return jsonResponse({
          data: [],
          pagination: { page: 1, pageSize: 20, totalRecords: 0, totalPages: 0, hasNext: false, hasPrev: false },
        })
      }
      return jsonResponse({ status: 'up', checks: { database: { status: 'up' }, worker: { status: 'up' } } })
    }) as unknown as typeof fetch

    render(
      <AppProvider>
        <ScheduledDeliveriesPage />
      </AppProvider>
    )

    await waitFor(() => {
      expect(screen.getByLabelText('Filter scheduled deliveries from date')).toBeDefined()
      expect(screen.getByLabelText('Filter scheduled deliveries to date')).toBeDefined()
    })
  })

  it('consumes backend GET /deliveries/:id/logs and attempt history cleanly without synthesizing duplicate logs', async () => {
    const logsSpy = vi.fn(async () =>
      jsonResponse({
        deliveryId: 'del-logs-1',
        state: 'DEAD',
        attemptCount: 2,
        diagnostics: {
          category: 'SERVER_ERROR_5XX',
          recommendation: 'Inspect receiver service health.',
        },
        attempts: [
          {
            id: 'a-1',
            attemptNo: 1,
            startedAt: '2026-12-02T09:00:01.000Z',
            statusCode: 503,
            latencyMs: 120,
            error: 'Service Unavailable',
          },
        ],
        logs: [
          {
            timestamp: '2026-12-02T09:00:00.000Z',
            level: 'INFO',
            event: 'DELIVERY_CREATED',
            message: 'Delivery created from backend log builder',
          },
          {
            timestamp: '2026-12-02T09:00:01.000Z',
            level: 'ERROR',
            event: 'DISPATCH_ATTEMPT_FAILED',
            message: 'Attempt #1 failed with HTTP 503 (120ms)',
            attemptNumber: 1,
            statusCode: 503,
            latencyMs: 120,
          },
        ],
      })
    )

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/logs')) return logsSpy()
      if (url.includes('/attempts')) {
        return jsonResponse({ deliveryId: 'del-logs-1', totalAttempts: 1, attempts: [] })
      }
      return jsonResponse({ status: 'up', checks: { database: { status: 'up' }, worker: { status: 'up' } } })
    }) as unknown as typeof fetch

    const res = await deliveriesApi.fetchDeliveryLogs('del-logs-1')
    expect(res.attemptCount).toBe(2)
    expect(res.logs).toHaveLength(2)
    expect(res.diagnostics?.category).toBe('SERVER_ERROR_5XX')

    render(
      <AppProvider>
        <DeliveryDetailDrawer
          delivery={makeDeadDelivery(1)}
          isOpen={true}
          onClose={() => {}}
        />
      </AppProvider>
    )

    fireEvent.click(screen.getByText('Detailed Logs'))

    await waitFor(() => {
      expect(screen.getByText('Delivery created from backend log builder')).toBeDefined()
    })
  })

  it('extracts event_type across variants, preserves neutral fallback in EventDetailDrawer, and aligns endpoint/ingest/metrics contracts', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: 'evt-1',
              tenantId: 't-1',
              idempotencyKey: 'ik-1',
              payload: { event_type: 'invoice.paid', amount: 50 },
              createdAt: '2026-12-02T09:00:00.000Z',
            },
            {
              id: 'evt-2',
              tenantId: 't-1',
              idempotencyKey: 'ik-2',
              payload: { orderId: 77 },
              createdAt: '2026-12-02T09:01:00.000Z',
            },
          ],
          pagination: { page: 1, pageSize: 20, totalRecords: 2, totalPages: 1, hasNext: false, hasPrev: false },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'evt-new',
          eventId: 'evt-new',
          idempotencyKey: 'ik-new',
          createdAt: '2026-12-02T09:02:00.000Z',
          deliveriesEnqueued: 1,
          duplicate: false,
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'ep-1',
          url: 'https://hooks.example.com/orders',
          secret: 'whsec_created',
          active: true,
          rateLimitRps: 20,
          circuitState: 'CLOSED',
          consecutiveFailures: 0,
          nextSeq: 1,
          secretRotatedAt: null,
          previousSecretExpiresAt: null,
          createdAt: '2026-12-02T09:00:00.000Z',
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'ep-1',
          url: 'https://hooks.example.com/orders',
          secret: 'whsec_rotated',
          gracePeriodSeconds: 3600,
          secretRotatedAt: '2026-12-02T10:00:00.000Z',
          previousSecretExpiresAt: '2026-12-02T11:00:00.000Z',
        })
      )
      .mockResolvedValueOnce(
        jsonResponse([
          { name: 'Succeeded', value: 10, color: '#10b981' },
          { name: 'Retrying', value: 1, color: '#f59e0b' },
          { name: 'Dead Letter', value: 2, color: '#ef4444' },
          { name: 'In Flight', value: 0, color: '#6366f1' },
          { name: 'Pending', value: 3, color: '#3b82f6' },
        ])
      ) as unknown as typeof fetch

    const events = await eventsApi.fetchEvents()
    expect(events[0].event_type).toBe('invoice.paid')
    expect(events[0].eventType).toBe('invoice.paid')
    expect(events[1].event_type).toBeNull()

    const ingest = await eventsApi.ingestEvent({
      idempotency_key: 'ik-new',
      payload: { event_type: 'test.sent' },
    })
    expect(ingest.id).toBe('evt-new')
    expect(ingest.idempotencyKey).toBe('ik-new')
    expect(ingest.createdAt).toBe('2026-12-02T09:02:00.000Z')

    const createdEp = await endpointsApi.createEndpoint({
      url: 'https://hooks.example.com/orders',
      rateLimitRps: 20,
    })
    expect(createdEp.secret).toBe('whsec_created')
    expect(createdEp.secretRotatedAt).toBeNull()
    expect(createdEp.previousSecretExpiresAt).toBeNull()

    const rotated = await endpointsApi.rotateEndpointSecret('ep-1', 3600)
    expect(rotated.secret).toBe('whsec_rotated')
    expect(rotated.secretRotatedAt).toBe('2026-12-02T10:00:00.000Z')
    expect(rotated.previousSecretExpiresAt).toBe('2026-12-02T11:00:00.000Z')

    const dist = await metricsApi.fetchStatusDistribution()
    expect(dist.map((d) => d.name)).toEqual([
      'Succeeded',
      'Retrying',
      'Dead Letter',
      'In Flight',
      'Pending',
    ])

    const eventWithoutType: WebhookEvent = events[1]
    render(
      <EventDetailDrawer
        event={eventWithoutType}
        deliveries={[]}
        isOpen={true}
        onClose={() => {}}
      />
    )
    expect(screen.getByText('Unspecified')).toBeDefined()
    expect(screen.queryByText('custom.event')).toBeNull()
  })
})
