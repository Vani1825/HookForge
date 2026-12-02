export interface User {
  id: string
  fullName: string
  email: string
  status: 'ACTIVE' | 'SUSPENDED'
  emailVerifiedAt?: string | null
  createdAt?: string
}

export interface Workspace {
  id: string
  name: string
  role: 'OWNER' | 'ADMIN' | 'DEVELOPER' | 'MEMBER' | 'VIEWER'
  createdAt?: string
}

export interface WorkspaceMember {
  id: string
  userId: string
  tenantId: string
  role: 'OWNER' | 'ADMIN' | 'DEVELOPER' | 'MEMBER' | 'VIEWER'
  joinedAt: string
  fullName: string
  email: string
  userStatus: string
}

export interface ApiKeyItem {
  id: string
  name: string
  keyPrefix: string
  createdAt: string
  lastUsedAt?: string | null
  revokedAt?: string | null
}

export interface AuditLogItem {
  id: string
  tenant_id: string
  actor_id?: string | null
  actor_email?: string | null
  actor_type: 'USER' | 'API_KEY' | 'SYSTEM'
  action: string
  resource_type: string
  resource_id?: string | null
  status: 'SUCCESS' | 'FAILURE'
  details?: Record<string, any> | null
  ip_address?: string | null
  user_agent?: string | null
  created_at: string
}

export interface SecurityAlertItem {
  id: string
  tenant_id: string
  alert_type: string
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'
  title: string
  description: string
  status: 'ACTIVE' | 'ACKNOWLEDGED' | 'RESOLVED'
  occurrence_count: number
  metadata?: Record<string, any> | null
  created_at: string
  updated_at: string
  resolved_at?: string | null
  resolved_by?: string | null
}

export interface SecuritySummary {
  total_active: number
  critical_count: number
  high_count: number
  medium_count: number
  low_count: number
}

export interface AuthSession {
  user: User
  currentWorkspace: Workspace
  workspaces: Workspace[]
  sessionToken?: string
  apiKey?: string
}

export interface WorkspaceSwitchResponse {
  currentWorkspace: Workspace
  workspaces: Workspace[]
}

export interface RegisterInput {
  fullName: string
  email: string
  password: string
  workspaceName?: string
}

export interface LoginInput {
  email: string
  password: string
}
