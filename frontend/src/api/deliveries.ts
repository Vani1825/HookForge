import { apiClient } from './client'
import {
  buildPaginatedList,
  createPaginatedList,
  type PaginatedList,
} from './pagination'
import type {
  Delivery,
  DeliveryAttempt,
  DeliveryAttemptsResponse,
  DeliveryLogsResponse,
  DeliveryLogEntry,
  DeliveryDiagnostics,
  ScheduleDeliveryInput,
  BulkReplayResult,
  ResendDeliveryOptions,
  ResendDeliveryResult,
  WebhookEvent,
} from '../types'

export type { ScheduleDeliveryInput, BulkReplayResult, ResendDeliveryOptions, ResendDeliveryResult }

export interface DeliveryQueryParams {
  state?: string
  endpoint_id?: string
  endpointId?: string
  event_id?: string
  eventId?: string
  event_type?: string
  eventType?: string
  page?: number
  pageSize?: number
  limit?: number
  offset?: number
  created_after?: string
  created_before?: string
  from?: string
  to?: string
  startDate?: string
  endDate?: string
  status_code?: number | string
  statusCode?: number | string
  attempt_count?: number
  attempts?: number
  min_attempts?: number
  minAttempts?: number
  max_attempts?: number
  maxAttempts?: number
  q?: string
  search?: string
  sortBy?: string
  sortOrder?: 'ASC' | 'DESC' | 'asc' | 'desc'
}

export interface DeadLetterFetchOptions {
  page?: number
  pageSize?: number
  limit?: number
  offset?: number
  q?: string
  search?: string
  endpoint_id?: string
  endpointId?: string
  sortBy?: string
  sortOrder?: 'ASC' | 'DESC' | 'asc' | 'desc'
  maxPages?: number
}

export { createPaginatedList, type PaginatedList }

type JsonRecord = Record<string, unknown>

const DEFAULT_DEAD_LETTER_PAGE_SIZE = 100
const DEFAULT_DEAD_LETTER_MAX_PAGES = 10

function buildCommonDeliveryParams(
  params?: DeliveryQueryParams
): Record<string, string | number | boolean> {
  const queryParams: Record<string, string | number | boolean> = {}
  if (!params) return queryParams

  const endpointId = params.endpoint_id || params.endpointId
  if (endpointId) queryParams.endpoint_id = endpointId

  const eventId = params.event_id || params.eventId
  if (eventId) queryParams.event_id = eventId

  const eventType = params.event_type || params.eventType
  if (eventType) queryParams.event_type = eventType

  if (params.page !== undefined) queryParams.page = params.page
  if (params.pageSize !== undefined) queryParams.pageSize = params.pageSize
  if (params.limit !== undefined) queryParams.limit = params.limit
  if (params.offset !== undefined) queryParams.offset = params.offset

  const after = params.created_after || params.from || params.startDate
  if (after) queryParams.created_after = after

  const before = params.created_before || params.to || params.endDate
  if (before) queryParams.created_before = before

  const statusCode = params.status_code !== undefined ? params.status_code : params.statusCode
  if (statusCode !== undefined && statusCode !== '' && statusCode !== null) {
    queryParams.status_code = statusCode
  }

  const attemptCount = params.attempt_count !== undefined ? params.attempt_count : params.attempts
  if (attemptCount !== undefined && attemptCount !== null) {
    queryParams.attempt_count = attemptCount
  }

  const minAttempts = params.min_attempts !== undefined ? params.min_attempts : params.minAttempts
  if (minAttempts !== undefined && minAttempts !== null) {
    queryParams.min_attempts = minAttempts
  }

  const maxAttempts = params.max_attempts !== undefined ? params.max_attempts : params.maxAttempts
  if (maxAttempts !== undefined && maxAttempts !== null) {
    queryParams.max_attempts = maxAttempts
  }

  const query = params.q || params.search
  if (query) queryParams.q = query

  if (params.sortBy) queryParams.sortBy = params.sortBy
  if (params.sortOrder) queryParams.sortOrder = params.sortOrder

  return queryParams
}

