import { apiClient } from './client'
import type {
  ApiKeyItem,
  AuthSession,
  WorkspaceSwitchResponse,
  RegisterInput,
  LoginInput,
  WorkspaceMember,
  AuditLogItem,
  SecurityAlertItem,
  SecuritySummary,
} from '../types/auth'

export async function registerUser(input: RegisterInput): Promise<AuthSession> {
  const res = await apiClient.post<AuthSession>('/auth/register', input)
  // Session authentication uses HttpOnly cookies (credentials: 'include'); never persist tokens or API keys in localStorage.
  apiClient.clearAuthCredentials?.()
  if (res?.currentWorkspace?.id && typeof window !== 'undefined') {
    window.localStorage.setItem('hookforge_workspace_id', res.currentWorkspace.id)
  }
  return res
}

export async function loginUser(input: LoginInput): Promise<AuthSession> {
  const res = await apiClient.post<AuthSession>('/auth/login', input)
  apiClient.clearAuthCredentials?.()
  if (res?.currentWorkspace?.id && typeof window !== 'undefined') {
    window.localStorage.setItem('hookforge_workspace_id', res.currentWorkspace.id)
  }
  return res
}

export async function logoutUser(): Promise<{ success: boolean }> {
  try {
    await apiClient.post<{ success: boolean }>('/auth/logout', {})
  } catch {
    // Graceful fallback if network drops
  } finally {
    apiClient.clearAuthCredentials?.()
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem('hookforge_session_token')
      window.localStorage.removeItem('hookforge_workspace_id')
      window.localStorage.removeItem('hookforge_api_key')
    }
  }
  return { success: true }
}

export async function fetchCurrentUser(): Promise<AuthSession> {
  // Session restoration runs on every page load; allow time for backend cold starts.
  return apiClient.get<AuthSession>('/auth/me', { timeoutMs: 60000 })
}

export async function requestPasswordReset(email: string): Promise<{ message: string }> {
  return apiClient.post<{ message: string }>('/auth/password-reset/request', { email })
}

export async function confirmPasswordReset(
  token: string,
  newPassword: string
): Promise<{ success: boolean; message: string }> {
  return apiClient.post<{ success: boolean; message: string }>('/auth/password-reset/confirm', {
    token,
    newPassword,
  })
}

export async function switchActiveWorkspace(workspaceId: string): Promise<WorkspaceSwitchResponse> {
  const res = await apiClient.post<WorkspaceSwitchResponse>('/auth/switch-workspace', { workspaceId })
  if (res?.currentWorkspace?.id && typeof window !== 'undefined') {
    window.localStorage.setItem('hookforge_workspace_id', res.currentWorkspace.id)
  }
  return res
}

export async function fetchApiKeys(): Promise<ApiKeyItem[]> {
  const res = await apiClient.get<{ apiKeys: ApiKeyItem[] }>('/auth/api-keys')
  return res.apiKeys || []
}

interface RawApiKeyResponse extends Partial<ApiKeyItem> {
  rawApiKey?: string
  apiKey?: string
  keyItem?: ApiKeyItem
}

export async function createApiKey(name: string): Promise<{ apiKey: string; keyItem?: ApiKeyItem }> {
  const res = await apiClient.post<RawApiKeyResponse>('/auth/api-keys', { name })
  return {
    apiKey: res.rawApiKey || res.apiKey || '',
    keyItem: res.keyItem || (res.id ? (res as ApiKeyItem) : undefined),
  }
}

export async function rotateApiKey(keyId: string, name?: string): Promise<{ apiKey: string; keyItem?: ApiKeyItem }> {
  const res = await apiClient.post<RawApiKeyResponse>(`/auth/api-keys/${keyId}/rotate`, { name })
  return {
    apiKey: res.rawApiKey || res.apiKey || '',
    keyItem: res.keyItem || (res.id ? (res as ApiKeyItem) : undefined),
  }
}

export async function revokeApiKey(keyId: string): Promise<{ success: boolean; id: string }> {
  return apiClient.delete<{ success: boolean; id: string }>(`/auth/api-keys/${keyId}`)
}

interface RawMemberRecord {
  id: string
  user_id?: string
  userId?: string
  tenant_id?: string
  tenantId?: string
  role: WorkspaceMember['role']
  joined_at?: string
  joinedAt?: string
  created_at?: string
  full_name?: string
  fullName?: string
  email?: string
  user_status?: string
  userStatus?: string
  user?: {
    id?: string
    fullName?: string
    full_name?: string
    email?: string
    status?: string
  }
}

export async function fetchMembers(): Promise<WorkspaceMember[]> {
  const res = await apiClient.get<{ members: RawMemberRecord[] }>('/auth/members')
  return (res.members || []).map((m) => ({
    id: m.id,
    userId: m.user_id || m.userId || '',
    tenantId: m.tenant_id || m.tenantId || '',
    role: m.role,
    joinedAt: m.joined_at || m.joinedAt || m.created_at || new Date().toISOString(),
    fullName: m.full_name || m.fullName || 'Member',
    email: m.email || '',
    userStatus: m.user_status || m.userStatus || 'ACTIVE',
  }))
}

export async function inviteMember(email: string, role = 'DEVELOPER'): Promise<WorkspaceMember> {
  const res = await apiClient.post<RawMemberRecord>('/auth/members', { email, role })
  return {
    id: res.id,
    userId: res.user_id || res.userId || res.user?.id || '',
    tenantId: res.tenant_id || res.tenantId || '',
    role: res.role,
    joinedAt: res.joined_at || res.created_at || new Date().toISOString(),
    fullName: res.user?.fullName || res.user?.full_name || email.split('@')[0],
    email: res.user?.email || email,
    userStatus: res.user?.status || 'ACTIVE',
  }
}

export async function updateMemberRole(userId: string, role: string): Promise<WorkspaceMember> {
  const res = await apiClient.patch<RawMemberRecord>(`/auth/members/${userId}`, { role })
  return {
    id: res.id,
    userId: res.user_id || res.userId || userId,
    tenantId: res.tenant_id || res.tenantId || '',
    role: res.role,
    joinedAt: res.created_at || new Date().toISOString(),
    fullName: '',
    email: '',
    userStatus: 'ACTIVE',
  }
}

export async function removeMember(userId: string): Promise<{ success: boolean }> {
  return apiClient.delete<{ success: boolean }>(`/auth/members/${userId}`)
}

export type AuthQueryParams = Record<string, string | number | boolean | undefined | null>

export async function fetchAuditLogs(
  params: AuthQueryParams = {}
): Promise<{ items: AuditLogItem[]; total: number }> {
  return apiClient.get<{ items: AuditLogItem[]; total: number }>('/audit-logs', { params })
}

export async function fetchSecurityAlerts(
  params: AuthQueryParams = {}
): Promise<{ items: SecurityAlertItem[]; total: number }> {
  return apiClient.get<{ items: SecurityAlertItem[]; total: number }>('/security/alerts', { params })
}

export async function fetchSecuritySummary(): Promise<SecuritySummary> {
  return apiClient.get<SecuritySummary>('/security/summary')
}

export async function acknowledgeSecurityAlert(alertId: string): Promise<SecurityAlertItem> {
  return apiClient.patch<SecurityAlertItem>(`/security/alerts/${alertId}/acknowledge`, {})
}

export async function resolveSecurityAlert(alertId: string): Promise<SecurityAlertItem> {
  return apiClient.patch<SecurityAlertItem>(`/security/alerts/${alertId}/resolve`, {})
}
