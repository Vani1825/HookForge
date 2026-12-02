import { apiClient } from './client'
import { normalizeEndpoint } from './endpoints'
import { extractRetryPolicy } from '../utils/retryPolicy'
import type {
  WebhookTemplate,
  CreateTemplateInput,
  UpdateTemplateInput,
  TemplateApplyResult,
  Endpoint,
} from '../types'

export interface TemplateQueryParams {
  type?: 'all' | 'system' | 'custom'
  search?: string
}

type JsonRecord = Record<string, unknown>

export function normalizeTemplate(raw: unknown): WebhookTemplate {
  if (!raw || typeof raw !== 'object') {
    return raw as WebhookTemplate
  }
  const t = raw as JsonRecord
  const isSystem = Boolean(t.is_system ?? t.isSystem)
  const {
    retryStrategy: strategy,
    retryMaxAttempts: maxAttempts,
    retryBaseDelayMs: baseDelayMs,
    retryMaxDelayMs: maxDelayMs,
    retryBackoffMultiplier: backoffMultiplier,
    retryPolicy,
  } = extractRetryPolicy(t)

  const headers = (t.custom_headers ?? t.customHeaders ?? t.headers ?? {}) as Record<string, string>
  const payload =
    t.default_payload !== undefined
      ? (t.default_payload as Record<string, unknown>)
      : t.defaultPayload !== undefined
        ? (t.defaultPayload as Record<string, unknown>)
        : (t.payload as Record<string, unknown> | undefined)

  const rateLimit = Number(t.rate_limit_rps ?? t.rateLimitRps ?? 10)
  const method = String(t.http_method || t.httpMethod || 'POST').toUpperCase()
  const createdAt = String(t.created_at || t.createdAt || new Date().toISOString())
  const updatedAt = String(t.updated_at || t.updatedAt || createdAt)
  const tenantId = (t.tenant_id ?? t.tenantId ?? null) as string | null

  return {
    id: String(t.id || ''),
    tenant_id: tenantId,
    tenantId,
    name: String(t.name || ''),
    description: String(t.description || ''),
    http_method: method,
    httpMethod: method,
    url: (t.url as string | null) || null,
    custom_headers: headers,
    customHeaders: headers,
    default_payload: payload,
    defaultPayload: payload,
    rate_limit_rps: rateLimit,
    rateLimitRps: rateLimit,
    retry_strategy: strategy,
    retryStrategy: strategy,
    retry_max_attempts: maxAttempts,
    retryMaxAttempts: maxAttempts,
    retry_base_delay_ms: baseDelayMs,
    retryBaseDelayMs: baseDelayMs,
    retry_max_delay_ms: maxDelayMs,
    retryMaxDelayMs: maxDelayMs,
    retry_backoff_multiplier: backoffMultiplier,
    retryBackoffMultiplier: backoffMultiplier,
    retry_policy: retryPolicy,
    retryPolicy,
    is_system: isSystem,
    isSystem,
    created_at: createdAt,
    createdAt,
    updated_at: updatedAt,
    updatedAt,
  }
}

/**
 * Fetch list of templates with optional type and search filters
 */
export async function fetchTemplates(
  filter?: TemplateQueryParams
): Promise<WebhookTemplate[]> {
  const params: Record<string, string | undefined> = {}
  if (filter?.type && filter.type !== 'all') {
    params.type = filter.type
  }
  if (filter?.search && filter.search.trim()) {
    params.search = filter.search.trim()
  }

  const raw = await apiClient.get<unknown[]>('/templates', { params })
  return (Array.isArray(raw) ? raw : []).map(normalizeTemplate)
}

/**
 * Fetch a specific template by ID
 */
export async function fetchTemplateById(id: string): Promise<WebhookTemplate> {
  const raw = await apiClient.get<unknown>(`/templates/${encodeURIComponent(id)}`)
  return normalizeTemplate(raw)
}

/**
 * Create a new user-owned webhook template
 */
export async function createTemplate(
  input: CreateTemplateInput
): Promise<WebhookTemplate> {
  const raw = await apiClient.post<unknown>('/templates', input)
  return normalizeTemplate(raw)
}

/**
 * Update an existing user-owned webhook template
 */
export async function updateTemplate(
  id: string,
  input: UpdateTemplateInput
): Promise<WebhookTemplate> {
  const raw = await apiClient.patch<unknown>(`/templates/${encodeURIComponent(id)}`, input)
  return normalizeTemplate(raw)
}

/**
 * Delete a user-owned webhook template
 */
export async function deleteTemplate(
  id: string
): Promise<{ success: boolean; id: string; message: string }> {
  return apiClient.delete<{ success: boolean; id: string; message: string }>(
    `/templates/${encodeURIComponent(id)}`
  )
}

/**
 * Prefill endpoint configuration from a template with optional overrides without creating
 */
export async function applyTemplate(
  id: string,
  overrides?: Record<string, unknown>
): Promise<TemplateApplyResult> {
  const raw = await apiClient.post<JsonRecord>(
    `/templates/${encodeURIComponent(id)}/apply`,
    overrides || {}
  )

  const {
    retryStrategy: strategy,
    retryMaxAttempts: maxAttempts,
    retryBaseDelayMs: baseDelayMs,
    retryMaxDelayMs: maxDelayMs,
    retryBackoffMultiplier: backoffMultiplier,
    retryPolicy,
  } = extractRetryPolicy(raw || {})

  return {
    templateId: String(raw?.templateId || raw?.template_id || id),
    templateName: String(raw?.templateName || raw?.template_name || ''),
    url: (raw?.url as string | null) || null,
    httpMethod: String(raw?.httpMethod || raw?.http_method || 'POST').toUpperCase(),
    customHeaders: ((raw?.customHeaders || raw?.custom_headers || raw?.headers || {}) as Record<
      string,
      string
    >),
    defaultPayload:
      raw?.defaultPayload !== undefined
        ? (raw.defaultPayload as Record<string, unknown>)
        : (raw?.default_payload as Record<string, unknown> | undefined),
    rateLimitRps: Number(raw?.rateLimitRps ?? raw?.rate_limit_rps ?? 10),
    retryStrategy: strategy,
    retryMaxAttempts: maxAttempts,
    retryBaseDelayMs: baseDelayMs,
    retryMaxDelayMs: maxDelayMs,
    retryBackoffMultiplier: backoffMultiplier,
    retryPolicy,
  }
}

/**
 * Explicitly create an endpoint from template
 */
export async function createEndpointFromTemplate(
  id: string,
  overrides?: Record<string, unknown>
): Promise<Endpoint> {
  const raw = await apiClient.post<unknown>(
    `/templates/${encodeURIComponent(id)}/create-endpoint`,
    overrides || {}
  )
  return normalizeEndpoint(raw)
}
