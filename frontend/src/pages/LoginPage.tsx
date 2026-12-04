import React, { useState } from 'react'
import { Link, useNavigate, useLocation } from 'react-router-dom'
import { Flame, Eye, EyeOff, Loader2 } from 'lucide-react'
import { AuthAlert } from '../components/auth/AuthAlert'
import { useAuth } from '../context/AuthContext'
import {
  mapAuthError,
  validateLoginFields,
  type AuthFeedback,
} from '../utils/authErrorMapper'
import { cn } from '../utils/cn'

interface LoginLocationState {
  from?: { pathname?: string }
  passwordReset?: boolean
}

export const LoginPage: React.FC = () => {
  const navigate = useNavigate()
  const location = useLocation()
  const { login } = useAuth()

  const locationState = location.state as LoginLocationState | null
  const from = locationState?.from?.pathname || '/'

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({})
  const [alertError, setAlertError] = useState<AuthFeedback | null>(null)
  const [successFeedback, setSuccessFeedback] = useState<AuthFeedback | null>(() =>
    locationState?.passwordReset
      ? {
          title: 'Password updated',
          description: 'Your password has been reset. Sign in with your new credentials.',
        }
      : null
  )

  const handleEmailChange = (value: string) => {
    setEmail(value)
    if (fieldErrors.email) {
      setFieldErrors((prev) => ({ ...prev, email: undefined }))
    }
    if (alertError) {
      setAlertError(null)
    }
  }

  const handlePasswordChange = (value: string) => {
    setPassword(value)
    if (fieldErrors.password) {
      setFieldErrors((prev) => ({ ...prev, password: undefined }))
    }
    if (alertError) {
      setAlertError(null)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setAlertError(null)

    const validationErrors = validateLoginFields({ email, password })
    if (validationErrors.email || validationErrors.password) {
      setFieldErrors(validationErrors)
      return
    }

    setFieldErrors({})
    setSuccessFeedback(null)
    setIsLoading(true)

    try {
      await login({ email: email.trim(), password })
      setAlertError(null)
      navigate(from, { replace: true })
    } catch (err: unknown) {
      setAlertError(mapAuthError(err, 'login'))
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div className="min-h-screen w-full bg-[#F3F4F6] flex items-center justify-center p-4 sm:p-6 md:p-8">
      {/* Light Outer Frame */}
      <div className="w-full max-w-[1100px] md:w-[min(1100px,calc(100vw-64px))] md:min-h-[650px] flex flex-col bg-[#ECEFF4] p-3.5 sm:p-5 rounded-[20px] shadow-[0_12px_36px_rgba(15,23,42,0.08)]">
        {/* Split-Screen Container */}
        <div className="flex-1 grid grid-cols-1 md:grid-cols-2 rounded-[14px] overflow-hidden bg-white shadow-[0_2px_12px_rgba(15,23,42,0.06)]">
          {/* Left Panel: Dark Navy with Blue & Teal Gradient Lighting */}
          <div
            className="relative flex flex-col justify-between p-8 sm:p-10 md:px-12 md:py-12 text-white min-h-[300px] md:min-h-full"
            style={{
              backgroundColor: '#070E23',
              backgroundImage: [
                'radial-gradient(circle at 24% 26%, rgba(30, 64, 175, 0.56) 0%, transparent 56%)',
                'radial-gradient(circle at 86% 32%, rgba(13, 148, 136, 0.42) 0%, transparent 48%)',
                'radial-gradient(circle at 72% 98%, rgba(109, 40, 217, 0.30) 0%, transparent 46%)',
              ].join(', '),
            }}
          >
            {/* Top-Left Logo & Brand Name */}
            <Link
              to="/landing"
              className="inline-flex items-center gap-2.5 w-fit rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
            >
              <div className="w-6 h-6 rounded-md bg-[#0F766E] text-white flex items-center justify-center shadow-xs">
                <Flame className="w-4 h-4 text-white" />
              </div>
              <span className="text-[15px] font-bold text-white tracking-tight leading-none">
                HookForge
              </span>
            </Link>

            {/* Vertical Middle Headline */}
            <div className="my-auto py-8 md:py-0">
              <h2 className="text-[22px] sm:text-[25px] font-bold text-white leading-[1.28] tracking-[-0.02em] max-w-[335px]">
                The platform for reliable webhook delivery, retries and real-time monitoring.
              </h2>
            </div>

            {/* Bottom-Left Supporting Product Statement */}
            <div className="space-y-3">
              <p className="text-[12.5px] text-slate-300/90 leading-relaxed max-w-[330px]">
                Event-driven webhook delivery with exponential backoff, circuit breaking, and
                real-time observability.
              </p>
              <div className="flex items-center gap-2.5">
                <span className="w-6 h-6 rounded-full bg-[#3566E8] text-white text-[10px] font-bold flex items-center justify-center shrink-0">
                  HF
                </span>
                <span className="text-[11.5px] text-slate-400">
                  HookForge · Multi-tenant webhook platform
                </span>
              </div>
            </div>
          </div>

          {/* Right Panel: Plain White Login Form */}
          <div className="bg-white flex items-center justify-center px-7 py-10 sm:px-12 sm:py-12">
            <div className="w-full max-w-[330px]">
              <div>
                <h1 className="text-[22px] font-bold text-[#111827] tracking-tight leading-tight">
                  Welcome back
                </h1>
                <p className="text-[12.5px] text-[#64748B] mt-1">
                  Sign in to your HookForge workspace.
                </p>
              </div>

              {successFeedback && (
                <div className="mt-4">
                  <AuthAlert
                    variant="success"
                    title={successFeedback.title}
                    description={successFeedback.description}
                  />
                </div>
              )}

              {alertError && (
                <div className="mt-4">
                  <AuthAlert
                    variant="error"
                    title={alertError.title}
                    description={alertError.description}
                  />
                </div>
              )}

              <form onSubmit={handleSubmit} noValidate className="mt-6 space-y-4">
                <div>
                  <label
                    htmlFor="login-email"
                    className="block text-[11.5px] font-semibold text-[#1E293B] mb-1.5"
                  >
                    Work email
                  </label>
                  <input
                    id="login-email"
                    type="email"
                    autoComplete="email"
                    placeholder="you@company.com"
                    value={email}
                    onChange={(e) => handleEmailChange(e.target.value)}
                    disabled={isLoading}
                    aria-invalid={Boolean(fieldErrors.email)}
                    className={cn(
                      'h-10 w-full rounded-[8px] border bg-white px-3.5 text-[13px] text-[#0F172A] placeholder:text-[#94A3B8]',
                      'focus:border-[#3566E8] focus:outline-none focus:ring-2 focus:ring-[#3566E8]/20',
                      'disabled:cursor-not-allowed disabled:bg-[#F8FAFC] disabled:text-[#64748B]',
                      fieldErrors.email
                        ? 'border-[#DC2626] focus:border-[#DC2626] focus:ring-[#DC2626]/20'
                        : 'border-[#D5DBE3]'
                    )}
                  />
                  {fieldErrors.email && (
                    <p className="mt-1 text-xs text-[#DC2626] font-medium">{fieldErrors.email}</p>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="login-password"
                    className="block text-[11.5px] font-semibold text-[#1E293B] mb-1.5"
                  >
                    Password
                  </label>
                  <div className="relative">
                    <input
                      id="login-password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => handlePasswordChange(e.target.value)}
                      disabled={isLoading}
                      aria-invalid={Boolean(fieldErrors.password)}
                      className={cn(
                        'h-10 w-full rounded-[8px] border bg-[#F3F5F8] px-3.5 pr-9 text-[13px] text-[#0F172A] placeholder:text-[#94A3B8]',
                        'focus:border-[#3566E8] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#3566E8]/20',
                        'disabled:cursor-not-allowed disabled:opacity-60',
                        fieldErrors.password
                          ? 'border-[#DC2626] focus:border-[#DC2626] focus:ring-[#DC2626]/20'
                          : 'border-[#E2E8F0]'
                      )}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide secret input' : 'Show secret input'}
                      title={showPassword ? 'Hide password' : 'Show password'}
                      disabled={isLoading}
                      className="absolute inset-y-0 right-0 flex items-center pr-3 text-[#64748B] hover:text-[#0F172A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3566E8] rounded-r-[8px] cursor-pointer disabled:opacity-50"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  {fieldErrors.password && (
                    <p className="mt-1 text-xs text-[#DC2626] font-medium">
                      {fieldErrors.password}
                    </p>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={isLoading}
                  className="mt-2 h-10 w-full rounded-[8px] bg-[#3566E8] hover:bg-[#2B57D4] active:bg-[#2349B8] text-white text-[13px] font-semibold shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3566E8] focus-visible:ring-offset-2"
                >
                  {isLoading && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>{isLoading ? 'Signing in...' : 'Sign in'}</span>
                </button>
              </form>

              <p className="mt-4 text-center text-[11.5px] text-[#64748B]">
                New here?{' '}
                <Link
                  to="/register"
                  className="font-semibold text-[#3566E8] hover:underline"
                >
                  Create a workspace
                </Link>
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
