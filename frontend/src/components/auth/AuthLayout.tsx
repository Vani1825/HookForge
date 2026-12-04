import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Flame, Sparkles, ShieldCheck } from 'lucide-react'
import { Button } from '../ui/Button'
import { useApp } from '../../context/AppContext'
import { AUTH_FOOTER_TEXT } from '../../utils/authErrorMapper'

export interface AuthLayoutProps {
  children: React.ReactNode
  topAction?: React.ReactNode
  showDemoButton?: boolean
}

export const AuthLayout: React.FC<AuthLayoutProps> = ({
  children,
  topAction,
  showDemoButton = true,
}) => {
  const navigate = useNavigate()
  const { setMode, demoModeAllowed } = useApp()

  const handleDemoMode = () => {
    if (!demoModeAllowed) return
    setMode('demo')
    navigate('/', { replace: true })
  }

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A] flex flex-col justify-between relative overflow-x-hidden">
      {/* Subtle SaaS ambient background */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-72 bg-gradient-to-b from-[#0F766E]/[0.05] to-transparent"
      />

      {/* Top Navigation Bar */}
      <header className="relative z-10 w-full max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 pt-5 pb-2 flex items-center justify-between gap-4">
        <Link
          to="/landing"
          className="inline-flex items-center gap-2.5 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E] focus-visible:ring-offset-2 rounded-lg"
        >
          <div className="w-8 h-8 rounded-lg bg-[#0F766E] text-white flex items-center justify-center shadow-xs group-hover:bg-[#0D655E] transition-colors">
            <Flame className="w-4.5 h-4.5 text-white" />
          </div>
          <div className="flex items-center gap-2">
            <span className="font-bold text-[#0F172A] tracking-tight text-base leading-none">
              HookForge
            </span>
          </div>
        </Link>

        <div className="flex items-center gap-2">
          {topAction}
          {showDemoButton && demoModeAllowed && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleDemoMode}
              leftIcon={<Sparkles className="w-3.5 h-3.5 text-[#0F766E]" />}
              className="text-xs border-[#E2E8F0] hover:border-[#CBD5E1]"
            >
              Interactive Demo
            </Button>
          )}
        </div>
      </header>

      {/* Main Centered Content */}
      <main className="relative z-10 flex-1 flex flex-col items-center justify-center px-4 sm:px-6 py-8 sm:py-10">
        <div className="w-full max-w-[420px]">{children}</div>
      </main>

      {/* Footer */}
      <footer className="relative z-10 w-full max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-5 border-t border-[#E2E8F0]/70 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-[#64748B]">
        <p className="text-center sm:text-left">{AUTH_FOOTER_TEXT}</p>
        <div className="inline-flex items-center gap-1.5 text-[11px] text-[#64748B]">
          <ShieldCheck className="w-3.5 h-3.5 text-[#0F766E]" aria-hidden="true" />
          <span>Multi-tenant isolation &amp; HMAC-SHA256</span>
        </div>
      </footer>
    </div>
  )
}
