import { apiClient } from './client'
import type {
  ApiKeyItem,
  AuthSession,
  RegisterInput,
  LoginInput,
  WorkspaceMember,
  AuditLogItem,
  SecurityAlertItem,
  SecuritySummary,
} from '../types/auth'

export async function registerUser(input: RegisterInput): Promise<AuthSession> {
  const res = await apiClient.post<AuthSession>('/auth/register', input)
  if (res.sessionToken) {
    localStorage.setItem('hookforge_session_token', res.sessionToken)
  }
  if (res.currentWorkspace?.id) {
    localStorage.setItem('hookforge_workspace_id', res.currentWorkspace.id)
  }
  if (res.apiKey) {
    localStorage.setItem('hookforge_api_key', res.apiKey)
  }
  return res
}

export async function loginUser(input: LoginInput): Promise<AuthSession> {
  const res = await apiClient.post<AuthSession>('/auth/login', input)
  if (res.sessionToken) {
    localStorage.setItem('hookforge_session_token', res.sessionToken)
  }
  if (res.currentWorkspace?.id) {
    localStorage.setItem('hookforge_workspace_id', res.currentWorkspace.id)
  }
  return res
}

export async function logoutUser(): Promise<{ success: boolean }> {
  try {
    await apiClient.post<{ success: boolean }>('/auth/logout', {})
  } catch {
    // Graceful fallback if network drops
  } finally {
    localStorage.removeItem('hookforge_session_token')
    localStorage.removeItem('hookforge_workspace_id')
    localStorage.removeItem('hookforge_api_key')
  }
  return { success: true }
}

export async function fetchCurrentUser(): Promise<AuthSession> {
  return apiClient.get<AuthSession>('/auth/me')
}

export async function switchActiveWorkspace(workspaceId: string): Promise<AuthSession> {
  const res = await apiClient.post<AuthSession>('/auth/switch-workspace', { workspaceId })
  if (res.currentWorkspace?.id) {
    localStorage.setItem('hookforge_workspace_id', res.currentWorkspace.id)
  }
  return res
}

export async function fetchApiKeys(): Promise<ApiKeyItem[]> {
  const res = await apiClient.get<{ apiKeys: ApiKeyItem[] }>('/auth/api-keys')
  return res.apiKeys || []
}

export async function createApiKey(name: string): Promise<{ apiKey: string; keyItem?: ApiKeyItem }> {
  const res = await apiClient.post<any>('/auth/api-keys', { name })
  return {
    apiKey: res.rawApiKey || res.apiKey,
    keyItem: res.keyItem || res,
  }
}

export async function rotateApiKey(keyId: string, name?: string): Promise<{ apiKey: string; keyItem?: ApiKeyItem }> {
  const res = await apiClient.post<any>(`/auth/api-keys/${keyId}/rotate`, { name })
  return {
    apiKey: res.rawApiKey || res.apiKey,
    keyItem: res.keyItem || res,
  }
}

export async function revokeApiKey(keyId: string): Promise<{ success: boolean; id: string }> {
  return apiClient.delete<{ success: boolean; id: string }>(`/auth/api-keys/${keyId}`)
}

export async function fetchMembers(): Promise<WorkspaceMember[]> {
  const res = await apiClient.get<{ members: any[] }>('/auth/members')
  return (res.members || []).map((m) => ({
    id: m.id,
    userId: m.user_id || m.userId,
    tenantId: m.tenant_id || m.tenantId,
    role: m.role,
    joinedAt: m.joined_at || m.joinedAt || m.created_at,
    fullName: m.full_name || m.fullName || 'Member',
    email: m.email || '',
    userStatus: m.user_status || m.userStatus || 'ACTIVE',
  }))
}

export async function inviteMember(email: string, role = 'DEVELOPER'): Promise<WorkspaceMember> {
  const res = await apiClient.post<any>('/auth/members', { email, role })
  return {
    id: res.id,
    userId: res.user_id || res.userId || res.user?.id,
    tenantId: res.tenant_id || res.tenantId,
    role: res.role,
    joinedAt: res.joined_at || res.created_at || new Date().toISOString(),
    fullName: res.user?.fullName || res.user?.full_name || email.split('@')[0],
    email: res.user?.email || email,
    userStatus: res.user?.status || 'ACTIVE',
  }
}

export async function updateMemberRole(userId: string, role: string): Promise<WorkspaceMember> {
  const res = await apiClient.patch<any>(`/auth/members/${userId}`, { role })
  return {
    id: res.id,
    userId: res.user_id || res.userId || userId,
    tenantId: res.tenant_id || res.tenantId,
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

export async function fetchAuditLogs(params: Record<string, any> = {}): Promise<{ items: AuditLogItem[]; total: number }> {
  const search = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      search.append(k, String(v))
    }
  }
  const queryStr = search.toString() ? `?${search.toString()}` : ''
  return apiClient.get<{ items: AuditLogItem[]; total: number }>(`/audit-logs${queryStr}`)
}

export async function fetchSecurityAlerts(params: Record<string, any> = {}): Promise<{ items: SecurityAlertItem[]; total: number }> {
  const search = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      search.append(k, String(v))
    }
  }
  const queryStr = search.toString() ? `?${search.toString()}` : ''
  return apiClient.get<{ items: SecurityAlertItem[]; total: number }>(`/security/alerts${queryStr}`)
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
