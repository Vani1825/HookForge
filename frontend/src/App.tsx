import { lazy, Suspense } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { AppProvider } from './context/AppContext'
import { NotificationProvider } from './context/NotificationContext'
import { AuthProvider } from './context/AuthContext'
import { AuthGuard } from './components/AuthGuard'
import { DashboardLayout } from './layouts/DashboardLayout'

const LandingPage = lazy(() => import('./pages/LandingPage').then((m) => ({ default: m.LandingPage })))
const LoginPage = lazy(() => import('./pages/LoginPage').then((m) => ({ default: m.LoginPage })))
const RegisterPage = lazy(() => import('./pages/RegisterPage').then((m) => ({ default: m.RegisterPage })))
const ForgotPasswordPage = lazy(() =>
  import('./pages/ForgotPasswordPage').then((m) => ({ default: m.ForgotPasswordPage }))
)
const DashboardPage = lazy(() => import('./pages/DashboardPage').then((m) => ({ default: m.DashboardPage })))
const EndpointsPage = lazy(() => import('./pages/EndpointsPage').then((m) => ({ default: m.EndpointsPage })))
const EndpointTestingPage = lazy(() => import('./pages/EndpointTestingPage').then((m) => ({ default: m.EndpointTestingPage })))
const TemplatesPage = lazy(() => import('./pages/TemplatesPage').then((m) => ({ default: m.TemplatesPage })))
const EventsPage = lazy(() => import('./pages/EventsPage').then((m) => ({ default: m.EventsPage })))
const DeliveriesPage = lazy(() => import('./pages/DeliveriesPage').then((m) => ({ default: m.DeliveriesPage })))
const ScheduledDeliveriesPage = lazy(() => import('./pages/ScheduledDeliveriesPage').then((m) => ({ default: m.ScheduledDeliveriesPage })))
const DeadLettersPage = lazy(() => import('./pages/DeadLettersPage').then((m) => ({ default: m.DeadLettersPage })))
const ReplayPage = lazy(() => import('./pages/ReplayPage').then((m) => ({ default: m.ReplayPage })))
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage').then((m) => ({ default: m.AnalyticsPage })))
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })))
const RedisMonitoringPage = lazy(() => import('./pages/RedisMonitoringPage').then((m) => ({ default: m.RedisMonitoringPage })))
const NotFoundPage = lazy(() => import('./pages/NotFoundPage').then((m) => ({ default: m.NotFoundPage })))

export function App() {
  return (
    <AppProvider>
      <AuthProvider>
        <BrowserRouter>
          <NotificationProvider>
            <Suspense fallback={<div className="p-6 text-sm text-slate-500" role="status">Loading page...</div>}>
              <Routes>
              {/* Public SaaS Auth Routes */}
              <Route path="/landing" element={<LandingPage />} />
              <Route path="/login" element={<LoginPage />} />
              <Route path="/register" element={<RegisterPage />} />
              <Route path="/forgot-password" element={<ForgotPasswordPage />} />
              <Route path="/reset-password" element={<ForgotPasswordPage />} />

              {/* Protected Dashboard Routes wrapped in AuthGuard */}
              <Route
                path="/"
                element={
                  <AuthGuard>
                    <DashboardLayout />
                  </AuthGuard>
                }
              >
                <Route index element={<DashboardPage />} />
                <Route path="dashboard" element={<Navigate to="/" replace />} />
                <Route path="endpoints" element={<EndpointsPage />} />
                <Route path="templates" element={<TemplatesPage />} />
                <Route path="endpoint-testing" element={<EndpointTestingPage />} />
                <Route path="events" element={<EventsPage />} />
                <Route path="deliveries" element={<DeliveriesPage />} />
                <Route path="scheduled-deliveries" element={<ScheduledDeliveriesPage />} />
                <Route path="dead-letters" element={<DeadLettersPage />} />
                <Route path="replay" element={<ReplayPage />} />
                <Route path="analytics" element={<AnalyticsPage />} />
                <Route path="monitoring" element={<RedisMonitoringPage />} />
                <Route path="redis" element={<Navigate to="/monitoring" replace />} />
                <Route path="settings" element={<SettingsPage />} />
                <Route path="*" element={<NotFoundPage />} />
              </Route>
              </Routes>
            </Suspense>
          </NotificationProvider>
        </BrowserRouter>
      </AuthProvider>
    </AppProvider>
  )
}

export default App
