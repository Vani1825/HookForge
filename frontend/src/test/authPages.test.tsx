// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { LandingPage } from '../pages/LandingPage'
import { LoginPage } from '../pages/LoginPage'
import { RegisterPage } from '../pages/RegisterPage'
import { ForgotPasswordPage } from '../pages/ForgotPasswordPage'
import { AuthGuard } from '../components/AuthGuard'
import { AuthProvider } from '../context/AuthContext'
import { AppProvider } from '../context/AppContext'
import { ApiError } from '../api/client'
import * as authApi from '../api/auth'
import { AUTH_FOOTER_TEXT, mapAuthError } from '../utils/authErrorMapper'

const ACADEMIC_BRANDING_REGEX = /chitkara|academic|university|college|student|bee-ii/i

function renderWithProviders(ui: React.ReactElement, initialEntries: string[] = ['/']) {
  return render(
    <AppProvider>
      <AuthProvider>
        <MemoryRouter initialEntries={initialEntries}>{ui}</MemoryRouter>
      </AuthProvider>
    </AppProvider>
  )
}

describe('SaaS Auth Pages & Branding', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('hookforge_app_mode', 'live')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  describe('1. LandingPage & Branding', () => {
    it('renders landing hero, brand name, CTAs, and professional SaaS footer without academic branding', () => {
      const { container } = renderWithProviders(<LandingPage />)

      expect(screen.getByText('HookForge')).toBeDefined()
      expect(
        screen.getByText('Reliable, secure webhooks for modern applications')
      ).toBeDefined()
      expect(screen.getByText('Create Your Workspace')).toBeDefined()
      expect(screen.getByText('Interactive Sandbox Demo')).toBeDefined()
      expect(screen.getByText(AUTH_FOOTER_TEXT)).toBeDefined()
      expect(container.textContent).not.toMatch(ACADEMIC_BRANDING_REGEX)
    })
  })

  describe('2. LoginPage', () => {
    it('renders split-screen login layout, HookForge branding, and form without academic branding', () => {
      const { container } = renderWithProviders(<LoginPage />, ['/login'])

      expect(screen.getByText('HookForge')).toBeDefined()
      expect(
        screen.getByText(
          'The platform for reliable webhook delivery, retries and real-time monitoring.'
        )
      ).toBeDefined()
      expect(screen.getByText('Welcome back')).toBeDefined()
      expect(screen.getByText('Sign in to your HookForge workspace.')).toBeDefined()
      expect(screen.getByLabelText(/Work email/i)).toBeDefined()
      expect(screen.getByLabelText(/Password/i)).toBeDefined()
      expect(screen.getByRole('button', { name: /^Sign in$/i })).toBeDefined()
      expect(screen.getByRole('link', { name: /Create a workspace/i })).toBeDefined()
      expect(container.textContent).not.toMatch(ACADEMIC_BRANDING_REGEX)
    })

    it('shows validation errors for empty email and password', async () => {
      renderWithProviders(<LoginPage />, ['/login'])

      const submitBtn = screen.getByRole('button', { name: /^Sign in$/i })
      fireEvent.click(submitBtn)

      await waitFor(() => {
        expect(screen.getByText('Please enter your email address.')).toBeDefined()
        expect(screen.getByText('Please enter your password.')).toBeDefined()
      })
    })

    it('shows validation error for invalid email format', async () => {
      renderWithProviders(<LoginPage />, ['/login'])

      fireEvent.change(screen.getByLabelText(/Work email/i), {
        target: { value: 'not-an-email' },
      })
      fireEvent.change(screen.getByLabelText(/Password/i), {
        target: { value: 'SecretPass123' },
      })
      fireEvent.click(screen.getByRole('button', { name: /^Sign in$/i }))

      await waitFor(() => {
        expect(screen.getByText('Please enter a valid email address.')).toBeDefined()
      })
    })

    it('maps 401 unauthorized login errors to user-friendly message without raw codes', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
      vi.spyOn(authApi, 'loginUser').mockRejectedValue(
        new ApiError('[unauthorized] Invalid email or password', 401, {
          error: { type: 'unauthorized', message: 'Invalid email or password' },
        })
      )

      const { container } = renderWithProviders(<LoginPage />, ['/login'])

      fireEvent.change(screen.getByLabelText(/Work email/i), {
        target: { value: 'user@company.com' },
      })
      fireEvent.change(screen.getByLabelText(/Password/i), {
        target: { value: 'wrong-password' },
      })
      fireEvent.click(screen.getByRole('button', { name: /^Sign in$/i }))

      await waitFor(() => {
        expect(screen.getByRole('alert')).toBeDefined()
        expect(screen.getByText('Unable to sign in')).toBeDefined()
        expect(
          screen.getByText(
            'The email or password you entered is incorrect. Please check your credentials and try again.'
          )
        ).toBeDefined()
      })

      expect(container.textContent?.toLowerCase()).not.toContain('unauthorized')
      expect(container.textContent).not.toContain('[')
      expect(debugSpy).toHaveBeenCalled()
    })

    it('hides raw backend error codes for 403, 429, 500, and network failures', async () => {
      vi.spyOn(console, 'debug').mockImplementation(() => {})
      const loginSpy = vi
        .spyOn(authApi, 'loginUser')
        .mockRejectedValueOnce(
          new ApiError('[ForbiddenError] CSRF verification failed', 403, {
            error: { type: 'forbidden', message: 'CSRF verification failed' },
          })
        )
        .mockRejectedValueOnce(
          new ApiError('[RateLimitError] Too many login attempts', 429, {
            error: { type: 'rate_limit_exceeded', message: 'Too many login attempts' },
          })
        )
        .mockRejectedValueOnce(
          new ApiError('Internal server error: ECONNREFUSED pg', 500, {
            error: { type: 'internal_error', message: 'Internal server error' },
          })
        )
        .mockRejectedValueOnce(
          new ApiError('Failed to connect to HookForge backend at http://localhost:8081', 0)
        )

      const { container } = renderWithProviders(<LoginPage />, ['/login'])

      const submitWithCredentials = () => {
        fireEvent.change(screen.getByLabelText(/Work email/i), {
          target: { value: 'user@company.com' },
        })
        fireEvent.change(screen.getByLabelText(/Password/i), {
          target: { value: 'Password123' },
        })
        fireEvent.click(screen.getByRole('button', { name: /^Sign in$/i }))
      }

      submitWithCredentials()
      await waitFor(() => {
        expect(screen.getByText(/Your sign-in request could not be verified/i)).toBeDefined()
      })
      expect(container.textContent?.toLowerCase()).not.toContain('forbidden')

      submitWithCredentials()
      await waitFor(() => {
        expect(screen.getByText('Too many attempts')).toBeDefined()
      })
      expect(container.textContent).not.toContain('RateLimitError')

      submitWithCredentials()
      await waitFor(() => {
        expect(screen.getByText('Service temporarily unavailable')).toBeDefined()
      })
      expect(container.textContent?.toLowerCase()).not.toContain('internal server error')
      expect(container.textContent).not.toContain('ECONNREFUSED')

      submitWithCredentials()
      await waitFor(() => {
        expect(screen.getByText('Connection issue')).toBeDefined()
      })
      expect(loginSpy).toHaveBeenCalledTimes(4)
    })

    it('shows loading state during submission and clears error on successful retry', async () => {
      vi.spyOn(console, 'debug').mockImplementation(() => {})
      let resolveLogin!: (value: Awaited<ReturnType<typeof authApi.loginUser>>) => void
      const loginSpy = vi
        .spyOn(authApi, 'loginUser')
        .mockRejectedValueOnce(new ApiError('[unauthorized] Invalid email or password', 401))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveLogin = resolve
            })
        )

      render(
        <AppProvider>
          <AuthProvider>
            <MemoryRouter initialEntries={['/login']}>
              <Routes>
                <Route path="/login" element={<LoginPage />} />
                <Route path="/" element={<div>Dashboard Home</div>} />
              </Routes>
            </MemoryRouter>
          </AuthProvider>
        </AppProvider>
      )

      const emailInput = screen.getByLabelText(/Work email/i) as HTMLInputElement
      const passwordInput = screen.getByLabelText(/Password/i) as HTMLInputElement

      fireEvent.change(emailInput, { target: { value: 'jane@company.com' } })
      fireEvent.change(passwordInput, { target: { value: 'WrongPass1' } })
      fireEvent.click(screen.getByRole('button', { name: /^Sign in$/i }))

      await waitFor(() => {
        expect(screen.getByText('Unable to sign in')).toBeDefined()
      })

      // Editing password clears stale error; retry shows loading state
      fireEvent.change(passwordInput, { target: { value: 'CorrectPass123' } })
      expect(screen.queryByText('Unable to sign in')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: /^Sign in$/i }))

      await waitFor(() => {
        const loadingBtn = screen.getByRole('button', { name: /Signing in\.\.\./i })
        expect(loadingBtn.hasAttribute('disabled')).toBe(true)
        expect(emailInput.disabled).toBe(true)
        expect(passwordInput.disabled).toBe(true)
      })

      resolveLogin({
        user: {
          id: 'u-1',
          fullName: 'Jane Doe',
          email: 'jane@company.com',
          status: 'ACTIVE',
        },
        currentWorkspace: { id: 'ws-1', name: 'Acme', role: 'OWNER' },
        workspaces: [{ id: 'ws-1', name: 'Acme', role: 'OWNER' }],
      })

      await waitFor(() => {
        expect(screen.getByText('Dashboard Home')).toBeDefined()
      })
      expect(loginSpy).toHaveBeenCalledTimes(2)
    })
  })

  describe('3. RegisterPage', () => {
    it('renders registration form fields and professional footer without academic branding', () => {
      const { container } = renderWithProviders(<RegisterPage />, ['/register'])

      expect(screen.getByLabelText(/Full Name/i)).toBeDefined()
      expect(screen.getByLabelText(/Work Email/i)).toBeDefined()
      expect(screen.getByLabelText(/Workspace \/ Organization Name/i)).toBeDefined()
      expect(screen.getByLabelText(/^Password \(min 8 characters\)/i)).toBeDefined()
      expect(screen.getByLabelText(/Confirm Password/i)).toBeDefined()
      expect(screen.getByText(AUTH_FOOTER_TEXT)).toBeDefined()
      expect(container.textContent).not.toMatch(ACADEMIC_BRANDING_REGEX)
    })

    it('validates empty fields, invalid email, short password, and password mismatch', async () => {
      renderWithProviders(<RegisterPage />, ['/register'])

      fireEvent.click(screen.getByRole('button', { name: /Create Workspace/i }))
      await waitFor(() => {
        expect(screen.getByText('Please enter your full name.')).toBeDefined()
        expect(screen.getByText('Please enter your email address.')).toBeDefined()
        expect(screen.getByText('Please enter a password.')).toBeDefined()
        expect(screen.getByText('Please confirm your password.')).toBeDefined()
      })

      fireEvent.change(screen.getByLabelText(/Full Name/i), { target: { value: 'Jane Doe' } })
      fireEvent.change(screen.getByLabelText(/Work Email/i), { target: { value: 'bad-email' } })
      fireEvent.change(screen.getByLabelText(/^Password \(min 8 characters\)/i), {
        target: { value: 'short' },
      })
      fireEvent.change(screen.getByLabelText(/Confirm Password/i), {
        target: { value: 'different' },
      })
      fireEvent.click(screen.getByRole('button', { name: /Create Workspace/i }))

      await waitFor(() => {
        expect(screen.getByText('Please enter a valid email address.')).toBeDefined()
        expect(screen.getByText('Password must be at least 8 characters long.')).toBeDefined()
        expect(screen.getByText('Passwords do not match.')).toBeDefined()
      })
    })

    it('displays friendly mapped error when registration fails with 409 conflict', async () => {
      vi.spyOn(console, 'debug').mockImplementation(() => {})
      vi.spyOn(authApi, 'registerUser').mockRejectedValue(
        new ApiError('[conflict] An account with this email already exists', 409)
      )

      const { container } = renderWithProviders(<RegisterPage />, ['/register'])

      fireEvent.change(screen.getByLabelText(/Full Name/i), { target: { value: 'Duplicate User' } })
      fireEvent.change(screen.getByLabelText(/Work Email/i), {
        target: { value: 'duplicate@example.com' },
      })
      fireEvent.change(screen.getByLabelText(/^Password \(min 8 characters\)/i), {
        target: { value: 'Password123' },
      })
      fireEvent.change(screen.getByLabelText(/Confirm Password/i), {
        target: { value: 'Password123' },
      })

      fireEvent.click(screen.getByRole('button', { name: /Create Workspace/i }))

      await waitFor(() => {
        expect(screen.getByText('Unable to create account')).toBeDefined()
        expect(
          screen.getByText(/We could not create an account with this email address/i)
        ).toBeDefined()
      })
      expect(container.textContent).not.toContain('[conflict]')
    })
  })

  describe('4. ForgotPasswordPage', () => {
    it('validates email and displays generic confirmation on password recovery request', async () => {
      const resetSpy = vi
        .spyOn(authApi, 'requestPasswordReset')
        .mockResolvedValue({ message: 'ok' })

      const { container } = renderWithProviders(<ForgotPasswordPage />, ['/forgot-password'])

      expect(screen.getByText(AUTH_FOOTER_TEXT)).toBeDefined()
      expect(container.textContent).not.toMatch(ACADEMIC_BRANDING_REGEX)

      fireEvent.click(screen.getByRole('button', { name: /Send Recovery Instructions/i }))
      await waitFor(() => {
        expect(screen.getByText('Please enter your email address.')).toBeDefined()
      })

      fireEvent.change(screen.getByLabelText(/Work Email/i), {
        target: { value: 'user@company.com' },
      })
      fireEvent.click(screen.getByRole('button', { name: /Send Recovery Instructions/i }))

      await waitFor(() => {
        expect(resetSpy).toHaveBeenCalledWith('user@company.com')
        expect(screen.getByText('Check your email')).toBeDefined()
        expect(
          screen.getByText(
            'If an account exists with this email address, password recovery instructions have been sent.'
          )
        ).toBeDefined()
      })
    })
  })

  describe('5. AuthGuard & Error Mapper Contracts', () => {
    it('permits access in demo mode without blocking', () => {
      localStorage.setItem('hookforge_app_mode', 'demo')
      render(
        <AppProvider>
          <AuthProvider>
            <MemoryRouter initialEntries={['/dashboard']}>
              <Routes>
                <Route
                  path="/dashboard"
                  element={
                    <AuthGuard>
                      <div>Protected Content Allowed</div>
                    </AuthGuard>
                  }
                />
              </Routes>
            </MemoryRouter>
          </AuthProvider>
        </AppProvider>
      )

      expect(screen.getByText('Protected Content Allowed')).toBeDefined()
    })

    it('preserves generic login error message regardless of backend 401 reason', () => {
      vi.spyOn(console, 'debug').mockImplementation(() => {})
      const suspendedErr = new ApiError('[unauthorized] User account suspended', 401)
      const notFoundErr = new ApiError('[unauthorized] No user found', 401)

      expect(mapAuthError(suspendedErr, 'login')).toEqual({
        title: 'Unable to sign in',
        description:
          'The email or password you entered is incorrect. Please check your credentials and try again.',
      })
      expect(mapAuthError(notFoundErr, 'login')).toEqual({
        title: 'Unable to sign in',
        description:
          'The email or password you entered is incorrect. Please check your credentials and try again.',
      })
    })
  })
})
