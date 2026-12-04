import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from 'react'
import { checkBackendHealth } from '../api/health'
import { apiClient, formatErrorMessage } from '../api/client'
import {
  deriveBackendHealthError,
  deriveOverallHealthStatus,
  normalizeWorkerHealth,
} from '../utils/healthStatus'
import {
  isDemoModeAllowed,
  resolveInitialAppMode,
  STORAGE_KEY_BASE_URL,
  STORAGE_KEY_MODE,
  type AppMode,
} from '../utils/appMode'
import { mockStore } from '../mocks/mockStore'
import * as endpointsApi from '../api/endpoints'
import * as eventsApi from '../api/events'
import * as deliveriesApi from '../api/deliveries'
import * as metricsApi from '../api/metrics'
import * as templatesApi from '../api/templates'
import * as monitoringApi from '../api/monitoring'
import type {
  Endpoint,
  WebhookEvent,
  Delivery,
  OverviewMetrics,
  TimeSeriesDataPoint,
  StatusDistribution,
  WorkerHealth,
  QueueMetrics,
  ScheduleDeliveryInput,
  BulkReplayResult,
  EndpointTestResult,
  WebhookTemplate,
  CreateTemplateInput,
  UpdateTemplateInput,
  TemplateApplyResult,
  DeliveryAttemptsResponse,
  DeliveryLogsResponse,
  ResendDeliveryOptions,
  ResendDeliveryResult,
  RedisMonitoringOverview,
  RedisHealthInfo,
} from '../types'

export type { AppMode }

export interface ToastMessage {
  id: string
  title: string
  description?: string
  type: 'success' | 'error' | 'warning' | 'info'
}

export interface BackendHealthState {
  status: 'checking' | 'up' | 'down' | 'degraded'
  error?: string
  timestamp?: string
  checks?: {
    database?: {
      status: 'up' | 'down'
      error?: string
    }
    worker?: WorkerHealth
    redis?: RedisHealthInfo
  }
  database?: { status: 'up' | 'down'; error?: string }
  redis?: RedisHealthInfo
}

interface AppContextValue {
  mode: AppMode
  demoModeAllowed: boolean
  setMode: (mode: AppMode) => void
  toggleMode: () => void
  baseUrl: string
  setBaseUrl: (url: string) => void
  apiKey: string
  setApiKey: (key: string) => void
  backendHealth: BackendHealthState
  checkHealth: () => Promise<BackendHealthState>
  toasts: ToastMessage[]
  addToast: (toast: Omit<ToastMessage, 'id'>) => void
  removeToast: (id: string) => void

