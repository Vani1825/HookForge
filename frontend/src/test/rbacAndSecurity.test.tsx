// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { AppProvider } from '../context/AppContext'
import { AuthProvider } from '../context/AuthContext'
import { SettingsPage } from '../pages/SettingsPage'
import { mockStore } from '../mocks/mockStore'
import * as authApi from '../api/auth'

describe('Phase 4: RBAC, API Key Rotation, Audit Logs & Security Alerts (Frontend)', () => {
  beforeEach(() => {
    cleanup()
    vi.clearAllMocks()
    localStorage.clear()
    localStorage.setItem('hookforge_app_mode', 'demo')
  })

  afterEach(() => {
    cleanup()
  })

  const renderSettings = () => {
    return render(
      <MemoryRouter>
        <AppProvider>
          <AuthProvider>
            <SettingsPage />
          </AuthProvider>
        </AppProvider>
      </MemoryRouter>
    )
  }

  describe('1. SettingsPage Layout & Phase 4 Section Rendering', () => {
    it('renders Workspace Members & Access Control card with invite button', async () => {
      renderSettings()

      expect(screen.getByText('Workspace Members & Access Control')).toBeDefined()
      expect(screen.getByText('Manage team members, roles (Owner, Admin, Developer, Viewer), and tenant permissions.')).toBeDefined()
      expect(screen.getByRole('button', { name: /invite member/i })).toBeDefined()
    }, 25000)

    it('renders Security Alerts & Anomaly Detection card with severity counters', async () => {
      renderSettings()

      expect(screen.getByText('Security Alerts & Anomaly Detection')).toBeDefined()
      expect(screen.getByText(/automated anomaly scoring/i)).toBeDefined()
      expect(screen.getByText(/critical:/i)).toBeDefined()
      expect(screen.getByText(/high:/i)).toBeDefined()
    })

    it('renders Workspace Audit Logs card with action filter dropdown', async () => {
      renderSettings()

      expect(screen.getByText('Workspace Audit Logs')).toBeDefined()
      expect(screen.getByText(/immutable event history of endpoint modifications/i)).toBeDefined()
      expect(screen.getByDisplayValue('All Actions')).toBeDefined()
    })
  });

  describe('2. API Key Rotation Flow', () => {
    it('renders Rotate action button alongside Revoke on active keys', async () => {
      renderSettings()

      await waitFor(() => {
        expect(screen.getByText('Default Demo Key')).toBeDefined()
      })

      const rotateButtons = screen.getAllByRole('button', { name: /rotate/i })
      expect(rotateButtons.length).toBeGreaterThan(0)
    })

    it('clicking Rotate opens ConfirmationDialog and confirming rotates key', async () => {
      renderSettings()

      await waitFor(() => {
        expect(screen.getByText('Default Demo Key')).toBeDefined()
      })

      const rotateBtn = screen.getByRole('button', { name: /rotate/i })
      fireEvent.click(rotateBtn)

      // Confirmation dialog opens
      expect(screen.getByText('Rotate Workspace API Key?')).toBeDefined()
      expect(screen.getByText(/rotating the key "Default Demo Key" will immediately revoke the existing secret/i)).toBeDefined()

      const confirmBtn = screen.getByRole('button', { name: 'Rotate Key' })
      fireEvent.click(confirmBtn)

      // Key generated modal opens displaying new secret
      await waitFor(() => {
        expect(screen.getByText('API Key Generated')).toBeDefined()
        expect(screen.getByText(/copy this api key now/i)).toBeDefined()
      })
    }, 25000)
  });

  describe('3. Workspace Members (RBAC) Management', () => {
    it('renders team members with roles and displays OWNER badge', async () => {
      renderSettings()

      await waitFor(() => {
        expect(screen.getByText('Workspace Members & Access Control')).toBeDefined()
      })

      const members = mockStore.getMembers()
      expect(members.length).toBeGreaterThan(0)

      // OWNER role badge should be rendered
      expect(screen.getAllByText('OWNER').length).toBeGreaterThan(0)
    })

    it('allows opening invite member modal and inviting new member', async () => {
      renderSettings()

      const inviteBtn = screen.getByRole('button', { name: /invite member/i })
      fireEvent.click(inviteBtn)

      expect(screen.getByText('Invite Team Member')).toBeDefined()
      const emailInput = screen.getByPlaceholderText('colleague@example.com')
      fireEvent.change(emailInput, { target: { value: 'alice@hookforge.com' } })

      const submitBtn = screen.getByRole('button', { name: /send invitation/i })
      fireEvent.click(submitBtn)

      await waitFor(() => {
        expect(screen.queryByText('Invite Team Member')).toBeNull()
      })

      const members = mockStore.getMembers()
      expect(members.some((m) => m.email === 'alice@hookforge.com')).toBe(true)
    })
  });

  describe('4. Security Alerts & Anomaly Center', () => {
    it('renders anomaly alerts and handles alert acknowledge action', async () => {
      renderSettings()

      await waitFor(() => {
        expect(screen.getByText('Security Alerts & Anomaly Detection')).toBeDefined()
      })

      const ackButtons = screen.getAllByRole('button', { name: /acknowledge/i })
      if (ackButtons.length > 0) {
        fireEvent.click(ackButtons[0])
        await waitFor(() => {
          expect(screen.getAllByText('ACKNOWLEDGED').length).toBeGreaterThan(0)
        })
      }
    })

    it('handles alert resolve action', async () => {
      renderSettings()

      await waitFor(() => {
        expect(screen.getByText('Security Alerts & Anomaly Detection')).toBeDefined()
      })

      const resolveButtons = screen.getAllByRole('button', { name: /resolve/i })
      if (resolveButtons.length > 0) {
        fireEvent.click(resolveButtons[0])
        await waitFor(() => {
          expect(screen.getAllByText('RESOLVED').length).toBeGreaterThan(0)
        })
      }
    })
  });

  describe('5. Workspace Audit Logs Inspection', () => {
    it('renders audit entries and expands details JSON on inspect', async () => {
      renderSettings()

      await waitFor(() => {
        expect(screen.getByText('Workspace Audit Logs')).toBeDefined()
      })

      const inspectButtons = screen.getAllByRole('button', { name: /inspect/i })
      expect(inspectButtons.length).toBeGreaterThan(0)

      fireEvent.click(inspectButtons[0])

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /hide/i })).toBeDefined()
      })
    })
  });

  describe('6. Live API Mode Integration', () => {
    it('fetches members, audit logs, and security alerts from live backend APIs when in live mode', async () => {
      localStorage.setItem('hookforge_app_mode', 'live')
      const fetchMembersSpy = vi.spyOn(authApi, 'fetchMembers').mockResolvedValue([
        {
          id: 'wm-live-1',
          userId: 'u-live-1',
          tenantId: 't-live-1',
          role: 'ADMIN',
          fullName: 'Live Admin',
          email: 'admin@live.com',
          joinedAt: new Date().toISOString(),
          userStatus: 'ACTIVE',
        },
      ])
      const fetchAuditLogsSpy = vi.spyOn(authApi, 'fetchAuditLogs').mockResolvedValue({
        items: [
          {
            id: 'aud-live-1',
            tenant_id: 't-live-1',
            actor_email: 'admin@live.com',
            actor_type: 'USER',
            action: 'ENDPOINT_CREATED',
            resource_type: 'ENDPOINT',
            status: 'SUCCESS',
            created_at: new Date().toISOString(),
          },
        ],
        total: 1,
      })
      const fetchAlertsSpy = vi.spyOn(authApi, 'fetchSecurityAlerts').mockResolvedValue({
        items: [
          {
            id: 'alt-live-1',
            tenant_id: 't-live-1',
            alert_type: 'BRUTE_FORCE_LOGIN',
            severity: 'HIGH',
            title: 'Live Brute Force Spike',
            description: 'Detected 5 failed logins',
            status: 'ACTIVE',
            occurrence_count: 3,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
        total: 1,
      })
      const fetchSummarySpy = vi.spyOn(authApi, 'fetchSecuritySummary').mockResolvedValue({
        total_active: 1,
        critical_count: 0,
        high_count: 1,
        medium_count: 0,
        low_count: 0,
      })

      renderSettings()

      await waitFor(() => {
        expect(fetchMembersSpy).toHaveBeenCalled()
        expect(fetchAuditLogsSpy).toHaveBeenCalled()
        expect(fetchAlertsSpy).toHaveBeenCalled()
        expect(fetchSummarySpy).toHaveBeenCalled()
        expect(screen.getByText('Live Admin')).toBeDefined()
        expect(screen.getByText('Live Brute Force Spike')).toBeDefined()
      })
    })
  });
});
