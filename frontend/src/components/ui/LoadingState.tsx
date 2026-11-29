import React from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '../../utils/cn'

export interface LoadingSpinnerProps {
  size?: 'sm' | 'md' | 'lg' | 'xl'
  className?: string
}

export const LoadingSpinner: React.FC<LoadingSpinnerProps> = ({ size = 'md', className }) => {
  const sizeClasses = {
    sm: 'w-4 h-4',
    md: 'w-6 h-6',
    lg: 'w-8 h-8',
    xl: 'w-10 h-10',
  }

  return (
    <Loader2
      className={cn('animate-spin text-[#0F766E]', sizeClasses[size], className)}
      aria-label="Loading"
    />
  )
}

export interface LoadingStateProps {
  message?: string
  description?: string
  size?: 'sm' | 'md' | 'lg'
  className?: string
  minHeight?: string
}

export const LoadingState: React.FC<LoadingStateProps> = ({
  message = 'Loading...',
  description,
  size = 'md',
  className,
  minHeight = 'min-h-[200px]',
}) => {
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'flex flex-col items-center justify-center text-center p-8 w-full',
        minHeight,
        className
      )}
    >
      <div className="w-10 h-10 rounded-xl bg-[#F0FDFA] flex items-center justify-center text-[#0F766E] border border-[#CCFBF1] mb-3 shadow-2xs">
        <LoadingSpinner size={size} />
      </div>
      <p className="text-sm font-semibold text-[#0F172A]">{message}</p>
      {description && <p className="text-xs text-[#64748B] mt-1 max-w-sm">{description}</p>}
      <span className="sr-only">Loading</span>
    </div>
  )
}

export interface LoadingOverlayProps {
  message?: string
  className?: string
}

export const LoadingOverlay: React.FC<LoadingOverlayProps> = ({
  message = 'Please wait...',
  className,
}) => (
  <div
    className={cn(
      'absolute inset-0 z-20 flex flex-col items-center justify-center bg-white/70 backdrop-blur-2xs rounded-xl',
      className
    )}
  >
    <LoadingSpinner size="lg" />
    <span className="mt-2 text-xs font-medium text-[#0F766E]">{message}</span>
  </div>
)