function normalizeDiagnostics(rawDiag: unknown): DeliveryDiagnostics | undefined {
  if (!rawDiag || typeof rawDiag !== 'object') return undefined
  const rec = rawDiag as JsonRecord
  const category = String(rec.category || rec.failureCategory || rec.failure_category || 'UNKNOWN')
  return {
    category,
    failureCategory: rec.failureCategory
      ? String(rec.failureCategory)
      : rec.failure_category
        ? String(rec.failure_category)
        : category,
    lastError:
      rec.lastError !== undefined
        ? (rec.lastError as string | null)
        : (rec.last_error as string | null | undefined),
    recommendation: String(rec.recommendation || ''),
  }
}

export function normalizeAttempt(raw: unknown): DeliveryAttempt {
  if (!raw || typeof raw !== 'object') {
    return raw as DeliveryAttempt
  }
  const a = raw as JsonRecord
  const attemptNo = Number(a.attempt_no ?? a.attemptNo ?? a.attemptNumber ?? 1)
  const startedAt = String(
    a.started_at || a.startedAt || a.attemptedAt || a.createdAt || new Date().toISOString()
  )
  const statusCode =
    a.status_code !== undefined
      ? (a.status_code as number | null)
      : a.statusCode !== undefined
        ? (a.statusCode as number | null)
        : null
  const latencyMs = Number(a.latency_ms ?? a.latencyMs ?? a.durationMs ?? 0)
  const errorMsg =
    a.error !== undefined
      ? (a.error as string | null)
      : (a.errorMessage as string | null | undefined) ?? null
  const respBody =
    a.response_body !== undefined
      ? (a.response_body as string | null)
      : (a.responseBody as string | null | undefined) ?? null
  const respHeaders = (a.response_headers || a.responseHeaders || null) as Record<string, string> | null
  const reqHeaders = (a.request_headers || a.requestHeaders || null) as Record<string, string> | null

  return {
    id: (a.id as string | number) ?? attemptNo,
    delivery_id: String(a.delivery_id || a.deliveryId || ''),
    attempt_no: attemptNo,
    attemptNumber: attemptNo,
    started_at: startedAt,
    attemptedAt: startedAt,
    status_code: statusCode,
    statusCode,
    latency_ms: latencyMs,
    latencyMs,
    error: errorMsg,
    errorMessage: errorMsg,
    response_body: respBody,
    responseBody: respBody,
    response_headers: respHeaders,
    responseHeaders: respHeaders,
    request_headers: reqHeaders,
    requestHeaders: reqHeaders,
  }
}

function normalizeDelivery(raw: unknown): Delivery {
  if (!raw || typeof raw !== 'object') {
    return raw as Delivery
  }
  const d = raw as JsonRecord
  const eventId = String(d.event_id || d.eventId || '')
  const endpointId = String(d.endpoint_id || d.endpointId || '')
  const endpointUrl = (d.endpoint_url || d.endpointUrl) as string | undefined
  const lastStatusCode =
    d.last_status_code !== undefined
      ? (d.last_status_code as number | null)
      : d.lastStatusCode !== undefined
        ? (d.lastStatusCode as number | null)
        : null
  const attemptCount = Number(d.attempt_count ?? d.attemptCount ?? 0)
  const nextAttemptAt = (d.next_attempt_at ?? d.nextAttemptAt ?? null) as string | null
  const lastError =
    d.last_error !== undefined
      ? (d.last_error as string | null)
      : d.lastError !== undefined
        ? (d.lastError as string | null)
        : null
  const createdAt = String(d.created_at || d.createdAt || '')
  const updatedAt = String(d.updated_at || d.updatedAt || createdAt)
  const scheduledAt = (d.scheduled_at ?? d.scheduledAt ?? null) as string | null

  return {
    ...(d as unknown as Delivery),
    event_id: eventId,
    eventId,
    endpoint_id: endpointId,
    endpointId,
    endpoint_url: endpointUrl,
    endpointUrl,
    last_status_code: lastStatusCode,
    lastStatusCode,
    attempt_count: attemptCount,
    attemptCount,
    next_attempt_at: nextAttemptAt,
    nextAttemptAt,
    last_error: lastError,
    lastError,
    created_at: createdAt,
    createdAt,
    updated_at: updatedAt,
    updatedAt,
    scheduled_at: scheduledAt,
    scheduledAt,
    attempts: Array.isArray(d.attempts) ? d.attempts.map(normalizeAttempt) : [],
    diagnostics: normalizeDiagnostics(d.diagnostics),
    retry: (d.retry as Delivery['retry']) || undefined,
    lifecycle: (d.lifecycle as Delivery['lifecycle']) || undefined,
    request: (d.request as Delivery['request']) || undefined,
  }
}

