import { apiClient } from './client'
import type { HealthResponse, RedisMonitoringOverview } from '../types'
import { deriveOverallHealthStatus } from '../utils/healthStatus'

/**
 * Fetch Redis and system health telemetry from backend GET /health.
 * Normalizes live health data into a complete RedisMonitoringOverview.
 */
export async function getRedisMonitoring(): Promise<RedisMonitoringOverview> {
  let health: HealthResponse
  try {
    health = await apiClient.get<HealthResponse>('/health', { timeoutMs: 3500 })
  } catch (error) {
    // Readiness returns 503 when a critical dependency is down. Its JSON body
    // still contains the real dependency checks and must remain visible.
    const apiError = error && typeof error === 'object'
      ? error as { status?: unknown; details?: unknown }
      : null
    if (apiError?.status !== 503 || !apiError.details || typeof apiError.details !== 'object') {
      throw error
    }
    health = apiError.details as HealthResponse
  }

  const redisCheck = health.checks?.redis || {
    status: 'disabled',
  }

  const isFallbackActive = redisCheck.status !== 'up'
  let fallbackReason: string | undefined
  if (redisCheck.status === 'down') {
    fallbackReason = redisCheck.error || 'Redis connection failed or ping timed out'
  } else if (redisCheck.status === 'disabled') {
    fallbackReason = 'Redis is disabled by platform environment configuration'
  }

  return {
    health: redisCheck,
    systemStatus: deriveOverallHealthStatus(health),
    timestamp: health.timestamp || new Date().toISOString(),
    isFallbackActive,
    fallbackReason,
    // Backend GET /health reports Redis status & latency only; cache/rate-limit counters remain null
    // until a dedicated backend telemetry endpoint (Phase 6) exposes them.
    cache: {
      hits: null,
      misses: null,
      totalLookups: null,
      hitRatio: null,
      sets: null,
      deletes: null,
      telemetryAvailable: false,
      ttlConfig: {
        endpointTtlSeconds: 300,
        endpointsListTtlSeconds: 300,
        analyticsOverviewTtlSeconds: 60,
      },
    },
    rateLimiting: {
      allowedRequests: null,
      throttledRequests: null,
      totalEvaluated: null,
      throttleRate: null,
      telemetryAvailable: false,
      policies: [
        {
          name: 'Tenant API Rate Limit',
          type: 'tenant',
          limit: 100,
          windowMs: 1000,
          unit: '100 req/sec',
          description: 'Distributed sliding window limit per authenticated tenant key',
        },
        {
          name: 'Failed Authentication Protection',
          type: 'auth_fail',
          limit: 10,
          windowMs: 60000,
          unit: '10 failures/min',
          description: 'IP-based brute-force throttle on failed API key verifications',
        },
        {
          name: 'Health Check Rate Limit',
          type: 'health',
          limit: 30,
          windowMs: 60000,
          unit: '30 req/min',
          description: 'IP-based rate limit protecting PostgreSQL connection pool from health probes',
        },
      ],
    },
    mode: 'live',
  }
}

export default {
  getRedisMonitoring,
}
