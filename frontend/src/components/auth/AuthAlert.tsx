import React from 'react'
import { AlertCircle, CheckCircle2, Info } from 'lucide-react'
import { cn } from '../../utils/cn'

export interface AuthAlertProps {
  variant?: 'error' | 'success' | 'info'
  title: string
  description?: string
  className?: string
}

const VARIANT_STYLES = {
  error: {
    container: 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]',
    iconWrap: 'text-[#DC2626]',
    title: 'text-[#991B1B]',
    description: 'text-[#B91C1C]',
    Icon: AlertCircle,
    role: 'alert' as const,
  },
  success: {
    container: 'bg-[#ECFDF5] border-[#A7F3D0] text-[#065F46]',
    iconWrap: 'text-[#059669]',
    title: 'text-[#065F46]',
    description: 'text-[#047857]',
    Icon: CheckCircle2,
    role: 'status' as const,
  },
  info: {
    container: 'bg-[#F0FDFA] border-[#CCFBF1] text-[#115E59]',
    iconWrap: 'text-[#0F766E]',
    title: 'text-[#115E59]',
    description: 'text-[#0F766E]',
    Icon: Info,
    role: 'status' as const,
  },
}

export const AuthAlert: React.FC<AuthAlertProps> = ({
  variant = 'error',
  title,
  description,
  className,
}) => {
  const styles = VARIANT_STYLES[variant]
  const Icon = styles.Icon

  return (
    <div
      role={styles.role}
      aria-live="polite"
      className={cn(
        'flex items-start gap-3 rounded-xl border p-3.5 text-left transition-all',
        styles.container,
        className
      )}
    >
      <Icon className={cn('w-4 h-4 shrink-0 mt-0.5', styles.iconWrap)} aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className={cn('text-xs font-semibold leading-snug', styles.title)}>{title}</p>
        {description && (
          <p className={cn('text-xs leading-relaxed', styles.description)}>{description}</p>
        )}
      </div>
    </div>
  )
}
