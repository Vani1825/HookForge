import { apiClient } from './client'
import { extractRetryPolicy, applyRetryPolicyPayload } from '../utils/retryPolicy'
import type {
  Endpoint,
  EndpointSecretRotationResult,
  EndpointTestInput,
  EndpointTestResult,
  EndpointTestResponseData,
  RetryStrategy,
  RetryPolicy,
  CircuitState,
} from '../types'

export type { EndpointTestInput, EndpointTestResult, EndpointTestResponseData, EndpointSecretRotationResult }

export interface CreateEndpointInput {
  url: string
  templateId?: string
  template_id?: string
  rate_limit_rps?: number
  rateLimitRps?: number
  retryStrategy?: RetryStrategy
  retry_strategy?: RetryStrategy
  retryMaxAttempts?: number
  retry_max_attempts?: number
  retryBaseDelayMs?: number
  retry_base_delay_ms?: number
  retryDelayMs?: number
  retry_delay_ms?: number
  retryMaxDelayMs?: number
  retry_max_delay_ms?: number
  retryBackoffMultiplier?: number
  retry_backoff_multiplier?: number
  retryPolicy?: Partial<RetryPolicy>
  retry_policy?: Partial<RetryPolicy>
}

export interface UpdateEndpointInput {
  url?: string
  rate_limit_rps?: number
  rateLimitRps?: number
  active?: boolean
  retryStrategy?: RetryStrategy
  retry_strategy?: RetryStrategy
  retryMaxAttempts?: number
  retry_max_attempts?: number
  retryBaseDelayMs?: number
  retry_base_delay_ms?: number
  retryDelayMs?: number
  retry_delay_ms?: number
  retryMaxDelayMs?: number
  retry_max_delay_ms?: number
  retryBackoffMultiplier?: number
  retry_backoff_multiplier?: number
  retryPolicy?: Partial<RetryPolicy>
  retry_policy?: Partial<RetryPolicy>
}

type JsonRecord = Record<string, unknown>

export function normalizeEndpoint(raw: unknown): Endpoint {
  if (!raw || typeof raw !== 'object') {
    return raw as Endpoint
  }
  const ep = raw as JsonRecord
  const circuit = String(ep.circuit_state || ep.circuitState || 'CLOSED') as CircuitState
  const {
    retryStrategy,
    retryMaxAttempts,
    retryBaseDelayMs,
    retryMaxDelayMs,
    retryBackoffMultiplier,
    retryPolicy,
  } = extractRetryPolicy(ep)

  const rateLimitRps = Number(ep.rate_limit_rps ?? ep.rateLimitRps ?? 10)
  const consecutiveFailures = Number(ep.consecutive_failures ?? ep.consecutiveFailures ?? 0)
  const nextSeq = Number(ep.next_seq ?? ep.nextSeq ?? 1)
  const createdAt = String(ep.created_at || ep.createdAt || '')
  const tenantId = (ep.tenant_id ?? ep.tenantId) as string | undefined
  const secretRotatedAt = (ep.secretRotatedAt ?? ep.secret_rotated_at ?? null) as string | null
  const previousSecretExpiresAt = (ep.previousSecretExpiresAt ??
    ep.previous_secret_expires_at ??
    null) as string | null

  return {
    ...(ep as unknown as Endpoint),
    ...(tenantId !== undefined ? { tenant_id: tenantId, tenantId } : {}),
    rate_limit_rps: rateLimitRps,
    rateLimitRps,
    circuit_state: circuit,
    circuitState: circuit,
    consecutive_failures: consecutiveFailures,
    consecutiveFailures,
    created_at: createdAt,
    createdAt,
    next_seq: nextSeq,
    nextSeq,
    secretRotatedAt,
    secret_rotated_at: secretRotatedAt,
    previousSecretExpiresAt,
    previous_secret_expires_at: previousSecretExpiresAt,
    retry_strategy: retryStrategy,
    retryStrategy,
    retry_max_attempts: retryMaxAttempts,
    retryMaxAttempts,
    retry_base_delay_ms: retryBaseDelayMs,
    retryBaseDelayMs,
    retry_max_delay_ms: retryMaxDelayMs,
    retryMaxDelayMs,
    retry_backoff_multiplier: retryBackoffMultiplier,
    retryBackoffMultiplier,
    retryPolicy,
  }
}

export async function fetchEndpoints(): Promise<Endpoint[]> {
  const res = await apiClient.get<unknown>('/endpoints')
  if (Array.isArray(res)) {
    return res.map(normalizeEndpoint)
  }
  return []
}

export async function fetchEndpointById(id: string): Promise<Endpoint> {
  const res = await apiClient.get<unknown>(`/endpoints/${id}`)
  return normalizeEndpoint(res)
}

export async function createEndpoint(input: CreateEndpointInput): Promise<Endpoint> {
  const rateLimit = input.rateLimitRps ?? input.rate_limit_rps ?? 10
  const payload: Record<string, unknown> = {
    url: input.url,
    rateLimitRps: rateLimit,
    rate_limit_rps: rateLimit,
  }

  const templateId = input.templateId || input.template_id
  if (templateId) {
    payload.templateId = templateId
  }

  applyRetryPolicyPayload(payload, input)

  const res = await apiClient.post<unknown>('/endpoints', payload)
  return normalizeEndpoint(res)
}

export async function updateEndpoint(id: string, input: UpdateEndpointInput): Promise<Endpoint> {
  const payload: Record<string, unknown> = {}

  if (input.url !== undefined) {
    payload.url = input.url
  }
  if (input.active !== undefined) {
    payload.active = input.active
  }
  if (input.rateLimitRps !== undefined || input.rate_limit_rps !== undefined) {
    const rateLimit = input.rateLimitRps ?? input.rate_limit_rps
    payload.rateLimitRps = rateLimit
    payload.rate_limit_rps = rateLimit
  }

  applyRetryPolicyPayload(payload, input)

  const res = await apiClient.patch<unknown>(`/endpoints/${id}`, payload)
  return normalizeEndpoint(res)
}

