import type { HealthResponse, WorkerHealth } from '../types'

export type NormalizedWorkerStatus = 'up' | 'degraded' | 'down' | 'unavailable' | 'unknown'

/**
 * Unify worker status strings emitted by GET /health ('up' | 'degraded' | 'down')
 * and GET /metrics/workers ('healthy' | 'unhealthy' | 'stopped').
 */
export function normalizeWorkerStatus(status?: string | null): NormalizedWorkerStatus {
  const value = typeof status === 'string' ? status.trim().toLowerCase() : ''
  if (value === 'up' || value === 'healthy') return 'up'
  if (value === 'degraded' || value === 'unhealthy') return 'degraded'
  if (value === 'down' || value === 'stopped') return 'down'
  if (value === 'unavailable') return 'unavailable'
  return 'unknown'
}

/**
 * Normalize a WorkerHealth payload while preserving telemetry fields.
 */
export function normalizeWorkerHealth(worker?: WorkerHealth | null): WorkerHealth | undefined {
  if (!worker) return undefined
  return {
    ...worker,
    status: normalizeWorkerStatus(worker.status),
  }
}

/**
 * Derive consistent top-level health semantics ('up' | 'degraded' | 'down') from a
 * backend /health payload without misclassifying intentionally disabled Redis as unhealthy.
 */
export function deriveOverallHealthStatus(health?: Partial<HealthResponse> | null): 'up' | 'degraded' | 'down' {
  if (!health) return 'down'

  const dbStatus = health.checks?.database?.status
  const redisStatus = health.checks?.redis?.status
  const workerStatus = health.checks?.worker
    ? normalizeWorkerStatus(health.checks.worker.status)
    : undefined

  if (dbStatus === 'down') {
    return 'down'
  }
  if (health.status === 'down' && dbStatus !== 'up') {
    return 'down'
  }

  if (
    health.status === 'degraded' ||
    redisStatus === 'down' ||
    workerStatus === 'down' ||
    workerStatus === 'degraded' ||
    workerStatus === 'unavailable'
  ) {
    return 'degraded'
  }

  return 'up'
}

/**
 * Extract the most actionable component diagnostic message from a health payload.
 */
export function deriveBackendHealthError(health?: Partial<HealthResponse> | null): string | undefined {
  if (!health) return undefined

  const explicitError =
    health.checks?.database?.error ||
    health.checks?.worker?.error ||
    health.checks?.redis?.error
  if (explicitError) {
    return explicitError
  }

  const workerStatus = health.checks?.worker
    ? normalizeWorkerStatus(health.checks.worker.status)
    : undefined

  if (workerStatus === 'down') {
    return 'Delivery worker dispatcher is stopped'
  }
  if (workerStatus === 'degraded') {
    return 'Delivery worker dispatcher health is degraded'
  }
  if (health.checks?.redis?.status === 'down') {
    return 'Redis unavailable (PostgreSQL fallback active)'
  }

  return undefined
}

/**
 * Resolve primary database availability independently of degraded optional dependencies.
 */
export function isDatabaseHealthy(health?: {
  status?: string
  database?: { status?: string }
  checks?: { database?: { status?: string } }
} | null): boolean {
  if (!health) return false
  if (health.database?.status === 'up' || health.checks?.database?.status === 'up') {
    return true
  }
  if (health.database?.status === 'down' || health.checks?.database?.status === 'down') {
    return false
  }
  return health.status === 'up'
}