export async function fetchDeliveries(params?: DeliveryQueryParams): Promise<PaginatedList<Delivery>> {
  const queryParams = buildCommonDeliveryParams(params)
  queryParams.state = params?.state || 'ALL'

  const res = await apiClient.get<unknown>('/deliveries', {
    params: queryParams,
  })

  return buildPaginatedList(res, normalizeDelivery, params)
}

export async function fetchDeliveryById(id: string): Promise<Delivery> {
  const res = await apiClient.get<unknown>(`/deliveries/${id}`)
  const delivery = normalizeDelivery(res)

  if (delivery.event_id && !delivery.event) {
    try {
      const eventRes = await apiClient.get<JsonRecord>(`/events/${delivery.event_id}`)
      if (eventRes && typeof eventRes === 'object') {
        const rawPayload = eventRes.payload as WebhookEvent['payload']
        const payloadType =
          rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
            ? (rawPayload.event_type ?? rawPayload.eventType ?? rawPayload.type)
            : undefined
        const extractedEventType =
          (eventRes.event_type as string | undefined) ||
          (eventRes.eventType as string | undefined) ||
          (typeof payloadType === 'string' ? payloadType : undefined)
        delivery.event = {
          id: String(eventRes.id || delivery.event_id),
          tenant_id: String(eventRes.tenant_id || eventRes.tenantId || ''),
          payload: rawPayload,
          idempotency_key: String(eventRes.idempotency_key || eventRes.idempotencyKey || ''),
          created_at: String(eventRes.created_at || eventRes.createdAt || ''),
          event_type: extractedEventType,
          eventType: extractedEventType,
        }
      }
    } catch {
      // Graceful fallback if event endpoint is unavailable or returns error
    }
  }

  return delivery
}

export async function fetchDeliveryAttempts(id: string): Promise<DeliveryAttemptsResponse> {
  const res = await apiClient.get<unknown>(`/deliveries/${id}/attempts`)
  if (Array.isArray(res)) {
    const attempts = res.map(normalizeAttempt)
    return {
      deliveryId: id,
      totalAttempts: attempts.length,
      attempts,
    }
  }
  const obj = (res && typeof res === 'object' ? res : {}) as JsonRecord
  const rawAttempts = Array.isArray(obj.attempts) ? obj.attempts : []
  const normalizedAttempts = rawAttempts.map(normalizeAttempt)
  return {
    deliveryId: String(obj.deliveryId || obj.delivery_id || id),
    totalAttempts:
      obj.totalAttempts !== undefined
        ? Number(obj.totalAttempts)
        : obj.total_attempts !== undefined
          ? Number(obj.total_attempts)
          : normalizedAttempts.length,
    attempts: normalizedAttempts,
  }
}

export async function fetchDeliveryLogs(id: string): Promise<DeliveryLogsResponse> {
  const res = await apiClient.get<JsonRecord>(`/deliveries/${id}/logs`)
  const normalizedDiagnostics = normalizeDiagnostics(res?.diagnostics)
  const rawAttempts = Array.isArray(res?.attempts) ? res.attempts.map(normalizeAttempt) : []
  const rawLogs = Array.isArray(res?.logs) ? (res.logs as DeliveryLogEntry[]) : []
  const attemptCountRaw = res?.attemptCount ?? res?.attempt_count ?? rawAttempts.length

  return {
    deliveryId: typeof res?.deliveryId === 'string'
      ? res.deliveryId
      : typeof res?.delivery_id === 'string'
        ? res.delivery_id
        : id,
    state: typeof res?.state === 'string' ? res.state : 'UNKNOWN',
    attemptCount: Number(attemptCountRaw) || 0,
    diagnostics: normalizedDiagnostics,
    logs: rawLogs,
    attempts: rawAttempts,
  }
}

