import React, { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Mail, Lock, User, Building, ArrowRight, Eye, EyeOff } from 'lucide-react'
import { Card, CardContent } from '../components/ui/Card'
import { Button } from '../components/ui/Button'
import { Input } from '../components/ui/Input'
import { AuthLayout } from '../components/auth/AuthLayout'
import { AuthAlert } from '../components/auth/AuthAlert'
import { useAuth } from '../context/AuthContext'
import {
  mapAuthError,
  validateRegisterFields,
  type AuthFeedback,
} from '../utils/authErrorMapper'

type RegisterFieldErrors = {
  fullName?: string
  email?: string
  password?: string
  confirmPassword?: string
}

export const RegisterPage: React.FC = () => {
  const navigate = useNavigate()
  const { register } = useAuth()

  const [fullName, setFullName] = useState('')
  const [email, setEmail] = useState('')
  const [workspaceName, setWorkspaceName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<RegisterFieldErrors>({})
  const [alertError, setAlertError] = useState<AuthFeedback | null>(null)

  const clearFieldError = (field: keyof RegisterFieldErrors) => {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => ({ ...prev, [field]: undefined }))
    }
    if (alertError) {
      setAlertError(null)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setAlertError(null)

    const validationErrors = validateRegisterFields({
      fullName,
      email,
      password,
      confirmPassword,
    })

    if (
      validationErrors.fullName ||
      validationErrors.email ||
      validationErrors.password ||
      validationErrors.confirmPassword
    ) {
      setFieldErrors(validationErrors)
      return
    }

    setFieldErrors({})
    setIsLoading(true)

    try {
      await register({
        fullName: fullName.trim(),
        email: email.trim(),
        password,
        workspaceName: workspaceName.trim() || `${fullName.trim()}'s Workspace`,
      })
      setAlertError(null)
      navigate('/', { replace: true })
    } catch (err: unknown) {
      setAlertError(mapAuthError(err, 'register'))
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <AuthLayout
      topAction={
        <Link
          to="/login"
          className="hidden sm:inline-block text-xs font-medium text-[#64748B] hover:text-[#0F172A] transition-colors px-2 py-1 rounded-md"
        >
          Sign in
        </Link>
      }
    >
      <Card className="bg-white border border-[#E2E8F0] shadow-sm hover:border-[#E2E8F0] rounded-2xl overflow-hidden">
        <div className="px-6 pt-7 pb-5 border-b border-[#E2E8F0] bg-[#F8FAFC]/60 text-center space-y-1.5">
          <h1 className="text-xl font-bold text-[#0F172A] tracking-tight">
            Create your workspace
          </h1>
          <p className="text-xs text-[#64748B] leading-relaxed">
            Get started with dedicated API keys and isolated webhook queues
          </p>
        </div>

        <CardContent className="p-6 sm:p-7 space-y-5">
          {alertError && (
            <AuthAlert
              variant="error"
              title={alertError.title}
              description={alertError.description}
            />
          )}

          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            <Input
              id="reg-fullname"
              label="Full Name"
              type="text"
              autoComplete="name"
              placeholder="Jane Doe"
              value={fullName}
              onChange={(e) => {
                setFullName(e.target.value)
                clearFieldError('fullName')
              }}
              leftIcon={<User className="w-4 h-4 text-[#64748B]" />}
              error={fieldErrors.fullName}
              aria-invalid={Boolean(fieldErrors.fullName)}
              disabled={isLoading}
            />

            <Input
              id="reg-email"
              label="Work Email"
              type="email"
              autoComplete="email"
              placeholder="name@company.com"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value)
                clearFieldError('email')
              }}
              leftIcon={<Mail className="w-4 h-4 text-[#64748B]" />}
              error={fieldErrors.email}
              aria-invalid={Boolean(fieldErrors.email)}
              disabled={isLoading}
            />

            <Input
              id="reg-workspace"
              label="Workspace / Organization Name (Optional)"
              type="text"
              autoComplete="organization"
              placeholder="e.g. Acme Payments"
              value={workspaceName}
              onChange={(e) => {
                setWorkspaceName(e.target.value)
                if (alertError) setAlertError(null)
              }}
              leftIcon={<Building className="w-4 h-4 text-[#64748B]" />}
              disabled={isLoading}
            />

            <Input
              id="reg-password"
              label="Password (min 8 characters)"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              placeholder="Create a strong password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value)
                clearFieldError('password')
              }}
              leftIcon={<Lock className="w-4 h-4 text-[#64748B]" />}
              rightIcon={
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide secret input' : 'Show secret input'}
                  title={showPassword ? 'Hide password' : 'Show password'}
                  disabled={isLoading}
                  className="text-[#64748B] hover:text-[#0F172A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E] rounded p-0.5 cursor-pointer disabled:opacity-50"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              }
              error={fieldErrors.password}
              aria-invalid={Boolean(fieldErrors.password)}
              disabled={isLoading}
            />

            <Input
              id="reg-confirm-password"
              label="Confirm Password"
              type={showConfirmPassword ? 'text' : 'password'}
              autoComplete="new-password"
              placeholder="Re-enter your password"
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value)
                clearFieldError('confirmPassword')
              }}
              leftIcon={<Lock className="w-4 h-4 text-[#64748B]" />}
              rightIcon={
                <button
                  type="button"
                  onClick={() => setShowConfirmPassword((prev) => !prev)}
                  aria-label={
                    showConfirmPassword
                      ? 'Hide confirmation input'
                      : 'Show confirmation input'
                  }
                  title={showConfirmPassword ? 'Hide password' : 'Show password'}
                  disabled={isLoading}
                  className="text-[#64748B] hover:text-[#0F172A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E] rounded p-0.5 cursor-pointer disabled:opacity-50"
                >
                  {showConfirmPassword ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              }
              error={fieldErrors.confirmPassword}
              aria-invalid={Boolean(fieldErrors.confirmPassword)}
              disabled={isLoading}
            />

            <Button
              type="submit"
              variant="primary"
              size="md"
              className="w-full justify-center mt-2 h-10 font-semibold"
              isLoading={isLoading}
              rightIcon={<ArrowRight className="w-4 h-4" />}
            >
              {isLoading ? 'Creating workspace...' : 'Create Workspace'}
            </Button>
          </form>

          <div className="pt-4 border-t border-[#E2E8F0] text-center">
            <p className="text-xs text-[#64748B]">
              Already have an account?{' '}
              <Link
                to="/login"
                className="font-semibold text-[#0F766E] hover:text-[#0D655E] hover:underline"
              >
                Sign in
              </Link>
            </p>
          </div>
        </CardContent>
      </Card>
    </AuthLayout>
  )
}