  // Centralized Unified Data Access (transparently routes to live API or mock store)
  service: {
    getEndpoints: () => Promise<Endpoint[]>
    createEndpoint: (data: endpointsApi.CreateEndpointInput) => Promise<Endpoint>
    updateEndpoint: (id: string, data: endpointsApi.UpdateEndpointInput) => Promise<Endpoint>
    toggleEndpoint: (id: string, active: boolean) => Promise<Endpoint>
    deleteEndpoint: (id: string) => Promise<{ success: boolean }>
    testEndpoint: (input: endpointsApi.EndpointTestInput) => Promise<EndpointTestResult>
    getEvents: (filter?: eventsApi.EventQueryParams) => Promise<deliveriesApi.PaginatedList<WebhookEvent>>
    getEventById: (id: string) => Promise<WebhookEvent | undefined>
    ingestEvent: (data: eventsApi.IngestEventInput) => Promise<{ duplicate: boolean; deliveriesEnqueued: number; eventId?: string }>
    getDeliveries: (filter?: deliveriesApi.DeliveryQueryParams & { search?: string }) => Promise<deliveriesApi.PaginatedList<Delivery>>
    getDeliveryById: (id: string) => Promise<Delivery | undefined>
    getDeliveryAttempts: (id: string) => Promise<DeliveryAttemptsResponse>
    getDeliveryLogs: (id: string) => Promise<DeliveryLogsResponse>
    getDeadLetters: (filter?: deliveriesApi.DeadLetterFetchOptions) => Promise<deliveriesApi.PaginatedList<Delivery>>
    replayDelivery: (id: string) => Promise<{ success: boolean; message: string; delivery?: Delivery }>
    resendDelivery: (id: string, options?: ResendDeliveryOptions) => Promise<ResendDeliveryResult>
    scheduleDelivery: (data: ScheduleDeliveryInput) => Promise<Delivery>
    getScheduledDeliveries: (filter?: deliveriesApi.DeliveryQueryParams) => Promise<deliveriesApi.PaginatedList<Delivery>>
    getScheduledDeliveryById: (id: string) => Promise<Delivery | undefined>
    cancelScheduledDelivery: (id: string) => Promise<{ success: boolean; message: string; delivery?: Delivery }>
    bulkReplayDeliveries: (deliveryIds: string[]) => Promise<BulkReplayResult>
    getOverviewMetrics: (filter?: metricsApi.MetricsQueryParams | string) => Promise<OverviewMetrics>
    getTimeSeriesMetrics: (filter?: metricsApi.MetricsQueryParams | string) => Promise<TimeSeriesDataPoint[]>
    getStatusDistribution: (filter?: metricsApi.MetricsQueryParams | string) => Promise<StatusDistribution[]>
    getTemplates: (filter?: templatesApi.TemplateQueryParams) => Promise<WebhookTemplate[]>
    getTemplateById: (id: string) => Promise<WebhookTemplate | undefined>
    createTemplate: (data: CreateTemplateInput) => Promise<WebhookTemplate>
    updateTemplate: (id: string, data: UpdateTemplateInput) => Promise<WebhookTemplate>
    deleteTemplate: (id: string) => Promise<{ success: boolean; id: string; message: string }>
    applyTemplate: (id: string, overrides?: Record<string, unknown>) => Promise<TemplateApplyResult>
    createEndpointFromTemplate: (id: string, overrides?: Record<string, unknown>) => Promise<Endpoint>
    getRedisMonitoring: () => Promise<RedisMonitoringOverview>
    getWorkerHealth: () => Promise<WorkerHealth>
    getQueueMetrics: () => Promise<QueueMetrics>
  }
}

const AppContext = createContext<AppContextValue | undefined>(undefined)

