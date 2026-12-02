import React, { useState, useEffect, useCallback, useRef } from 'react'
import {
  Server,
  Key,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Sparkles,
  Radio,
  Plus,
  Copy,
  Check,
  Building,
  User as UserIcon,
  Shield,
  Users,
  Activity,
  Trash2,
  RotateCw,
  ChevronDown,
  ChevronRight,
} from 'lucide-react'
import { Card, CardHeader, CardTitle, CardContent } from '../components/ui/Card'
import { Button } from '../components/ui/Button'
import { PageHeader } from '../components/ui/PageHeader'
import { Input } from '../components/ui/Input'
import { ConfirmationDialog } from '../components/ui/ConfirmationDialog'
import { useApp } from '../context/AppContext'
import { useAuth } from '../context/AuthContext'
import { MOCK_TENANT } from '../mocks/mockData'
import { mockStore } from '../mocks/mockStore'
import * as authApi from '../api/auth'
import { formatErrorMessage } from '../api/client'
import type {
  ApiKeyItem,
  WorkspaceMember,
  AuditLogItem,
  SecurityAlertItem,
  SecuritySummary,
} from '../types/auth'
import { formatRelativeTime } from '../utils/formatters'

export const SettingsPage: React.FC = () => {
  const {
    mode,
    demoModeAllowed,
    setMode,
    baseUrl,
    setBaseUrl,
    apiKey,
    setApiKey,
    backendHealth,
    checkHealth,
    addToast,
  } = useApp()

  const { user, currentWorkspace, workspaces, switchWorkspace } = useAuth()

  const [inputBaseUrl, setInputBaseUrl] = useState(baseUrl)
  const [inputApiKey, setInputApiKey] = useState(apiKey)
  const [isTesting, setIsTesting] = useState(false)
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)

  // API Key Management State
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>(() =>
    mode === 'demo'
      ? [
        {
          id: 'demo-key-1',
          name: 'Default Demo Key',
          keyPrefix: 'whkey_demo1234',
          createdAt: new Date(Date.now() - 86400000).toISOString(),
          lastUsedAt: new Date().toISOString(),
          revokedAt: null,
        },
      ]
      : []
  )
  const [isLoadingKeys, setIsLoadingKeys] = useState(false)
  const [newKeyModalOpen, setNewKeyModalOpen] = useState(false)
  const [newKeyName, setNewKeyName] = useState('')
  const [isGeneratingKey, setIsGeneratingKey] = useState(false)
  const [createdKeyRaw, setCreatedKeyRaw] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [keyToRevoke, setKeyToRevoke] = useState<ApiKeyItem | null>(null)
  const [keyToRotate, setKeyToRotate] = useState<ApiKeyItem | null>(null)
  const [isRotatingKey, setIsRotatingKey] = useState(false)

  // Team & Workspace Members (RBAC) State
  const [members, setMembers] = useState<WorkspaceMember[]>(() =>
    mode === 'demo' ? mockStore.getMembers() : []
  )
  const [isLoadingMembers, setIsLoadingMembers] = useState(false)
  const [inviteModalOpen, setInviteModalOpen] = useState(false)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<'ADMIN' | 'DEVELOPER' | 'VIEWER'>('DEVELOPER')
  const [isInviting, setIsInviting] = useState(false)
  const [memberToRemove, setMemberToRemove] = useState<WorkspaceMember | null>(null)

  // Audit Logs State
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>(() =>
    mode === 'demo' ? mockStore.getAuditLogs().items : []
  )
  const [isLoadingAudit, setIsLoadingAudit] = useState(false)
  const [auditActionFilter, setAuditActionFilter] = useState('')
  const [expandedAuditId, setExpandedAuditId] = useState<string | null>(null)

  // Security Alerts & Anomaly State
  const [securityAlerts, setSecurityAlerts] = useState<SecurityAlertItem[]>(() =>
    mode === 'demo' ? mockStore.getSecurityAlerts().items : []
  )
  const [securitySummary, setSecuritySummary] = useState<SecuritySummary | null>(() =>
    mode === 'demo' ? mockStore.getSecuritySummary() : null
  )
  const [isLoadingAlerts, setIsLoadingAlerts] = useState(false)
  const [triageLoadingId, setTriageLoadingId] = useState<string | null>(null)

  const loadApiKeys = useCallback(async () => {
    if (mode === 'demo') {
      setApiKeys([
        {
          id: 'demo-key-1',
          name: 'Default Demo Key',
          keyPrefix: 'whkey_demo1234',
          createdAt: new Date(Date.now() - 86400000).toISOString(),
          lastUsedAt: new Date().toISOString(),
          revokedAt: null,
        },
      ])
      return
    }

    setIsLoadingKeys(true)
    try {
      const keys = await authApi.fetchApiKeys()
      setApiKeys(keys)
    } catch {
      // Graceful fallback if unauthenticated or error
      setApiKeys([])
    } finally {
      setIsLoadingKeys(false)
    }
  }, [mode])

  const loadMembers = useCallback(async () => {
    if (mode === 'demo') {
      setMembers(mockStore.getMembers())
      return
    }

    setIsLoadingMembers(true)
    try {
      const list = await authApi.fetchMembers()
      setMembers(list)
    } catch {
      setMembers([])
    } finally {
      setIsLoadingMembers(false)
    }
  }, [mode])

  const loadAuditLogs = useCallback(async () => {
    if (mode === 'demo') {
      const res = mockStore.getAuditLogs({ action: auditActionFilter || undefined })
      setAuditLogs(res.items)
      return
    }

    setIsLoadingAudit(true)
    try {
      const res = await authApi.fetchAuditLogs({ action: auditActionFilter || undefined })
      setAuditLogs(res.items || [])
    } catch {
      setAuditLogs([])
    } finally {
      setIsLoadingAudit(false)
    }
  }, [mode, auditActionFilter])

  const loadSecurityAlerts = useCallback(async () => {
    if (mode === 'demo') {
      const res = mockStore.getSecurityAlerts()
      setSecurityAlerts(res.items)
      setSecuritySummary(mockStore.getSecuritySummary())
      return
    }

    setIsLoadingAlerts(true)
    try {
      const [alertsRes, summaryRes] = await Promise.all([
        authApi.fetchSecurityAlerts(),
        authApi.fetchSecuritySummary(),
      ])
      setSecurityAlerts(alertsRes.items || [])
      setSecuritySummary(summaryRes)
    } catch {
      setSecurityAlerts([])
      setSecuritySummary(null)
    } finally {
      setIsLoadingAlerts(false)
    }
  }, [mode])

  useEffect(() => {
    let isMounted = true
    const run = async () => {
      await Promise.resolve()
      if (isMounted) await loadApiKeys()
    }
    void run()
    return () => {
      isMounted = false
    }
  }, [loadApiKeys])

  useEffect(() => {
    let isMounted = true
    const run = async () => {
      await Promise.resolve()
      if (isMounted) await loadMembers()
    }
    void run()
    return () => {
      isMounted = false
    }
  }, [loadMembers])

  useEffect(() => {
    let isMounted = true
    const run = async () => {
      await Promise.resolve()
      if (isMounted) await loadAuditLogs()
    }
    void run()
    return () => {
      isMounted = false
    }
  }, [loadAuditLogs])

  useEffect(() => {
    let isMounted = true
    const run = async () => {
      await Promise.resolve()
      if (isMounted) await loadSecurityAlerts()
    }
    void run()
    return () => {
      isMounted = false
    }
  }, [loadSecurityAlerts])

  const prevWorkspaceIdRef = useRef<string | undefined>(currentWorkspace?.id)
  useEffect(() => {
    if (prevWorkspaceIdRef.current !== currentWorkspace?.id) {
      prevWorkspaceIdRef.current = currentWorkspace?.id
      setKeyToRevoke(null)
      setKeyToRotate(null)
      setMemberToRemove(null)
      setExpandedAuditId(null)
      void Promise.all([loadApiKeys(), loadMembers(), loadAuditLogs(), loadSecurityAlerts()])
    }
  }, [currentWorkspace?.id, loadApiKeys, loadMembers, loadAuditLogs, loadSecurityAlerts])

  const handleResetSettings = () => {
    const defaultUrl =
      import.meta.env.VITE_API_BASE_URL || (import.meta.env.PROD ? '' : 'http://localhost:8081')
    const defaultKey = ''
    setInputBaseUrl(defaultUrl)
    setInputApiKey(defaultKey)
    setBaseUrl(defaultUrl)
    setApiKey(defaultKey)
    addToast({
      title: 'Settings Reset',
      description: 'API base URL and authentication key restored to default values.',
      type: 'info',
    })
    void checkHealth()
    setResetConfirmOpen(false)
  }

  const handleSaveConnection = (e: React.FormEvent) => {
    e.preventDefault()
    setBaseUrl(inputBaseUrl.trim())
    setApiKey(inputApiKey.trim())
    addToast({
      title: 'Settings Saved',
      description: 'API base URL and runtime authentication key updated.',
      type: 'success',
    })
    void checkHealth()
  }

  const handleTestConnection = async () => {
    setIsTesting(true)
    try {
      const latestHealth = await checkHealth()
      const isUp = latestHealth.status === 'up'
      addToast({
        title: 'Health Check Complete',
        description: isUp
          ? 'Successfully connected to backend /health.'
          : latestHealth.error || `Backend /health reported status "${latestHealth.status}".`,
        type: isUp ? 'success' : 'error',
      })
    } finally {
      setIsTesting(false)
    }
  }

  const handleGenerateKey = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newKeyName.trim()) return

    setIsGeneratingKey(true)
    try {
      if (mode === 'demo') {
        const fakeKey = `whkey_${Math.random().toString(36).substring(2)}${Math.random().toString(36).substring(2)}`
        setCreatedKeyRaw(fakeKey)
        setApiKeys((prev) => [
          {
            id: `demo-key-${Date.now()}`,
            name: newKeyName.trim(),
            keyPrefix: fakeKey.substring(0, 12),
            createdAt: new Date().toISOString(),
            lastUsedAt: null,
            revokedAt: null,
          },
          ...prev,
        ])
      } else {
        const res = await authApi.createApiKey(newKeyName.trim())
        setCreatedKeyRaw(res.apiKey)
        await loadApiKeys()
      }
      addToast({
        title: 'API Key Created',
        description: 'New workspace API key generated successfully.',
        type: 'success',
      })
    } catch (err: unknown) {
      addToast({
        title: 'Key Generation Failed',
        description: formatErrorMessage(err),
        type: 'error',
      })
    } finally {
      setIsGeneratingKey(false)
    }
  }

  const handleCopyKey = () => {
    if (!createdKeyRaw) return
    navigator.clipboard.writeText(createdKeyRaw)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
    addToast({
      title: 'Copied to Clipboard',
      description: 'API key copied successfully.',
      type: 'info',
    })
  }

  const handleRevokeKey = async () => {
    if (!keyToRevoke) return
    try {
      if (mode === 'demo') {
        setApiKeys((prev) =>
          prev.map((k) => (k.id === keyToRevoke.id ? { ...k, revokedAt: new Date().toISOString() } : k))
        )
      } else {
        await authApi.revokeApiKey(keyToRevoke.id)
        await loadApiKeys()
      }
      addToast({
        title: 'Key Revoked',
        description: `API key "${keyToRevoke.name}" has been revoked.`,
        type: 'warning',
      })
    } catch {
      addToast({
        title: 'Revocation Failed',
        description: 'Could not revoke API key.',
        type: 'error',
      })
    } finally {
      setKeyToRevoke(null)
    }
  }

  const handleRotateKey = async () => {
    if (!keyToRotate) return
    setIsRotatingKey(true)
    try {
      if (mode === 'demo') {
        const fakeKey = `whkey_${Math.random().toString(36).substring(2)}${Math.random().toString(36).substring(2)}`
        setCreatedKeyRaw(fakeKey)
        setApiKeys((prev) =>
          prev.map((k) =>
            k.id === keyToRotate.id
              ? {
                ...k,
                keyPrefix: fakeKey.substring(0, 12),
                createdAt: new Date().toISOString(),
                lastUsedAt: null,
                revokedAt: null,
              }
              : k
          )
        )
      } else {
        const res = await authApi.rotateApiKey(keyToRotate.id)
        setCreatedKeyRaw(res.apiKey)
        await loadApiKeys()
      }
      setNewKeyModalOpen(true)
      addToast({
        title: 'API Key Rotated',
        description: `API key "${keyToRotate.name}" has been rotated with a new secret.`,
        type: 'success',
      })
    } catch {
      addToast({
        title: 'Rotation Failed',
        description: 'Could not rotate API key.',
        type: 'error',
      })
    } finally {
      setIsRotatingKey(false)
      setKeyToRotate(null)
    }
  }

  const handleInviteMember = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!inviteEmail.trim()) return

    setIsInviting(true)
    try {
      if (mode === 'demo') {
        mockStore.inviteMember(inviteEmail.trim(), inviteRole)
        setMembers(mockStore.getMembers())
      } else {
        await authApi.inviteMember(inviteEmail.trim(), inviteRole)
        await loadMembers()
      }
      addToast({
        title: 'Member Invited',
        description: `Invited ${inviteEmail.trim()} as ${inviteRole}.`,
        type: 'success',
      })
      setInviteEmail('')
      setInviteModalOpen(false)
    } catch {
      addToast({
        title: 'Invite Failed',
        description: 'Could not invite workspace member.',
        type: 'error',
      })
    } finally {
      setIsInviting(false)
    }
  }

  const handleUpdateMemberRole = async (userId: string, newRole: string) => {
    try {
      if (mode === 'demo') {
        mockStore.updateMemberRole(userId, newRole as WorkspaceMember['role'])
        setMembers(mockStore.getMembers())
      } else {
        await authApi.updateMemberRole(userId, newRole)
        await loadMembers()
      }
      addToast({
        title: 'Role Updated',
        description: `Member role changed to ${newRole}.`,
        type: 'success',
      })
    } catch {
      addToast({
        title: 'Role Update Failed',
        description: 'Could not update member role.',
        type: 'error',
      })
    }
  }

  const handleRemoveMember = async () => {
    if (!memberToRemove) return
    try {
      const targetId = memberToRemove.userId || memberToRemove.id
      if (mode === 'demo') {
        mockStore.removeMember(targetId)
        setMembers(mockStore.getMembers())
      } else {
        await authApi.removeMember(targetId)
        await loadMembers()
      }
      addToast({
        title: 'Member Removed',
        description: `${memberToRemove.fullName || memberToRemove.email} removed from workspace.`,
        type: 'info',
      })
    } catch {
      addToast({
        title: 'Removal Failed',
        description: 'Could not remove member.',
        type: 'error',
      })
    } finally {
      setMemberToRemove(null)
    }
  }

  const handleAcknowledgeAlert = async (id: string) => {
    setTriageLoadingId(id)
    try {
      if (mode === 'demo') {
        mockStore.acknowledgeSecurityAlert(id)
      } else {
        await authApi.acknowledgeSecurityAlert(id)
      }
      await loadSecurityAlerts()
      addToast({
        title: 'Alert Acknowledged',
        description: 'Security alert status updated to ACKNOWLEDGED.',
        type: 'info',
      })
    } catch {
      addToast({
        title: 'Action Failed',
        description: 'Could not acknowledge security alert.',
        type: 'error',
      })
    } finally {
      setTriageLoadingId(null)
    }
  }

  const handleResolveAlert = async (id: string) => {
    setTriageLoadingId(id)
    try {
      if (mode === 'demo') {
        mockStore.resolveSecurityAlert(id)
      } else {
        await authApi.resolveSecurityAlert(id)
      }
      await loadSecurityAlerts()
      addToast({
        title: 'Alert Resolved',
        description: 'Security alert marked as RESOLVED.',
        type: 'success',
      })
    } catch {
      addToast({
        title: 'Action Failed',
        description: 'Could not resolve security alert.',
        type: 'error',
      })
    } finally {
      setTriageLoadingId(null)
    }
  }

  return (
    <div className="space-y-6 text-left max-w-4xl">
      {/* Page Header */}
      <PageHeader
        title="Platform Settings"
        description="Configure backend API endpoints, authentication keys, tenant preferences, and inspect engine tunables."
      />

      {/* Mode Configuration Card */}
      <Card>
        <CardHeader className="bg-[#F7F6F2] border-b border-[#E7E8EC] py-3.5">
          <CardTitle>Environment Operation Mode</CardTitle>
          <p className="text-xs text-[#64748B]">
            Switch between interactive simulated demo data and live backend API communication.
          </p>
        </CardHeader>
        <CardContent className="space-y-4 p-4 sm:p-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {demoModeAllowed ? (
              <div
                onClick={() => setMode('demo')}
                className={`p-4 rounded-xl border-2 transition-all cursor-pointer ${mode === 'demo'
                  ? 'border-[#5277D9] bg-[#EAF0FF]/50'
                  : 'border-[#E7E8EC] hover:border-[#D1D5DB] bg-white'
                  }`}
              >
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2 font-semibold text-[#202938] text-sm">
                    <Sparkles className="w-4 h-4 text-[#5277D9]" />
                    <span>Demo Mode</span>
                  </div>
                  {mode === 'demo' && (
                    <span className="text-2xs font-semibold px-2 py-0.5 rounded-full bg-[#5277D9] text-white">
                      Active
                    </span>
                  )}
                </div>
                <p className="text-xs text-[#64748B]">
                  Uses in-memory reactive fixtures matching the database schema. Ideal for frontend exploration,
                  UI development, and demos when backend is offline.
                </p>
              </div>
            ) : (
              <div
                className="p-4 rounded-xl border-2 border-[#E7E8EC] bg-[#F7F6F2] opacity-75 cursor-not-allowed"
                aria-disabled="true"
              >
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2 font-semibold text-[#64748B] text-sm">
                    <Sparkles className="w-4 h-4 text-[#64748B]" />
                    <span>Demo Mode</span>
                  </div>
                  <span className="text-2xs font-semibold px-2 py-0.5 rounded-full bg-[#E7E8EC] text-[#64748B]">
                    Disabled in Production
                  </span>
                </div>
                <p className="text-xs text-[#64748B]">
                  Simulated fixtures are disabled in production builds. Set explicit development configuration to test offline.
                </p>
              </div>
            )}

            <div
              onClick={() => setMode('live')}
              className={`p-4 rounded-xl border-2 transition-all cursor-pointer ${mode === 'live' || !demoModeAllowed
                ? 'border-[#159B78] bg-[#159B78]/10'
                : 'border-[#E7E8EC] hover:border-[#D1D5DB] bg-white'
                }`}
            >
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2 font-semibold text-[#202938] text-sm">
                  <Radio className="w-4 h-4 text-[#159B78]" />
                  <span>Live API Mode</span>
                </div>
                {(mode === 'live' || !demoModeAllowed) && (
                  <span className="text-2xs font-semibold px-2 py-0.5 rounded-full bg-[#159B78] text-white">
                    Active
                  </span>
                )}
              </div>
              <p className="text-xs text-[#64748B]">
                Connects directly to the HookForge backend server via HTTP. Communicates with live
                controllers, PostgreSQL queues, and Actuator health probes.
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Workspace & Account Details Card */}
      <Card>
        <CardHeader className="bg-[#F7F6F2] border-b border-[#E7E8EC] py-3.5 flex flex-row items-center justify-between">
          <div>
            <CardTitle>Workspace & Account Details</CardTitle>
            <p className="text-xs text-[#64748B]">Active tenant context and role memberships</p>
          </div>
          {currentWorkspace && (
            <span className="text-2xs font-semibold px-2.5 py-1 rounded-full bg-[#EAF0FF] text-[#5277D9] border border-[#DCE5FA]">
              {currentWorkspace.role}
            </span>
          )}
        </CardHeader>
        <CardContent className="space-y-4 text-xs p-4 sm:p-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="p-3 bg-[#F7F6F2] rounded-lg border border-[#E7E8EC]">
              <div className="flex items-center gap-2 text-[#64748B] mb-1">
                <Building className="w-3.5 h-3.5" />
                <span>Current Workspace</span>
              </div>
              <span className="font-semibold text-[#202938] text-sm">
                {currentWorkspace?.name || MOCK_TENANT.name}
              </span>
            </div>

            <div className="p-3 bg-[#F7F6F2] rounded-lg border border-[#E7E8EC]">
              <div className="flex items-center gap-2 text-[#64748B] mb-1">
                <UserIcon className="w-3.5 h-3.5" />
                <span>Signed-in User</span>
              </div>
              <span className="font-semibold text-[#202938]">
                {user ? `${user.fullName} (${user.email})` : 'Developer Admin'}
              </span>
            </div>

            <div className="p-3 bg-[#F7F6F2] rounded-lg border border-[#E7E8EC] sm:col-span-2">
              <span className="text-[#64748B] block mb-1">Workspace Tenant ID</span>
              <span className="font-mono text-2xs text-[#202938] break-all select-all">
                {currentWorkspace?.id || MOCK_TENANT.id}
              </span>
            </div>
          </div>

          {workspaces.length > 1 && (
            <div className="pt-2">
              <label className="text-xs font-semibold text-[#202938] block mb-1.5">
                Switch Active Workspace
              </label>
              <div className="flex flex-wrap gap-2">
                {workspaces.map((ws) => (
                  <button
                    key={ws.id}
                    type="button"
                    onClick={() => switchWorkspace(ws.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${ws.id === currentWorkspace?.id
                      ? 'bg-[#5277D9] text-white border-[#5277D9]'
                      : 'bg-white text-[#64748B] border-[#E7E8EC] hover:bg-[#F7F6F2]'
                      }`}
                  >
                    {ws.name} ({ws.role})
                  </button>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Workspace API Keys Management Card */}
      <Card>
        <CardHeader className="bg-[#F7F6F2] border-b border-[#E7E8EC] py-3.5 flex flex-row items-center justify-between">
          <div>
            <CardTitle>Workspace API Keys</CardTitle>
            <p className="text-xs text-[#64748B]">
              Authenticate external webhook senders via <code className="font-mono text-[#202938]">Authorization: Bearer &lt;key&gt;</code> or <code className="font-mono text-[#202938]">X-Api-Key</code>
            </p>
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => {
              setCreatedKeyRaw(null)
              setNewKeyName('')
              setNewKeyModalOpen(true)
            }}
            leftIcon={<Plus className="w-3.5 h-3.5" />}
          >
            Generate Key
          </Button>
        </CardHeader>
        <CardContent className="p-4 sm:p-5">
          {isLoadingKeys ? (
            <div className="py-6 text-center text-xs text-[#64748B]">Loading workspace API keys...</div>
          ) : apiKeys.length === 0 ? (
            <div className="py-6 text-center text-xs text-[#64748B] space-y-1">
              <p className="font-semibold text-[#202938]">No API Keys Found</p>
              <p>Generate an API key to send webhooks to HookForge endpoints.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#F7F6F2] border-b border-[#E7E8EC] text-[#64748B] font-semibold">
                  <tr>
                    <th className="py-2.5 px-3">Key Name</th>
                    <th className="py-2.5 px-3">Prefix</th>
                    <th className="py-2.5 px-3">Created</th>
                    <th className="py-2.5 px-3">Last Used</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E7E8EC]">
                  {apiKeys.map((keyItem) => {
                    const isRevoked = Boolean(keyItem.revokedAt)
                    return (
                      <tr key={keyItem.id} className="hover:bg-[#F7F6F2]/60 transition-colors">
                        <td className="py-2.5 px-3 font-semibold text-[#202938]">{keyItem.name}</td>
                        <td className="py-2.5 px-3 font-mono text-[#64748B]">{keyItem.keyPrefix}••••••••</td>
                        <td className="py-2.5 px-3 text-[#64748B]">{formatRelativeTime(keyItem.createdAt)}</td>
                        <td className="py-2.5 px-3 text-[#64748B]">
                          {keyItem.lastUsedAt ? formatRelativeTime(keyItem.lastUsedAt) : 'Never'}
                        </td>
                        <td className="py-2.5 px-3">
                          <span
                            className={`px-2 py-0.5 rounded-full text-3xs font-semibold ${isRevoked
                              ? 'bg-[#FDF1F0] text-[#E76B64] border border-[#E76B64]/20'
                              : 'bg-[#E8F8F3] text-[#159B78] border border-[#159B78]/20'
                              }`}
                          >
                            {isRevoked ? 'Revoked' : 'Active'}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          {!isRevoked && (
                            <div className="flex items-center justify-end gap-2.5">
                              <button
                                type="button"
                                onClick={() => setKeyToRotate(keyItem)}
                                className="text-xs text-[#5277D9] hover:text-[#3B5CB8] hover:underline cursor-pointer inline-flex items-center gap-1"
                              >
                                <RotateCw className="w-3 h-3" />
                                Rotate
                              </button>
                              <button
                                type="button"
                                onClick={() => setKeyToRevoke(keyItem)}
                                className="text-xs text-[#E76B64] hover:text-[#D9564F] hover:underline cursor-pointer"
                              >
                                Revoke
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Workspace Members & Role-Based Access Control Card */}
      <Card>
        <CardHeader className="bg-[#F7F6F2] border-b border-[#E7E8EC] py-3.5 flex flex-row items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Users className="w-4 h-4 text-[#5277D9]" />
              <span>Workspace Members & Access Control</span>
            </CardTitle>
            <p className="text-xs text-[#64748B]">
              Manage team members, roles (Owner, Admin, Developer, Viewer), and tenant permissions.
            </p>
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => {
              setInviteEmail('')
              setInviteRole('DEVELOPER')
              setInviteModalOpen(true)
            }}
            leftIcon={<Plus className="w-3.5 h-3.5" />}
          >
            Invite Member
          </Button>
        </CardHeader>
        <CardContent className="p-4 sm:p-5">
          {isLoadingMembers ? (
            <div className="py-6 text-center text-xs text-[#64748B]">Loading workspace members...</div>
          ) : members.length === 0 ? (
            <div className="py-6 text-center text-xs text-[#64748B]">No members found in this workspace.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#F7F6F2] border-b border-[#E7E8EC] text-[#64748B] font-semibold">
                  <tr>
                    <th className="py-2.5 px-3">Member</th>
                    <th className="py-2.5 px-3">Role</th>
                    <th className="py-2.5 px-3">Joined</th>
                    <th className="py-2.5 px-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E7E8EC]">
                  {members.map((m) => {
                    const isOwner = m.role === 'OWNER'
                    return (
                      <tr key={m.id || m.userId} className="hover:bg-[#F7F6F2]/60 transition-colors">
                        <td className="py-2.5 px-3">
                          <div className="flex items-center gap-2.5">
                            <div className="w-7 h-7 rounded-full bg-[#EAF0FF] text-[#5277D9] flex items-center justify-center font-bold text-xs uppercase">
                              {(m.fullName || m.email || 'M').substring(0, 1)}
                            </div>
                            <div>
                              <div className="font-semibold text-[#202938]">{m.fullName || 'Workspace Member'}</div>
                              <div className="text-2xs text-[#64748B] font-mono">{m.email}</div>
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 px-3">
                          {isOwner ? (
                            <span className="px-2.5 py-0.5 rounded-full text-3xs font-semibold bg-[#EAF0FF] text-[#5277D9] border border-[#DCE5FA]">
                              OWNER
                            </span>
                          ) : (
                            <select
                              value={m.role}
                              onChange={(e) => handleUpdateMemberRole(m.userId || m.id, e.target.value)}
                              className="text-xs bg-white border border-[#E7E8EC] rounded-lg px-2 py-1 text-[#202938] font-medium focus:outline-none focus:border-[#5277D9]"
                            >
                              <option value="ADMIN">ADMIN</option>
                              <option value="DEVELOPER">DEVELOPER</option>
                              <option value="VIEWER">VIEWER</option>
                            </select>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-[#64748B]">
                          {m.joinedAt ? formatRelativeTime(m.joinedAt) : 'Recently'}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          {!isOwner && (
                            <button
                              type="button"
                              onClick={() => setMemberToRemove(m)}
                              className="text-xs text-[#E76B64] hover:text-[#D9564F] hover:underline cursor-pointer inline-flex items-center gap-1"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              Remove
                            </button>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Security Alerts & Anomaly Detection Card */}
      <Card>
        <CardHeader className="bg-[#F7F6F2] border-b border-[#E7E8EC] py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Shield className="w-4 h-4 text-[#159B78]" />
              <span>Security Alerts & Anomaly Detection</span>
            </CardTitle>
            <p className="text-xs text-[#64748B]">
              Automated anomaly scoring, brute-force mitigation, revoked key tracking, and security posture.
            </p>
          </div>
          {securitySummary && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="px-2 py-0.5 rounded-full text-3xs font-semibold bg-[#FDF1F0] text-[#E76B64] border border-[#E76B64]/30">
                Critical: {securitySummary.critical_count}
              </span>
              <span className="px-2 py-0.5 rounded-full text-3xs font-semibold bg-[#FFF8E6] text-[#D97706] border border-[#D97706]/30">
                High: {securitySummary.high_count}
              </span>
              <span className="px-2 py-0.5 rounded-full text-3xs font-semibold bg-[#FEFCE8] text-[#CA8A04] border border-[#CA8A04]/30">
                Medium: {securitySummary.medium_count}
              </span>
              <span className="px-2 py-0.5 rounded-full text-3xs font-semibold bg-[#EFF6FF] text-[#2563EB] border border-[#2563EB]/30">
                Low: {securitySummary.low_count}
              </span>
            </div>
          )}
        </CardHeader>
        <CardContent className="p-4 sm:p-5">
          {isLoadingAlerts ? (
            <div className="py-6 text-center text-xs text-[#64748B]">Loading security alerts...</div>
          ) : securityAlerts.length === 0 ? (
            <div className="py-6 text-center text-xs text-[#64748B] space-y-1">
              <div className="flex items-center justify-center gap-1.5 text-[#159B78] font-semibold">
                <CheckCircle2 className="w-4 h-4" />
                <span>All Security Postures Clear</span>
              </div>
              <p>No active anomalies or suspicious activities detected in this workspace.</p>
            </div>
          ) : (
            <div className="space-y-3">
              {securityAlerts.map((alert) => {
                const isCritical = alert.severity === 'CRITICAL'
                const isHigh = alert.severity === 'HIGH'
                const isMedium = alert.severity === 'MEDIUM'
                const isResolved = alert.status === 'RESOLVED'

                return (
                  <div
                    key={alert.id}
                    className={`p-3.5 rounded-xl border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${isResolved
                      ? 'bg-[#F7F6F2] border-[#E7E8EC] opacity-75'
                      : isCritical
                        ? 'bg-[#FDF1F0] border-[#E76B64]/30'
                        : isHigh
                          ? 'bg-[#FFF8E6] border-[#D97706]/30'
                          : isMedium
                            ? 'bg-[#FEFCE8] border-[#CA8A04]/30'
                            : 'bg-white border-[#E7E8EC]'
                      }`}
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`px-2 py-0.5 rounded-full text-3xs font-bold ${isCritical
                            ? 'bg-[#E76B64] text-white'
                            : isHigh
                              ? 'bg-[#D97706] text-white'
                              : isMedium
                                ? 'bg-[#CA8A04] text-white'
                                : 'bg-[#5277D9] text-white'
                            }`}
                        >
                          {alert.severity}
                        </span>
                        <span className="font-semibold text-[#202938] text-sm">{alert.title}</span>
                        {alert.occurrence_count > 1 && (
                          <span className="px-1.5 py-0.2 rounded-full text-3xs font-bold bg-[#202938] text-white">
                            {alert.occurrence_count}x detected
                          </span>
                        )}
                        <span
                          className={`px-2 py-0.5 rounded-full text-3xs font-semibold ${alert.status === 'ACTIVE'
                            ? 'bg-[#FDF1F0] text-[#E76B64]'
                            : alert.status === 'ACKNOWLEDGED'
                              ? 'bg-[#FFF8E6] text-[#D97706]'
                              : 'bg-[#E8F8F3] text-[#159B78]'
                            }`}
                        >
                          {alert.status}
                        </span>
                      </div>
                      <p className="text-[#64748B] leading-relaxed">{alert.description}</p>
                      <div className="text-2xs text-[#64748B] flex items-center gap-3 pt-1">
                        <span>First seen: {formatRelativeTime(alert.created_at)}</span>
                        <span>Updated: {formatRelativeTime(alert.updated_at)}</span>
                      </div>
                    </div>

                    {!isResolved && (
                      <div className="flex items-center gap-2 shrink-0 self-start sm:self-center">
                        {alert.status === 'ACTIVE' && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={triageLoadingId === alert.id}
                            onClick={() => handleAcknowledgeAlert(alert.id)}
                            className="text-2xs py-1 px-2.5"
                          >
                            Acknowledge
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          disabled={triageLoadingId === alert.id}
                          onClick={() => handleResolveAlert(alert.id)}
                          className="text-2xs py-1 px-2.5 bg-[#159B78] hover:bg-[#118164] border-[#159B78]"
                        >
                          Resolve
                        </Button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Workspace Audit Logs Card */}
      <Card>
        <CardHeader className="bg-[#F7F6F2] border-b border-[#E7E8EC] py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-[#5277D9]" />
              <span>Workspace Audit Logs</span>
            </CardTitle>
            <p className="text-xs text-[#64748B]">
              Immutable event history of endpoint modifications, delivery replays, member role changes, and key lifecycles.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-[#64748B]">Action:</label>
            <select
              value={auditActionFilter}
              onChange={(e) => setAuditActionFilter(e.target.value)}
              className="text-xs bg-white border border-[#E7E8EC] rounded-lg px-2.5 py-1 text-[#202938] font-medium focus:outline-none focus:border-[#5277D9]"
            >
              <option value="">All Actions</option>
              <option value="ENDPOINT_CREATED">ENDPOINT_CREATED</option>
              <option value="ENDPOINT_UPDATED">ENDPOINT_UPDATED</option>
              <option value="ENDPOINT_DELETED">ENDPOINT_DELETED</option>
              <option value="DELIVERY_REPLAY_TRIGGERED">DELIVERY_REPLAY_TRIGGERED</option>
              <option value="API_KEY_CREATED">API_KEY_CREATED</option>
              <option value="API_KEY_ROTATED">API_KEY_ROTATED</option>
              <option value="API_KEY_REVOKED">API_KEY_REVOKED</option>
              <option value="MEMBER_INVITED">MEMBER_INVITED</option>
              <option value="MEMBER_ROLE_UPDATED">MEMBER_ROLE_UPDATED</option>
              <option value="MEMBER_REMOVED">MEMBER_REMOVED</option>
              <option value="SECURITY_ALERT_RESOLVED">SECURITY_ALERT_RESOLVED</option>
            </select>
          </div>
        </CardHeader>
        <CardContent className="p-4 sm:p-5">
          {isLoadingAudit ? (
            <div className="py-6 text-center text-xs text-[#64748B]">Loading audit logs...</div>
          ) : auditLogs.length === 0 ? (
            <div className="py-6 text-center text-xs text-[#64748B]">No audit events found for selected filter.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#F7F6F2] border-b border-[#E7E8EC] text-[#64748B] font-semibold">
                  <tr>
                    <th className="py-2.5 px-3">Timestamp</th>
                    <th className="py-2.5 px-3">Action</th>
                    <th className="py-2.5 px-3">Actor</th>
                    <th className="py-2.5 px-3">Resource</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3 text-right">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E7E8EC]">
                  {auditLogs.map((log) => {
                    const isExpanded = expandedAuditId === log.id
                    const isSuccess = log.status === 'SUCCESS'

                    return (
                      <React.Fragment key={log.id}>
                        <tr className="hover:bg-[#F7F6F2]/60 transition-colors">
                          <td className="py-2.5 px-3 text-[#64748B] whitespace-nowrap">
                            {formatRelativeTime(log.created_at)}
                          </td>
                          <td className="py-2.5 px-3">
                            <span className="px-2 py-0.5 rounded-full text-3xs font-semibold bg-[#EAF0FF] text-[#5277D9] border border-[#DCE5FA]">
                              {log.action}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-[#202938] font-mono text-2xs">
                            {log.actor_email || log.actor_type || 'SYSTEM'}
                          </td>
                          <td className="py-2.5 px-3 text-[#64748B]">
                            <span className="font-semibold text-[#202938]">{log.resource_type}</span>
                            {log.resource_id && (
                              <span className="font-mono text-2xs text-[#64748B] ml-1.5">
                                ({log.resource_id.substring(0, 8)}...)
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3">
                            <span
                              className={`px-2 py-0.5 rounded-full text-3xs font-semibold ${isSuccess
                                ? 'bg-[#E8F8F3] text-[#159B78] border border-[#159B78]/20'
                                : 'bg-[#FDF1F0] text-[#E76B64] border border-[#E76B64]/20'
                                }`}
                            >
                              {log.status}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <button
                              type="button"
                              onClick={() => setExpandedAuditId(isExpanded ? null : log.id)}
                              className="text-xs text-[#5277D9] hover:text-[#3B5CB8] hover:underline cursor-pointer inline-flex items-center gap-1"
                            >
                              {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                              {isExpanded ? 'Hide' : 'Inspect'}
                            </button>
                          </td>
                        </tr>
                        {isExpanded && log.details && (
                          <tr className="bg-[#F7F6F2]/40">
                            <td colSpan={6} className="p-3 text-2xs font-mono">
                              <pre className="p-2.5 bg-white border border-[#E7E8EC] rounded-lg overflow-x-auto text-[#202938]">
                                {JSON.stringify(log.details, null, 2)}
                              </pre>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Backend API Connection Configuration */}
      <Card>
        <CardHeader className="bg-[#F7F6F2] border-b border-[#E7E8EC] py-3.5">
          <CardTitle>Backend Server & Dev Credentials</CardTitle>
          <p className="text-xs text-[#64748B]">
            Configure the target server URL and global credentials used for local developer overrides.
          </p>
        </CardHeader>
        <CardContent className="p-4 sm:p-5">
          <form onSubmit={handleSaveConnection} className="space-y-4">
            <Input
              label="Backend Base URL"
              placeholder="http://localhost:8081"
              value={inputBaseUrl}
              onChange={(e) => setInputBaseUrl(e.target.value)}
              helperText="The host and port where your Express server runs (default: http://localhost:8081)."
              leftIcon={<Server className="w-4 h-4 text-[#64748B]" />}
            />

            <Input
              label="Active Workspace API Key Override (Authorization: Bearer)"
              type="password"
              placeholder="whkey_..."
              value={inputApiKey}
              onChange={(e) => setInputApiKey(e.target.value)}
              helperText="Tenant authentication token sent in Authorization headers (verified via SHA-256 hash)."
              leftIcon={<Key className="w-4 h-4 text-[#64748B]" />}
            />

            {/* Health status banner */}
            <div
              className={`p-3.5 rounded-xl border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${backendHealth.status === 'up'
                ? 'bg-[#159B78]/10 border-[#159B78]/30 text-[#159B78]'
                : backendHealth.status === 'down'
                  ? 'bg-[#E76B64]/10 border-[#E76B64]/30 text-[#E76B64]'
                  : 'bg-[#F7F6F2] border-[#E7E8EC] text-[#64748B]'
                }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                {backendHealth.status === 'up' ? (
                  <CheckCircle2 className="w-4 h-4 text-[#159B78] shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-[#E76B64] shrink-0" />
                )}
                <span className="leading-relaxed">
                  <strong>Backend Status:</strong>{' '}
                  {backendHealth.status === 'up'
                    ? 'Connected (GET /health responded 200 OK)'
                    : backendHealth.status === 'checking'
                      ? 'Checking backend /health...'
                      : backendHealth.status === 'degraded'
                        ? `Degraded (${backendHealth.error || 'Dependency degraded'})`
                        : `Offline (${backendHealth.error || 'Server not reachable'})`}
                </span>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleTestConnection}
                isLoading={isTesting}
                leftIcon={<RefreshCw className="w-3 h-3" />}
                className="self-start sm:self-auto shrink-0"
              >
                Test Health
              </Button>
            </div>

            <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setResetConfirmOpen(true)}
                className="w-full sm:w-auto text-xs text-[#E76B64] hover:text-[#D9564F] hover:bg-[#FDF1F0] hover:border-[#E76B64]/30"
              >
                Reset to Defaults
              </Button>
              <Button type="submit" variant="primary" size="sm" className="w-full sm:w-auto">
                Save API Preferences
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {/* Engine Tunables (From Reference Audit & Config) */}
      <Card>
        <CardHeader>
          <CardTitle>Platform Engine Tunables</CardTitle>
          <p className="text-xs text-[#64748B]">
            Core architecture parameters defined in <code className="text-[#202938] font-mono">src/config/index.js</code>
          </p>
        </CardHeader>
        <CardContent className="p-4 sm:p-5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div className="p-3 bg-[#F7F6F2] rounded-lg border border-[#E7E8EC] space-y-1">
              <span className="font-semibold text-[#202938]">Retry Policy</span>
              <p className="text-2xs text-[#64748B]">Max attempts: 8</p>
              <p className="text-2xs text-[#64748B]">Base delay: 5s (exponential)</p>
              <p className="text-2xs text-[#64748B]">Max delay ceiling: 1 hour</p>
            </div>

            <div className="p-3 bg-[#F7F6F2] rounded-lg border border-[#E7E8EC] space-y-1">
              <span className="font-semibold text-[#202938]">Dispatcher & Lease</span>
              <p className="text-2xs text-[#64748B]">Poll interval: 500ms</p>
              <p className="text-2xs text-[#64748B]">Batch size: 50 deliveries</p>
              <p className="text-2xs text-[#64748B]">Worker concurrency: 50 slots</p>
              <p className="text-2xs text-[#64748B]">Lease reaper interval: 15s</p>
            </div>

            <div className="p-3 bg-[#F7F6F2] rounded-lg border border-[#E7E8EC] space-y-1">
              <span className="font-semibold text-[#202938]">Circuit Breaker</span>
              <p className="text-2xs text-[#64748B]">Failure threshold: 5 consecutive</p>
              <p className="text-2xs text-[#64748B]">Open duration: 1 minute</p>
              <p className="text-2xs text-[#64748B]">State: Persistent in PostgreSQL</p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Generate API Key Modal */}
      {newKeyModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full border border-[#E7E8EC] shadow-2xl overflow-hidden text-[#202938]">
            <div className="p-5 border-b border-[#E7E8EC] bg-[#F7F6F2]/50 flex items-center justify-between">
              <h3 className="font-bold text-sm text-[#202938]">
                {createdKeyRaw ? 'API Key Generated' : 'Generate Workspace API Key'}
              </h3>
              <button
                type="button"
                onClick={() => setNewKeyModalOpen(false)}
                className="text-[#64748B] hover:text-[#202938] text-sm"
              >
                ✕
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              {createdKeyRaw ? (
                <div className="space-y-4">
                  <div className="p-3.5 bg-[#E8F8F3] border border-[#159B78]/30 rounded-xl space-y-2">
                    <div className="flex items-center gap-2 font-semibold text-[#159B78]">
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Key created successfully!</span>
                    </div>
                    <p className="text-[#64748B] leading-relaxed">
                      Copy this API key now. For your security, HookForge only stores a SHA-256 hash and
                      will not display this secret key again.
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      readOnly
                      value={createdKeyRaw}
                      className="flex-1 p-2.5 font-mono text-2xs bg-[#F7F6F2] border border-[#E7E8EC] rounded-lg select-all"
                    />
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      onClick={handleCopyKey}
                      leftIcon={copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    >
                      {copied ? 'Copied' : 'Copy'}
                    </Button>
                  </div>

                  <div className="pt-2 flex justify-end">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setNewKeyModalOpen(false)}
                    >
                      Done
                    </Button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleGenerateKey} className="space-y-4">
                  <Input
                    label="Key Identifier Name"
                    placeholder="e.g. Production Ingestion Service"
                    value={newKeyName}
                    onChange={(e) => setNewKeyName(e.target.value)}
                    helperText="A recognizable label to distinguish where this key is used."
                    required
                  />

                  <div className="flex items-center justify-end gap-2 pt-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setNewKeyModalOpen(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      isLoading={isGeneratingKey}
                      disabled={!newKeyName.trim()}
                    >
                      Generate Key
                    </Button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Dialog for Revoking Key */}
      <ConfirmationDialog
        isOpen={Boolean(keyToRevoke)}
        onClose={() => setKeyToRevoke(null)}
        onConfirm={handleRevokeKey}
        title="Revoke Workspace API Key?"
        description={`Are you sure you want to revoke the key "${keyToRevoke?.name}" (${keyToRevoke?.keyPrefix}••••)? External webhook senders using this key will immediately be rejected with 401 Unauthorized.`}
        confirmText="Revoke API Key"
        cancelText="Cancel"
        variant="danger"
      />

      {/* Confirmation Dialog for Rotating Key */}
      <ConfirmationDialog
        isOpen={Boolean(keyToRotate)}
        onClose={() => setKeyToRotate(null)}
        onConfirm={handleRotateKey}
        title="Rotate Workspace API Key?"
        description={`Rotating the key "${keyToRotate?.name}" will immediately revoke the existing secret and generate a new key with identical permissions. Any clients using the old secret must update to the new key immediately.`}
        confirmText={isRotatingKey ? 'Rotating...' : 'Rotate Key'}
        cancelText="Cancel"
        variant="warning"
      />

      {/* Confirmation Dialog for Removing Member */}
      <ConfirmationDialog
        isOpen={Boolean(memberToRemove)}
        onClose={() => setMemberToRemove(null)}
        onConfirm={handleRemoveMember}
        title="Remove Member from Workspace?"
        description={`Are you sure you want to remove ${memberToRemove?.fullName || memberToRemove?.email} from this workspace? They will lose access to all endpoints, deliveries, and configuration immediately.`}
        confirmText="Remove Member"
        cancelText="Cancel"
        variant="danger"
      />

      {/* Invite Member Modal */}
      {inviteModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full border border-[#E7E8EC] shadow-2xl overflow-hidden text-[#202938]">
            <div className="p-5 border-b border-[#E7E8EC] bg-[#F7F6F2]/50 flex items-center justify-between">
              <h3 className="font-bold text-sm text-[#202938]">Invite Team Member</h3>
              <button
                type="button"
                onClick={() => setInviteModalOpen(false)}
                className="text-[#64748B] hover:text-[#202938] text-sm"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleInviteMember} className="p-5 space-y-4 text-xs">
              <Input
                label="Member Email Address"
                type="email"
                placeholder="colleague@example.com"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                helperText="Invitation and workspace access will be assigned to this email address."
                required
              />

              <div>
                <label className="text-xs font-semibold text-[#202938] block mb-1.5">Workspace Role</label>
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as any)}
                  className="w-full text-xs bg-white border border-[#E7E8EC] rounded-lg px-3 py-2 text-[#202938] font-medium focus:outline-none focus:border-[#5277D9]"
                >
                  <option value="DEVELOPER">DEVELOPER (Manage endpoints, replay webhooks, view logs)</option>
                  <option value="ADMIN">ADMIN (Full management of keys, members, settings)</option>
                  <option value="VIEWER">VIEWER (Read-only observation of deliveries and analytics)</option>
                </select>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setInviteModalOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  isLoading={isInviting}
                  disabled={!inviteEmail.trim()}
                >
                  Send Invitation
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirmation Dialog for Resetting Settings to Defaults */}
      <ConfirmationDialog
        isOpen={resetConfirmOpen}
        onClose={() => setResetConfirmOpen(false)}
        onConfirm={handleResetSettings}
        title="Reset API Configuration?"
        description="Are you sure you want to reset your API connection settings to defaults? This will restore the base URL to http://localhost:8081 and clear your stored API key."
        confirmText="Reset to Defaults"
        cancelText="Cancel"
        variant="warning"
      />
    </div>
  )
}