export async function toggleEndpointActive(id: string, active: boolean): Promise<Endpoint> {
  const res = await apiClient.patch<unknown>(`/endpoints/${id}`, { active })
  return normalizeEndpoint(res)
}

export async function deleteEndpoint(id: string): Promise<{ success: boolean }> {
  return apiClient.delete<{ success: boolean }>(`/endpoints/${id}`)
}

/**
 * Rotate the HMAC signing secret for an endpoint with an optional grace window (seconds).
 */
export async function rotateEndpointSecret(
  id: string,
  gracePeriodSeconds?: number
): Promise<EndpointSecretRotationResult> {
  const body: Record<string, number> = {}
  if (gracePeriodSeconds !== undefined) {
    body.gracePeriodSeconds = gracePeriodSeconds
  }
  const res = await apiClient.post<JsonRecord>(`/endpoints/${id}/rotate-secret`, body)
  const rotatedAt = String(res?.secretRotatedAt || res?.secret_rotated_at || new Date().toISOString())
  const expiresAt = (res?.previousSecretExpiresAt ?? res?.previous_secret_expires_at ?? null) as
    | string
    | null
  const grace = Number(res?.gracePeriodSeconds ?? res?.grace_period_seconds ?? gracePeriodSeconds ?? 86400)

  return {
    id: String(res?.id || id),
    url: String(res?.url || ''),
    secret: String(res?.secret || ''),
    gracePeriodSeconds: grace,
    grace_period_seconds: grace,
    secretRotatedAt: rotatedAt,
    secret_rotated_at: rotatedAt,
    previousSecretExpiresAt: expiresAt,
    previous_secret_expires_at: expiresAt,
  }
}

/**
 * Normalizes endpoint test response from backend, ensuring both camelCase and snake_case compatibility.
 */
export function normalizeTestResult(raw: unknown): EndpointTestResult {
  if (!raw || typeof raw !== 'object') {
    return {
      success: false,
      statusCode: null,
      status_code: null,
      latencyMs: 0,
      latency_ms: 0,
      error: 'Invalid test response from server',
      request: { url: '', method: 'POST', headers: {}, payload: null },
      response: null,
      testedAt: new Date().toISOString(),
      tested_at: new Date().toISOString(),
    }
  }

  const res = raw as JsonRecord
  const statusCode =
    res.statusCode !== undefined
      ? (res.statusCode as number | null)
      : (res.status_code as number | null | undefined) ?? null
  const latencyMs = Number(res.latencyMs ?? res.latency_ms ?? 0)
  const testedAt = String(res.testedAt || res.tested_at || new Date().toISOString())

  let responseData: EndpointTestResponseData | null = null
  if (res.response && typeof res.response === 'object') {
    const rawResp = res.response as JsonRecord
    const respStatus =
      rawResp.statusCode !== undefined
        ? Number(rawResp.statusCode)
        : Number(rawResp.status_code ?? statusCode ?? 0)
    const sizeBytes = Number(rawResp.sizeBytes ?? rawResp.size_bytes ?? 0)

    responseData = {
      statusCode: respStatus,
      status_code: respStatus,
      headers: (rawResp.headers as Record<string, string>) || {},
      body: rawResp.body !== undefined ? (rawResp.body as string | null) : null,
      sizeBytes,
      size_bytes: sizeBytes,
      truncated: Boolean(rawResp.truncated),
    }
  }

  const reqObj = (res.request && typeof res.request === 'object' ? res.request : {}) as JsonRecord

  return {
    success: Boolean(res.success),
    statusCode,
    status_code: statusCode,
    latencyMs,
    latency_ms: latencyMs,
    error: (res.error as string | null) || null,
    request: {
      url: String(reqObj.url || ''),
      method: String(reqObj.method || 'POST').toUpperCase(),
      headers: (reqObj.headers as Record<string, string>) || {},
      payload: reqObj.payload !== undefined ? reqObj.payload : null,
    },
    response: responseData,
    testedAt,
    tested_at: testedAt,
  }
}

/**
 * Test a webhook endpoint with custom method, headers, and JSON payload.
 * Supports testing saved endpoints by ID or ad-hoc URLs.
 */
export async function testEndpoint(input: EndpointTestInput): Promise<EndpointTestResult> {
  const endpointId = input.endpointId || input.endpoint_id
  const payload: Record<string, unknown> = {
    method: input.method || 'POST',
    timeoutMs: input.timeoutMs ?? input.timeout_ms ?? 10000,
    timeout_ms: input.timeoutMs ?? input.timeout_ms ?? 10000,
  }

  if (input.url) payload.url = input.url
  if (input.headers) payload.headers = input.headers
  if (input.payload !== undefined) payload.payload = input.payload
  if (input.body !== undefined) payload.body = input.body
  if (input.secret) payload.secret = input.secret

  let rawRes: unknown
  if (endpointId) {
    payload.endpointId = endpointId
    payload.endpoint_id = endpointId
    rawRes = await apiClient.post<unknown>(`/endpoints/${endpointId}/test`, payload)
  } else {
    rawRes = await apiClient.post<unknown>('/endpoints/test', payload)
  }

  return normalizeTestResult(rawRes)
}

/**
 * Convenience helper to test a saved endpoint by ID.
 */
export async function testEndpointById(
  id: string,
  input: Omit<EndpointTestInput, 'endpointId' | 'endpoint_id'> = {}
): Promise<EndpointTestResult> {
  return testEndpoint({ ...input, endpointId: id })
}
