import React from 'react'
import { AlertCircle, RefreshCw } from 'lucide-react'
import { Button } from './Button'
import { cn } from '../../utils/cn'

export interface ErrorStateProps {
  title?: string
  message?: string
  onRetry?: () => void
  isRetrying?: boolean
  className?: string
  compact?: boolean
}

export const ErrorState: React.FC<ErrorStateProps> = ({
  title = 'Something went wrong',
  message = 'An unexpected error occurred while loading data. Please try again.',
  onRetry,
  isRetrying = false,
  className,
  compact = false,
}) => {
  if (compact) {
    return (
      <div
        role="alert"
        className={cn(
          'flex items-center justify-between gap-3 p-3 rounded-lg border border-red-200 bg-red-50/70 text-xs text-[#DC2626]',
          className
        )}
      >
        <div className="flex items-center gap-2 min-w-0">
          <AlertCircle className="w-4 h-4 shrink-0 text-[#DC2626]" />
          <span className="font-medium text-[#0F172A] truncate">{title}:</span>
          <span className="text-[#64748B] truncate">{message}</span>
        </div>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            disabled={isRetrying}
            className="inline-flex items-center gap-1 text-xs font-semibold text-[#DC2626] hover:text-[#991B1B] underline underline-offset-2 shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={cn('w-3 h-3', isRetrying && 'animate-spin')} />
            <span>Retry</span>
          </button>
        )}
      </div>
    )
  }

  return (
    <div
      role="alert"
      className={cn(
        'flex flex-col items-center justify-center text-center p-8 sm:p-12 border border-red-200 rounded-xl bg-red-50/30 my-4 space-y-3',
        className
      )}
    >
      <div className="w-12 h-12 rounded-xl bg-red-100 flex items-center justify-center text-[#DC2626] shadow-2xs">
        <AlertCircle className="w-6 h-6 text-[#DC2626]" />
      </div>
      <div className="space-y-1 max-w-md">
        <h3 className="text-sm font-semibold text-[#0F172A]">{title}</h3>
        <p className="text-xs text-[#64748B] leading-relaxed">{message}</p>
      </div>
      {onRetry && (
        <div className="pt-2">
          <Button
            variant="outline"
            size="sm"
            onClick={onRetry}
            isLoading={isRetrying}
            leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
            className="border-red-200 hover:border-red-300 hover:bg-red-50/50 text-[#0F172A]"
          >
            Try Again
          </Button>
        </div>
      )}
    </div>
  )
}