export async function fetchDeliveriesByEvent(eventId: string): Promise<Delivery[]> {
  const res = await apiClient.get<Delivery[] | { deliveries?: Delivery[]; data?: Delivery[] }>(
    `/events/${eventId}/deliveries`
  )
  let rawList: unknown[] = []
  if (Array.isArray(res)) {
    rawList = res
  } else if (res && typeof res === 'object') {
    if (Array.isArray(res.data)) {
      rawList = res.data
    } else if (Array.isArray(res.deliveries)) {
      rawList = res.deliveries
    }
  }
  return rawList.map(normalizeDelivery)
}

/**
 * Retrieve dead-lettered deliveries with either explicit server pagination or a
 * bounded multi-page sweep (default pageSize=100, capped at maxPages=10) so callers
 * do not silently truncate at backend default pageSize=20.
 */
export async function fetchDeadLetterDeliveries(
  options?: DeadLetterFetchOptions
): Promise<PaginatedList<Delivery>> {
  const hasExplicitPagination =
    options?.page !== undefined ||
    options?.pageSize !== undefined ||
    options?.limit !== undefined ||
    options?.offset !== undefined

  if (hasExplicitPagination) {
    return fetchDeliveries({
      ...options,
      state: 'DEAD',
    })
  }

  const maxPages = Math.min(20, Math.max(1, options?.maxPages ?? DEFAULT_DEAD_LETTER_MAX_PAGES))
  const firstPage = await fetchDeliveries({
    ...options,
    state: 'DEAD',
    page: 1,
    pageSize: DEFAULT_DEAD_LETTER_PAGE_SIZE,
  })

  if (!firstPage.pagination.hasNext || maxPages === 1) {
    return firstPage
  }

  const aggregated = [...firstPage]
  const seenIds = new Set(aggregated.map((item) => item.id))
  let current = firstPage
  let currentPage = current.pagination.page || 1

  while (current.pagination.hasNext && current.length > 0 && currentPage < maxPages) {
    currentPage += 1
    current = await fetchDeliveries({
      ...options,
      state: 'DEAD',
      page: currentPage,
      pageSize: current.pagination.pageSize || DEFAULT_DEAD_LETTER_PAGE_SIZE,
    })

    for (const item of current) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id)
        aggregated.push(item)
      }
    }
  }

  const totalRecords = Math.max(firstPage.pagination.totalRecords || 0, aggregated.length)
  return createPaginatedList(aggregated, {
    page: 1,
    pageSize: aggregated.length || firstPage.pagination.pageSize,
    totalRecords,
    totalPages: 1,
    hasNext: aggregated.length < totalRecords,
    hasPrev: false,
  })
}

export async function replayDelivery(
  id: string
): Promise<{ success: boolean; message: string; delivery?: Delivery }> {
  const res = await apiClient.post<JsonRecord>(`/deliveries/${id}/replay`)
  if (res && typeof res === 'object') {
    const rawDelivery = res.delivery || (res.id ? res : undefined)
    return {
      success: res.success !== undefined ? Boolean(res.success) : true,
      message: typeof res.message === 'string' ? res.message : 'Delivery replayed successfully',
      delivery: rawDelivery ? normalizeDelivery(rawDelivery) : undefined,
    }
  }
  return {
    success: true,
    message: 'Delivery replayed successfully',
  }
}