export const AppProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const demoModeAllowed = isDemoModeAllowed()
  const healthCheckSeqRef = useRef(0)

  const [mode, setModeState] = useState<AppMode>(() => resolveInitialAppMode())

  const [baseUrl, setBaseUrlState] = useState<string>(() => {
    const saved =
      typeof window !== 'undefined' ? window.localStorage.getItem(STORAGE_KEY_BASE_URL) : null
    if (saved && saved.trim()) return saved.trim()
    return import.meta.env.VITE_API_BASE_URL || (import.meta.env.PROD ? '' : 'http://localhost:8081')
  })

  // Runtime API key is held in memory only (never stored in localStorage)
  const [apiKey, setApiKeyState] = useState<string>(() => {
    if (import.meta.env.PROD) return ''
    return import.meta.env.VITE_API_KEY || ''
  })

  const [backendHealth, setBackendHealth] = useState<BackendHealthState>({ status: 'checking' })

  const [toasts, setToasts] = useState<ToastMessage[]>([])

  useEffect(() => {
    apiClient.setRuntimeBaseUrl?.(baseUrl)
  }, [baseUrl])

  useEffect(() => {
    apiClient.setRuntimeApiKey?.(apiKey)
  }, [apiKey])

  const setMode = useCallback(
    (newMode: AppMode) => {
      const targetMode: AppMode = newMode === 'demo' && !demoModeAllowed ? 'live' : newMode
      setModeState(targetMode)
      if (typeof window !== 'undefined') {
        if (demoModeAllowed) {
          window.localStorage.setItem(STORAGE_KEY_MODE, targetMode)
        } else {
          window.localStorage.removeItem(STORAGE_KEY_MODE)
        }
      }
    },
    [demoModeAllowed]
  )

  const toggleMode = useCallback(() => {
    if (!demoModeAllowed) {
      setModeState('live')
      return
    }
    setModeState((prev) => {
      const next = prev === 'live' ? 'demo' : 'live'
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(STORAGE_KEY_MODE, next)
      }
      return next
    })
  }, [demoModeAllowed])

  const setBaseUrl = useCallback((url: string) => {
    setBaseUrlState(url)
    apiClient.setRuntimeBaseUrl?.(url)
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(STORAGE_KEY_BASE_URL, url)
    }
  }, [])

  const setApiKey = useCallback((key: string) => {
    setApiKeyState(key)
    apiClient.setRuntimeApiKey?.(key)
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem('hookforge_api_key')
    }
  }, [])

  const addToast = useCallback((toast: Omit<ToastMessage, 'id'>) => {
    const id = `${Date.now()}-${Math.random().toString(36).substring(2, 6)}`
    setToasts((prev) => [...prev, { ...toast, id }])
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id))
    }, 4500)
  }, [])

  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const checkHealth = useCallback(async (): Promise<BackendHealthState> => {
    const seq = ++healthCheckSeqRef.current

    if (demoModeAllowed && mode === 'demo') {
      try {
        const res = await checkBackendHealth()
        const normalizedChecks = res.checks
          ? {
            ...res.checks,
            worker: normalizeWorkerHealth(res.checks.worker),
          }
          : undefined
        const derivedStatus = deriveOverallHealthStatus({
          ...res,
          checks: normalizedChecks,
        })
        if (derivedStatus === 'up' || derivedStatus === 'degraded') {
          const liveInDemoState: BackendHealthState = {
            status: derivedStatus,
            timestamp: res.timestamp,
            checks: normalizedChecks,
            database: normalizedChecks?.database,
            redis: normalizedChecks?.redis,
            error: deriveBackendHealthError({ ...res, checks: normalizedChecks }),
          }
          if (seq === healthCheckSeqRef.current) {
            setBackendHealth(liveInDemoState)
          }
          return liveInDemoState
        }
      } catch {
        // Simulated health fallback permitted only when explicitly in Demo Mode
      }
      const simulatedState: BackendHealthState = {
        status: 'up',
        timestamp: new Date().toISOString(),
        checks: {
          database: { status: 'up' },
          worker: {
            status: 'up',
            activeWorkers: 50,
            currentlyProcessing: 0,
            lastHeartbeat: new Date().toISOString(),
          },
        },
        database: { status: 'up' },
      }
      if (seq === healthCheckSeqRef.current) {
        setBackendHealth(simulatedState)
      }
      return simulatedState
    }

    try {
      const res = await checkBackendHealth()
      const normalizedChecks = res.checks
        ? {
          ...res.checks,
          worker: normalizeWorkerHealth(res.checks.worker),
        }
        : undefined
      const overallStatus = deriveOverallHealthStatus({
        ...res,
        checks: normalizedChecks,
      })

      const nextState: BackendHealthState = {
        status: overallStatus,
        timestamp: res.timestamp,
        checks: normalizedChecks,
        database: normalizedChecks?.database,
        redis: normalizedChecks?.redis,
        error: deriveBackendHealthError({ ...res, checks: normalizedChecks }),
      }
      if (seq === healthCheckSeqRef.current) {
        setBackendHealth(nextState)
      }
      return nextState
    } catch (err: unknown) {
      const errorMsg = formatErrorMessage(err) || 'Cannot reach backend server'
      const details =
        err && typeof err === 'object' && 'details' in err && err.details && typeof err.details === 'object'
          ? (err.details as { status?: BackendHealthState['status']; timestamp?: string; checks?: BackendHealthState['checks'] })
          : null

      const detailChecks = details?.checks
        ? {
          ...details.checks,
          worker: normalizeWorkerHealth(details.checks.worker),
        }
        : undefined
      const fallbackStatus = details
        ? deriveOverallHealthStatus({
          status: details.status === 'checking' ? undefined : details.status,
          checks: detailChecks,
        })
        : 'down'

      const nextState: BackendHealthState = {
        status: fallbackStatus,
        error:
          deriveBackendHealthError({ checks: detailChecks }) ||
          errorMsg,
        timestamp: details?.timestamp || new Date().toISOString(),
        checks: detailChecks || {
          database: { status: 'down', error: errorMsg },
          worker: { status: 'unavailable', error: errorMsg },
          redis: { status: 'down', error: errorMsg },
        },
        database: detailChecks?.database || { status: 'down', error: errorMsg },
        redis: detailChecks?.redis || { status: 'down', error: errorMsg },
      }
      if (seq === healthCheckSeqRef.current) {
        setBackendHealth(nextState)
      }
      return nextState
    }
  }, [mode, demoModeAllowed])

  // Probe health on mount and every 30 seconds
  useEffect(() => {
    let isMounted = true
    const runProbe = async () => {
      await Promise.resolve()
      if (!isMounted) return
      await checkHealth()
    }
    void runProbe()
    const timer = setInterval(() => {
      void checkHealth()
    }, 30000)
    return () => {
      isMounted = false
      clearInterval(timer)
    }
  }, [checkHealth])

  // Centralized Unified Service API
  const service = useMemo(
    () => ({
      getEndpoints: async (): Promise<Endpoint[]> => {
        if (mode === 'demo') {
          return mockStore.getEndpoints()
        }
        return endpointsApi.fetchEndpoints()
      },

      createEndpoint: async (data: endpointsApi.CreateEndpointInput): Promise<Endpoint> => {
        if (mode === 'demo') {
          return mockStore.createEndpoint(data)
        }
        return endpointsApi.createEndpoint(data)
      },

      updateEndpoint: async (id: string, data: endpointsApi.UpdateEndpointInput): Promise<Endpoint> => {
        if (mode === 'demo') {
          const updated = mockStore.updateEndpoint(id, data)
          if (!updated) throw new Error('Endpoint not found in mock store')
          return updated
        }
        return endpointsApi.updateEndpoint(id, data)
      },

      toggleEndpoint: async (id: string, active: boolean): Promise<Endpoint> => {
        if (mode === 'demo') {
          const toggled = mockStore.toggleEndpoint(id)
          if (!toggled) throw new Error('Endpoint not found')
          return toggled
        }
        return endpointsApi.toggleEndpointActive(id, active)
      },

      deleteEndpoint: async (id: string): Promise<{ success: boolean }> => {
        if (mode === 'demo') {
          const deleted = mockStore.deleteEndpoint(id)
          if (!deleted) throw new Error('Endpoint not found in mock store')
          return { success: true }
        }
        return endpointsApi.deleteEndpoint(id)
      },

      testEndpoint: async (input: endpointsApi.EndpointTestInput): Promise<EndpointTestResult> => {
        if (mode === 'demo') {
          return mockStore.testEndpoint(input)
        }
        return endpointsApi.testEndpoint(input)
      },

      getEvents: async (filter?: eventsApi.EventQueryParams): Promise<deliveriesApi.PaginatedList<WebhookEvent>> => {
        if (mode === 'demo') {
          return mockStore.getEvents(filter)
        }
        return eventsApi.fetchEvents(filter)
      },

      getEventById: async (id: string): Promise<WebhookEvent | undefined> => {
        if (mode === 'demo') {
          return mockStore.getEvent(id)
        }
        return eventsApi.fetchEventById(id)
      },

      ingestEvent: async (data: eventsApi.IngestEventInput) => {
        if (mode === 'demo') {
          return mockStore.ingestEvent(data)
        }
        return eventsApi.ingestEvent(data)
      },

      getDeliveries: async (filter?: deliveriesApi.DeliveryQueryParams & { search?: string }): Promise<deliveriesApi.PaginatedList<Delivery>> => {
        if (mode === 'demo') {
          return mockStore.getDeliveries(filter)
        }
        return deliveriesApi.fetchDeliveries(filter)
      },

      getDeliveryById: async (id: string): Promise<Delivery | undefined> => {
        if (mode === 'demo') {
          return mockStore.getDelivery(id)
        }
        return deliveriesApi.fetchDeliveryById(id)
      },

      getDeliveryAttempts: async (id: string): Promise<DeliveryAttemptsResponse> => {
        if (mode === 'demo') {
          return mockStore.getDeliveryAttempts(id)
        }
        return deliveriesApi.fetchDeliveryAttempts(id)
      },

      getDeliveryLogs: async (id: string): Promise<DeliveryLogsResponse> => {
        if (mode === 'demo') {
          return mockStore.getDeliveryLogs(id)
        }
        return deliveriesApi.fetchDeliveryLogs(id)
      },

      getDeadLetters: async (filter?: deliveriesApi.DeadLetterFetchOptions): Promise<deliveriesApi.PaginatedList<Delivery>> => {
        if (mode === 'demo') {
          return mockStore.getDeadLetters(filter)
        }
        return deliveriesApi.fetchDeadLetterDeliveries(filter)
      },

      replayDelivery: async (id: string) => {
        if (mode === 'demo') {
          return mockStore.replayDelivery(id)
        }
        return deliveriesApi.replayDelivery(id)
      },

      resendDelivery: async (id: string, options?: ResendDeliveryOptions): Promise<ResendDeliveryResult> => {
        if (mode === 'demo') {
          return mockStore.resendDelivery(id, options)
        }
        return deliveriesApi.resendDelivery(id, options)
      },

      scheduleDelivery: async (data: ScheduleDeliveryInput): Promise<Delivery> => {
        if (mode === 'demo') {
          return mockStore.scheduleDelivery(data)
        }
        return deliveriesApi.scheduleDelivery(data)
      },

      getScheduledDeliveries: async (filter?: deliveriesApi.DeliveryQueryParams): Promise<deliveriesApi.PaginatedList<Delivery>> => {
        if (mode === 'demo') {
          return mockStore.getScheduledDeliveries(filter)
        }
        return deliveriesApi.fetchScheduledDeliveries(filter)
      },

      getScheduledDeliveryById: async (id: string): Promise<Delivery | undefined> => {
        if (mode === 'demo') {
          return mockStore.getDelivery(id)
        }
        return deliveriesApi.fetchScheduledDeliveryById(id)
      },

      cancelScheduledDelivery: async (id: string) => {
        if (mode === 'demo') {
          return mockStore.cancelScheduledDelivery(id)
        }
        return deliveriesApi.cancelScheduledDelivery(id)
      },

      bulkReplayDeliveries: async (deliveryIds: string[]) => {
        if (mode === 'demo') {
          return mockStore.bulkReplayDeliveries(deliveryIds)
        }
        return deliveriesApi.bulkReplayDeliveries(deliveryIds)
      },

      getOverviewMetrics: async (filter?: metricsApi.MetricsQueryParams | string): Promise<OverviewMetrics> => {
        const normalized = typeof filter === 'string' ? { range: filter } : filter
        if (mode === 'demo') {
          return mockStore.getOverviewMetrics(normalized)
        }
        return metricsApi.fetchOverviewMetrics(normalized)
      },

      getTimeSeriesMetrics: async (filter?: metricsApi.MetricsQueryParams | string): Promise<TimeSeriesDataPoint[]> => {
        const normalized = typeof filter === 'string' ? { range: filter } : filter
        if (mode === 'demo') {
          return mockStore.getTimeSeriesMetrics(normalized)
        }
        return metricsApi.fetchTimeSeriesMetrics(normalized)
      },

      getStatusDistribution: async (filter?: metricsApi.MetricsQueryParams | string): Promise<StatusDistribution[]> => {
        const normalized = typeof filter === 'string' ? { range: filter } : filter
        if (mode === 'demo') {
          return mockStore.getStatusDistribution(normalized)
        }
        return metricsApi.fetchStatusDistribution(normalized)
      },

      getTemplates: async (filter?: templatesApi.TemplateQueryParams): Promise<WebhookTemplate[]> => {
        if (mode === 'demo') {
          return mockStore.getTemplates(filter)
        }
        return templatesApi.fetchTemplates(filter)
      },

      getTemplateById: async (id: string): Promise<WebhookTemplate | undefined> => {
        if (mode === 'demo') {
          return mockStore.getTemplate(id)
        }
        return templatesApi.fetchTemplateById(id)
      },

      createTemplate: async (data: CreateTemplateInput): Promise<WebhookTemplate> => {
        if (mode === 'demo') {
          return mockStore.createTemplate(data)
        }
        return templatesApi.createTemplate(data)
      },

      updateTemplate: async (id: string, data: UpdateTemplateInput): Promise<WebhookTemplate> => {
        if (mode === 'demo') {
          const updated = mockStore.updateTemplate(id, data)
          if (!updated) throw new Error('Template not found')
          return updated
        }
        return templatesApi.updateTemplate(id, data)
      },

      deleteTemplate: async (id: string): Promise<{ success: boolean; id: string; message: string }> => {
        if (mode === 'demo') {
          const res = mockStore.deleteTemplate(id)
          if (!res) throw new Error('Template not found')
          return res
        }
        return templatesApi.deleteTemplate(id)
      },

      applyTemplate: async (id: string, overrides?: Record<string, unknown>): Promise<TemplateApplyResult> => {
        if (mode === 'demo') {
          return mockStore.applyTemplate(id, overrides)
        }
        return templatesApi.applyTemplate(id, overrides)
      },

      createEndpointFromTemplate: async (id: string, overrides?: Record<string, unknown>): Promise<Endpoint> => {
        if (mode === 'demo') {
          return mockStore.createEndpointFromTemplate(id, overrides)
        }
        return templatesApi.createEndpointFromTemplate(id, overrides)
      },
      getRedisMonitoring: async (): Promise<RedisMonitoringOverview> => {
        if (mode === 'demo') {
          return mockStore.getRedisMonitoring()
        }
        return monitoringApi.getRedisMonitoring()
      },
      getWorkerHealth: async (): Promise<WorkerHealth> => {
        if (mode === 'demo') {
          return {
            status: 'up',
            isRunning: true,
            activeWorkers: 50,
            currentlyProcessing: 0,
            lastHeartbeat: new Date().toISOString(),
            uptimeSeconds: 3600,
            successfulJobs: 100,
            failedJobs: 0,
          }
        }
        return metricsApi.fetchWorkerHealth()
      },
      getQueueMetrics: async (): Promise<QueueMetrics> => {
        if (mode === 'demo') {
          const m = mockStore.getOverviewMetrics()
          const pendingCount = m.pendingCount ?? m.pendingDeliveries ?? 0
          const inFlightCount = m.inFlightCount ?? m.currentlyProcessing ?? 0
          const retryingCount = m.retryingCount ?? 0
          const deadLetterCount = m.deadLetterCount ?? m.failedDeliveries ?? 0
          const succeededCount = m.succeededDeliveries ?? 0
          const failedCount = m.failedDeliveries ?? 0
          const queueBacklog = m.queueBacklog ?? (pendingCount + retryingCount)
          const currentlyProcessing = m.currentlyProcessing ?? inFlightCount
          const totalDeliveries = m.totalDeliveries ?? 0

          return {
            totalQueued: totalDeliveries,
            totalDeliveries,
            pendingCount,
            pendingDeliveries: pendingCount,
            inFlightCount,
            currentlyProcessing,
            scheduledCount: 0,
            scheduledDeliveries: 0,
            retryingCount,
            deadLetterCount,
            failedDeliveries: deadLetterCount,
            succeededCount,
            succeededDeliveries: succeededCount,
            failedCount,
            queueBacklog,
            activeQueueLoad: queueBacklog + inFlightCount,
            queueProcessingRate: 1.5,
            averageWaitingTimeMs: 45,
            oldestPendingAgeSeconds: pendingCount > 0 ? 10 : 0,
            workerActivity: {
              status: 'healthy',
              activeWorkers: 50,
              currentlyProcessing,
              availableSlots: Math.max(0, 50 - currentlyProcessing),
              lastHeartbeat: new Date().toISOString(),
              concurrencyLimit: 50,
              uptimeSeconds: 3600,
            },
            timestamp: new Date().toISOString(),
          }
        }
        return metricsApi.fetchQueueMetrics()
      },
    }), [mode])

  return (
    <AppContext.Provider
      value={{
        mode,
        demoModeAllowed,
        setMode,
        toggleMode,
        baseUrl,
        setBaseUrl,
        apiKey,
        setApiKey,
        backendHealth,
        checkHealth,
        toasts,
        addToast,
        removeToast,
        service,
      }}
    >
      {children}
    </AppContext.Provider>
  )
}

export const useApp = (): AppContextValue => {
  const context = useContext(AppContext)
  if (!context) {
    throw new Error('useApp must be used within an AppProvider')
  }
  return context
}
