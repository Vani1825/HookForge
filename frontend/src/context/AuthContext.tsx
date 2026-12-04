import React, { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react'
import type { User, Workspace, RegisterInput, LoginInput } from '../types/auth'
import * as authApi from '../api/auth'
import { apiClient } from '../api/client'
import { useApp } from './AppContext'

interface AuthContextValue {
  user: User | null
  currentWorkspace: Workspace | null
  workspaces: Workspace[]
  isAuthenticated: boolean
  isLoading: boolean
  login: (input: LoginInput) => Promise<void>
  register: (input: RegisterInput) => Promise<void>
  logout: () => Promise<void>
  switchWorkspace: (workspaceId: string) => Promise<void>
  refreshSession: () => Promise<void>
}

const DEMO_USER: User = {
  id: 'demo-user-1',
  fullName: 'Demo Developer',
  email: 'developer@hookforge.dev',
  status: 'ACTIVE',
}

const DEMO_WORKSPACE: Workspace = {
  id: 'demo-workspace-1',
  name: 'Demo Workspace',
  role: 'OWNER',
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined)

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { mode, setMode, demoModeAllowed } = useApp()
  const isDemoActive = demoModeAllowed && mode === 'demo'

  const [user, setUser] = useState<User | null>(null)
  const [currentWorkspace, setCurrentWorkspace] = useState<Workspace | null>(null)
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [isLoading, setIsLoading] = useState<boolean>(() => !isDemoActive)

  const applyLiveSession = useCallback(async (isActiveCheck?: () => boolean) => {
    try {
      const session = await authApi.fetchCurrentUser()
      if (isActiveCheck && !isActiveCheck()) return
      setUser(session.user)
      setCurrentWorkspace(session.currentWorkspace)
      setWorkspaces(session.workspaces || [session.currentWorkspace])
    } catch {
      if (isActiveCheck && !isActiveCheck()) return
      setUser(null)
      setCurrentWorkspace(null)
      setWorkspaces([])
    } finally {
      if (!isActiveCheck || isActiveCheck()) {
        setIsLoading(false)
      }
    }
  }, [])

  const refreshSession = useCallback(async () => {
    if (isDemoActive) {
      setIsLoading(false)
      return
    }
    setIsLoading(true)
    await applyLiveSession()
  }, [isDemoActive, applyLiveSession])

  useEffect(() => {
    if (isDemoActive) {
      return
    }

    let isMounted = true
    const initSession = async () => {
      await Promise.resolve()
      if (isMounted) {
        await applyLiveSession(() => isMounted)
      }
    }
    void initSession()

    const unsubscribe =
      apiClient.onUnauthorized?.(() => {
        if (!isMounted) return
        setUser(null)
        setCurrentWorkspace(null)
        setWorkspaces([])
        setIsLoading(false)
      }) ?? (() => {})

    return () => {
      isMounted = false
      unsubscribe()
    }
  }, [isDemoActive, applyLiveSession])

  const login = async (input: LoginInput) => {
    setIsLoading(true)
    try {
      const session = await authApi.loginUser(input)
      setUser(session.user)
      setCurrentWorkspace(session.currentWorkspace)
      setWorkspaces(session.workspaces || [session.currentWorkspace])
      setMode('live')
    } finally {
      setIsLoading(false)
    }
  }

  const register = async (input: RegisterInput) => {
    setIsLoading(true)
    try {
      const session = await authApi.registerUser(input)
      setUser(session.user)
      setCurrentWorkspace(session.currentWorkspace)
      setWorkspaces(session.workspaces || [session.currentWorkspace])
      setMode('live')
    } finally {
      setIsLoading(false)
    }
  }

  const logout = async () => {
    setIsLoading(true)
    try {
      await authApi.logoutUser()
    } finally {
      setUser(null)
      setCurrentWorkspace(null)
      setWorkspaces([])
      setIsLoading(false)
    }
  }

  const switchWorkspace = async (workspaceId: string) => {
    const session = await authApi.switchActiveWorkspace(workspaceId)
    if (session?.currentWorkspace) {
      setCurrentWorkspace(session.currentWorkspace)
    }
    if (Array.isArray(session?.workspaces) && session.workspaces.length > 0) {
      setWorkspaces(session.workspaces)
    }
  }

  const resolvedUser = isDemoActive ? DEMO_USER : user
  const resolvedWorkspace = isDemoActive ? DEMO_WORKSPACE : currentWorkspace
  const resolvedWorkspaces = isDemoActive ? [DEMO_WORKSPACE] : workspaces
  const resolvedLoading = isDemoActive ? false : isLoading

  return (
    <AuthContext.Provider
      value={{
        user: resolvedUser,
        currentWorkspace: resolvedWorkspace,
        workspaces: resolvedWorkspaces,
        isAuthenticated: Boolean(resolvedUser) || isDemoActive,
        isLoading: resolvedLoading,
        login,
        register,
        logout,
        switchWorkspace,
        refreshSession,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

const unauthenticatedAuthFallback: AuthContextValue = {
  user: null,
  currentWorkspace: null,
  workspaces: [],
  isAuthenticated: false,
  isLoading: false,
  login: async () => {
    throw new Error('AuthProvider is not mounted')
  },
  register: async () => {
    throw new Error('AuthProvider is not mounted')
  },
  logout: async () => {},
  switchWorkspace: async () => {},
  refreshSession: async () => {},
}

export const useAuth = (): AuthContextValue => {
  const context = useContext(AuthContext)
  if (!context) {
    return unauthenticatedAuthFallback
  }
  return context
}
