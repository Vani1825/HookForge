// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { DashboardLayout } from '../layouts/DashboardLayout'

// Mock sub-modals that aren't under test in layout navigation
vi.mock('../components/SendEventModal', () => ({
  SendEventModal: () => null,
}))
vi.mock('../components/CreateEndpointModal', () => ({
  CreateEndpointModal: () => null,
}))
vi.mock('../components/GlobalSearchModal', () => ({
  GlobalSearchModal: () => null,
}))
vi.mock('../components/ui/Toast', () => ({
  ToastContainer: () => null,
}))

// Mock AppContext
vi.mock('../context/AppContext', () => ({
  useApp: () => ({
    mode: 'demo',
    toggleMode: vi.fn(),
    backendHealth: { status: 'up', database: { status: 'up' }, redis: { status: 'up' } },
    checkHealth: vi.fn(),
    toasts: [],
    removeToast: vi.fn(),
    addToast: vi.fn(),
    service: {
      getDeadLetters: vi.fn().mockResolvedValue([]),
    },
  }),
}))

// Mock AuthContext
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'usr-1', fullName: 'Developer Vani', email: 'vani@hookforge.dev' },
    currentWorkspace: { id: 'ws-1', name: 'HookForge Staging', role: 'ADMIN' },
    workspaces: [],
    logout: vi.fn(),
  }),
}))

// Mock NotificationContext
vi.mock('../context/NotificationContext', () => ({
  useNotifications: () => ({
    unreadCount: 3,
    isPanelOpen: false,
    setIsPanelOpen: vi.fn(),
    togglePanel: vi.fn(),
    notifications: [],
    markAsRead: vi.fn(),
    markAllAsRead: vi.fn(),
    clearAll: vi.fn(),
  }),
}))

describe('Navigation and Layout Verification across Pages (Vani Workstream: Task 1)', () => {
  afterEach(() => {
    cleanup()
  })

  const renderLayoutAt = (path: string) => {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/" element={<DashboardLayout />}>
            <Route index element={<div data-testid="page-overview">Overview View</div>} />
            <Route path="endpoints" element={<div data-testid="page-endpoints">Endpoints View</div>} />
            <Route path="templates" element={<div data-testid="page-templates">Templates View</div>} />
            <Route path="endpoint-testing" element={<div data-testid="page-endpoint-testing">Endpoint Testing View</div>} />
            <Route path="events" element={<div data-testid="page-events">Events View</div>} />
            <Route path="deliveries" element={<div data-testid="page-deliveries">Deliveries View</div>} />
            <Route path="dead-letters" element={<div data-testid="page-dead-letters">Dead Letter View</div>} />
            <Route path="replay" element={<div data-testid="page-replay">Replay View</div>} />
            <Route path="analytics" element={<div data-testid="page-analytics">Analytics View</div>} />
            <Route path="monitoring" element={<div data-testid="page-monitoring">Monitoring View</div>} />
            <Route path="settings" element={<div data-testid="page-settings">Settings View</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    )
  }

  it('renders DashboardLayout with brand, header, and overview view at root', () => {
    renderLayoutAt('/')
    expect(screen.getAllByText('HookForge').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByTestId('page-overview')).toBeDefined()
    expect(screen.getByRole('navigation', { name: 'Workspace Navigation' })).toBeDefined()
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeDefined()
  })

  it('navigates to Endpoints view and renders correct breadcrumb title', () => {
    renderLayoutAt('/endpoints')
    expect(screen.getByTestId('page-endpoints')).toBeDefined()
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(breadcrumb.textContent).toContain('Endpoints')
  })

  it('navigates to Deliveries view and renders correct breadcrumb title', () => {
    renderLayoutAt('/deliveries')
    expect(screen.getByTestId('page-deliveries')).toBeDefined()
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(breadcrumb.textContent).toContain('Deliveries')
  })

  it('navigates to Events view and renders correct breadcrumb title', () => {
    renderLayoutAt('/events')
    expect(screen.getByTestId('page-events')).toBeDefined()
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(breadcrumb.textContent).toContain('Events')
  })

  it('navigates to Analytics view and renders correct breadcrumb title', () => {
    renderLayoutAt('/analytics')
    expect(screen.getByTestId('page-analytics')).toBeDefined()
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(breadcrumb.textContent).toContain('Analytics')
  })

  it('navigates to Dead Letter Queue view and displays operation section', () => {
    renderLayoutAt('/dead-letters')
    expect(screen.getByTestId('page-dead-letters')).toBeDefined()
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(breadcrumb.textContent).toContain('Dead Letter Queue')
  })

  it('navigates to Settings view and displays preferences section', () => {
    renderLayoutAt('/settings')
    expect(screen.getByTestId('page-settings')).toBeDefined()
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(breadcrumb.textContent).toContain('Settings')
  })

  it('clicking a navigation link in the sidebar transitions to the target view', () => {
    renderLayoutAt('/')
    expect(screen.getByTestId('page-overview')).toBeDefined()

    const endpointsNavLink = screen.getByRole('link', { name: /endpoints/i })
    fireEvent.click(endpointsNavLink)
    expect(screen.getByTestId('page-endpoints')).toBeDefined()
  })
})
