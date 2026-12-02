import { apiClient } from './client'
import type { WebhookEvent, IngestResult } from '../types'
import { buildPaginatedList, type PaginatedList } from './pagination'

export interface IngestEventInput {
  idempotency_key: string
  payload: Record<string, unknown>
  event_type?: string
}

type JsonRecord = Record<string, unknown>

function extractEventTypeFromPayload(payload: unknown): string | undefined {
  let parsed = payload
  if (typeof payload === 'string') {
    try {
      parsed = JSON.parse(payload)
    } catch {
      return undefined
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined
  }
  const rec = parsed as JsonRecord
  const candidate = rec.event_type ?? rec.eventType ?? rec.type ?? rec.event
  if (typeof candidate !== 'string') return undefined
  const trimmed = candidate.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function normalizeEvent(raw: unknown): WebhookEvent {
  if (!raw || typeof raw !== 'object') {
    return raw as WebhookEvent
  }
  const e = raw as JsonRecord
  const payload = e.payload as WebhookEvent['payload']
  const rawType = e.event_type ?? e.eventType
  const eventType =
    typeof rawType === 'string' && rawType.trim().length > 0
      ? rawType.trim()
      : extractEventTypeFromPayload(payload)

  const tenantId = String(e.tenant_id || e.tenantId || '')
  const idempotencyKey = String(e.idempotency_key || e.idempotencyKey || '')
  const createdAt = String(e.created_at || e.createdAt || '')

  return {
    ...(e as unknown as WebhookEvent),
    id: String(e.id || ''),
    tenant_id: tenantId,
    tenantId,
    idempotency_key: idempotencyKey,
    idempotencyKey,
    created_at: createdAt,
    createdAt,
    event_type: eventType ?? null,
    eventType: eventType ?? null,
    payload,
  }
}

export interface EventQueryParams {
  page?: number
  pageSize?: number
  limit?: number
  offset?: number
  idempotency_key?: string
  created_after?: string
  created_before?: string
  q?: string
  search?: string
}

export async function fetchEvents(params?: EventQueryParams): Promise<PaginatedList<WebhookEvent>> {
  const queryParams: Record<string, string | number | boolean | undefined | null> = {}
  if (params) {
    if (params.page !== undefined) queryParams.page = params.page
    if (params.pageSize !== undefined) queryParams.pageSize = params.pageSize
    if (params.limit !== undefined) queryParams.limit = params.limit
    if (params.offset !== undefined) queryParams.offset = params.offset
    if (params.idempotency_key) queryParams.idempotency_key = params.idempotency_key
    if (params.created_after) queryParams.created_after = params.created_after
    if (params.created_before) queryParams.created_before = params.created_before
    const queryText = params.q || params.search
    if (queryText) queryParams.q = queryText
  }

  const res = await apiClient.get<unknown>('/events', { params: queryParams })
  return buildPaginatedList(res, normalizeEvent, params)
}

export async function fetchEventById(id: string): Promise<WebhookEvent> {
  const res = await apiClient.get<unknown>(`/events/${id}`)
  return normalizeEvent(res)
}

export async function ingestEvent(input: IngestEventInput): Promise<IngestResult> {
  const res = await apiClient.post<JsonRecord>('/events', input.payload, {
    headers: {
      'Idempotency-Key': input.idempotency_key,
    },
  })
  const resolvedId =
    typeof res?.eventId === 'string'
      ? res.eventId
      : typeof res?.id === 'string'
        ? res.id
        : undefined
  return {
    duplicate: Boolean(res?.duplicate),
    deliveriesEnqueued: typeof res?.deliveriesEnqueued === 'number' ? res.deliveriesEnqueued : 0,
    eventId: resolvedId,
    id: typeof res?.id === 'string' ? res.id : resolvedId,
    idempotencyKey:
      typeof res?.idempotencyKey === 'string'
        ? res.idempotencyKey
        : typeof res?.idempotency_key === 'string'
          ? res.idempotency_key
          : undefined,
    createdAt:
      typeof res?.createdAt === 'string'
        ? res.createdAt
        : typeof res?.created_at === 'string'
          ? res.created_at
          : undefined,
  }
}