export async function resendDelivery(
  id: string,
  options?: ResendDeliveryOptions
): Promise<ResendDeliveryResult> {
  const body = {
    immediate: options?.immediate ?? false,
  }
  const res = await apiClient.post<JsonRecord>(`/deliveries/${id}/resend`, body)
  if (res && typeof res === 'object') {
    const rawDelivery = res.delivery || (res.id ? res : undefined)
    const rawAttempt = res.attempt || undefined
    return {
      success: res.success !== undefined ? Boolean(res.success) : true,
      message:
        typeof res.message === 'string'
          ? res.message
          : body.immediate
            ? 'Delivery resent immediately'
            : 'Delivery queued for resend',
      delivery: rawDelivery ? normalizeDelivery(rawDelivery) : undefined,
      attempt: rawAttempt ? normalizeAttempt(rawAttempt) : undefined,
      blocked: typeof res.blocked === 'string' ? res.blocked : undefined,
    }
  }
  return {
    success: true,
    message: body.immediate ? 'Delivery resent immediately' : 'Delivery queued for resend',
  }
}

export async function scheduleDelivery(data: ScheduleDeliveryInput): Promise<Delivery> {
  const body = {
    endpointId: data.endpointId || data.endpoint_id,
    scheduledAt: data.scheduledAt || data.scheduled_at,
    payload: data.payload,
    eventId: data.eventId || data.event_id,
    idempotencyKey: data.idempotencyKey || data.idempotency_key,
  }
  const res = await apiClient.post<JsonRecord>('/deliveries/schedule', body)
  const rawDelivery = res?.delivery || (res?.id ? res : res?.data ? res.data : res)
  return normalizeDelivery(rawDelivery)
}

export async function fetchScheduledDeliveries(params?: DeliveryQueryParams): Promise<PaginatedList<Delivery>> {
  const queryParams = buildCommonDeliveryParams(params)

  const res = await apiClient.get<unknown>('/deliveries/scheduled', {
    params: queryParams,
  })

  return buildPaginatedList(res, normalizeDelivery, params)
}

export async function fetchScheduledDeliveryById(id: string): Promise<Delivery> {
  const res = await apiClient.get<JsonRecord>(`/deliveries/scheduled/${id}`)
  const rawDelivery = res?.delivery || (res?.id ? res : res)
  return normalizeDelivery(rawDelivery)
}

export async function cancelScheduledDelivery(
  id: string
): Promise<{ success: boolean; message: string; delivery?: Delivery }> {
  const res = await apiClient.post<JsonRecord>(`/deliveries/${id}/cancel`)
  const rawDelivery = res?.delivery || (res?.id ? res : undefined)
  return {
    success: res?.success !== undefined ? Boolean(res.success) : true,
    message:
      typeof res?.message === 'string' ? res.message : 'Scheduled delivery cancelled successfully',
    delivery: rawDelivery ? normalizeDelivery(rawDelivery) : undefined,
  }
}

export async function bulkReplayDeliveries(deliveryIds: string[]): Promise<BulkReplayResult> {
  const res = await apiClient.post<JsonRecord>('/deliveries/bulk-replay', {
    deliveryIds,
  })

  const rawSuccessful = Array.isArray(res?.successful)
    ? res.successful
    : Array.isArray(res?.replayed)
      ? res.replayed
      : []

  const successful = rawSuccessful.map(normalizeDelivery)
  const ineligible = Array.isArray(res?.ineligible)
    ? (res.ineligible as BulkReplayResult['ineligible'])
    : []
  const rejected = Array.isArray(res?.rejected)
    ? (res.rejected as BulkReplayResult['rejected'])
    : []

  const summary =
    (res?.summary as BulkReplayResult['summary'] | undefined) || {
      total: typeof res?.total === 'number' ? res.total : deliveryIds.length,
      successfulCount: successful.length,
      replayedCount: successful.length,
      ineligibleCount: ineligible.length,
      rejectedCount: rejected.length,
    }

  return {
    success: res?.success !== undefined ? Boolean(res.success) : true,
    message: typeof res?.message === 'string' ? res.message : 'Bulk replay completed',
    total: typeof res?.total === 'number' ? res.total : deliveryIds.length,
    successful,
    replayed: successful,
    ineligible,
    rejected,
    summary,
  }
}
