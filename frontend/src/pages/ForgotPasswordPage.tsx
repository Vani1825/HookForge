import React, { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { Mail, Lock, KeyRound, ArrowLeft, ArrowRight, Eye, EyeOff } from 'lucide-react'
import { Card, CardContent } from '../components/ui/Card'
import { Button } from '../components/ui/Button'
import { Input } from '../components/ui/Input'
import { AuthLayout } from '../components/auth/AuthLayout'
import { AuthAlert } from '../components/auth/AuthAlert'
import * as authApi from '../api/auth'
import {
  mapAuthError,
  validateEmail,
  type AuthFeedback,
} from '../utils/authErrorMapper'

export const ForgotPasswordPage: React.FC = () => {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const initialToken = searchParams.get('token') || ''

  const [step, setStep] = useState<'request' | 'confirm'>(() =>
    initialToken ? 'confirm' : 'request'
  )

  // Request step state
  const [email, setEmail] = useState('')
  const [emailError, setEmailError] = useState<string | undefined>(undefined)

  // Confirm step state
  const [token, setToken] = useState(initialToken)
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showNewPassword, setShowNewPassword] = useState(false)
  const [confirmErrors, setConfirmErrors] = useState<{
    token?: string
    newPassword?: string
    confirmPassword?: string
  }>({})

  const [isLoading, setIsLoading] = useState(false)
  const [alertError, setAlertError] = useState<AuthFeedback | null>(null)
  const [successFeedback, setSuccessFeedback] = useState<AuthFeedback | null>(null)

  const handleRequestSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setAlertError(null)
    setSuccessFeedback(null)

    const validationError = validateEmail(email)
    if (validationError) {
      setEmailError(validationError)
      return
    }

    setEmailError(undefined)
    setIsLoading(true)

    try {
      await authApi.requestPasswordReset(email.trim())
      setSuccessFeedback({
        title: 'Check your email',
        description:
          'If an account exists with this email address, password recovery instructions have been sent.',
      })
    } catch (err: unknown) {
      setAlertError(mapAuthError(err, 'passwordResetRequest'))
    } finally {
      setIsLoading(false)
    }
  }

  const handleConfirmSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setAlertError(null)
    setSuccessFeedback(null)

    const errors: { token?: string; newPassword?: string; confirmPassword?: string } = {}
    if (!token.trim()) {
      errors.token = 'Please enter your password reset token.'
    }
    if (!newPassword) {
      errors.newPassword = 'Please enter a new password.'
    } else if (newPassword.length < 8) {
      errors.newPassword = 'Password must be at least 8 characters long.'
    }
    if (!confirmPassword) {
      errors.confirmPassword = 'Please confirm your new password.'
    } else if (newPassword && newPassword !== confirmPassword) {
      errors.confirmPassword = 'Passwords do not match.'
    }

    if (errors.token || errors.newPassword || errors.confirmPassword) {
      setConfirmErrors(errors)
      return
    }

    setConfirmErrors({})
    setIsLoading(true)

    try {
      await authApi.confirmPasswordReset(token.trim(), newPassword)
      navigate('/login', { replace: true, state: { passwordReset: true } })
    } catch (err: unknown) {
      setAlertError(mapAuthError(err, 'passwordResetConfirm'))
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <AuthLayout showDemoButton={false}>
      <Card className="bg-white border border-[#E2E8F0] shadow-sm hover:border-[#E2E8F0] rounded-2xl overflow-hidden">
        <div className="px-6 pt-7 pb-5 border-b border-[#E2E8F0] bg-[#F8FAFC]/60 text-center space-y-1.5">
          <h1 className="text-xl font-bold text-[#0F172A] tracking-tight">
            {step === 'request' ? 'Reset your password' : 'Set a new password'}
          </h1>
          <p className="text-xs text-[#64748B] leading-relaxed">
            {step === 'request'
              ? 'Enter your work email and we will send recovery instructions'
              : 'Enter your reset token and choose a strong new password'}
          </p>
        </div>

        <CardContent className="p-6 sm:p-7 space-y-5">
          {successFeedback && (
            <AuthAlert
              variant="success"
              title={successFeedback.title}
              description={successFeedback.description}
            />
          )}

          {alertError && (
            <AuthAlert
              variant="error"
              title={alertError.title}
              description={alertError.description}
            />
          )}

          {step === 'request' ? (
            <form onSubmit={handleRequestSubmit} noValidate className="space-y-4">
              <Input
                id="reset-email"
                label="Work Email"
                type="email"
                autoComplete="email"
                placeholder="name@company.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value)
                  if (emailError) setEmailError(undefined)
                  if (alertError) setAlertError(null)
                }}
                leftIcon={<Mail className="w-4 h-4 text-[#64748B]" />}
                error={emailError}
                aria-invalid={Boolean(emailError)}
                disabled={isLoading}
              />

              <Button
                type="submit"
                variant="primary"
                size="md"
                className="w-full justify-center h-10 font-semibold"
                isLoading={isLoading}
                rightIcon={<ArrowRight className="w-4 h-4" />}
              >
                {isLoading ? 'Sending instructions...' : 'Send Recovery Instructions'}
              </Button>
            </form>
          ) : (
            <form onSubmit={handleConfirmSubmit} noValidate className="space-y-4">
              <Input
                id="reset-token"
                label="Reset Token"
                type="text"
                placeholder="Paste your recovery token"
                value={token}
                onChange={(e) => {
                  setToken(e.target.value)
                  if (confirmErrors.token) {
                    setConfirmErrors((prev) => ({ ...prev, token: undefined }))
                  }
                  if (alertError) setAlertError(null)
                }}
                leftIcon={<KeyRound className="w-4 h-4 text-[#64748B]" />}
                error={confirmErrors.token}
                aria-invalid={Boolean(confirmErrors.token)}
                disabled={isLoading}
              />

              <Input
                id="reset-new-password"
                label="New Password (min 8 characters)"
                type={showNewPassword ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="Enter a new password"
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value)
                  if (confirmErrors.newPassword) {
                    setConfirmErrors((prev) => ({ ...prev, newPassword: undefined }))
                  }
                  if (alertError) setAlertError(null)
                }}
                leftIcon={<Lock className="w-4 h-4 text-[#64748B]" />}
                rightIcon={
                  <button
                    type="button"
                    onClick={() => setShowNewPassword((prev) => !prev)}
                    aria-label={showNewPassword ? 'Hide secret input' : 'Show secret input'}
                    title={showNewPassword ? 'Hide password' : 'Show password'}
                    disabled={isLoading}
                    className="text-[#64748B] hover:text-[#0F172A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E] rounded p-0.5 cursor-pointer disabled:opacity-50"
                  >
                    {showNewPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                }
                error={confirmErrors.newPassword}
                aria-invalid={Boolean(confirmErrors.newPassword)}
                disabled={isLoading}
              />

              <Input
                id="reset-confirm-password"
                label="Confirm New Password"
                type={showNewPassword ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="Re-enter your new password"
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value)
                  if (confirmErrors.confirmPassword) {
                    setConfirmErrors((prev) => ({ ...prev, confirmPassword: undefined }))
                  }
                  if (alertError) setAlertError(null)
                }}
                leftIcon={<Lock className="w-4 h-4 text-[#64748B]" />}
                error={confirmErrors.confirmPassword}
                aria-invalid={Boolean(confirmErrors.confirmPassword)}
                disabled={isLoading}
              />

              <Button
                type="submit"
                variant="primary"
                size="md"
                className="w-full justify-center h-10 font-semibold"
                isLoading={isLoading}
                rightIcon={<ArrowRight className="w-4 h-4" />}
              >
                {isLoading ? 'Updating password...' : 'Update Password'}
              </Button>
            </form>
          )}

          <div className="pt-4 border-t border-[#E2E8F0] flex flex-col items-center gap-2.5 text-xs">
            <button
              type="button"
              onClick={() => {
                setAlertError(null)
                setSuccessFeedback(null)
                setStep((prev) => (prev === 'request' ? 'confirm' : 'request'))
              }}
              className="text-[#0F766E] hover:text-[#0D655E] font-medium hover:underline cursor-pointer"
            >
              {step === 'request'
                ? 'Already have a reset token? Enter it here'
                : 'Need a reset token? Request one via email'}
            </button>

            <Link
              to="/login"
              className="inline-flex items-center gap-1.5 text-[#64748B] hover:text-[#0F172A] font-medium transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to sign in</span>
            </Link>
          </div>
        </CardContent>
      </Card>
    </AuthLayout>
  )
}
