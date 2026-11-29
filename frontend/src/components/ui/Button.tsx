import React, { type ButtonHTMLAttributes } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '../../utils/cn'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger'
  size?: 'sm' | 'md' | 'lg'
  isLoading?: boolean
  leftIcon?: React.ReactNode
  rightIcon?: React.ReactNode
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant = 'primary',
      size = 'md',
      isLoading = false,
      leftIcon,
      rightIcon,
      disabled,
      children,
      ...props
    },
    ref
  ) => {
    const baseStyles =
      'inline-flex items-center justify-center font-medium transition-colors rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:opacity-50 disabled:pointer-events-none select-none cursor-pointer'

    const sizeStyles = {
      sm: 'text-xs px-2.5 py-1.5 gap-1.5',
      md: 'text-sm px-3.5 py-2 gap-2',
      lg: 'text-base px-4 py-2.5 gap-2.5',
    }

    const variantStyles = {
      primary:
        'bg-[#0F766E] text-white hover:bg-[#0D655E] active:bg-[#134E4A] focus-visible:ring-[#0F766E] border border-[#0F766E] shadow-xs',
      secondary:
        'bg-[#14B8A6] text-white hover:bg-[#0D9488] active:bg-[#0F766E] focus-visible:ring-[#14B8A6] border border-[#14B8A6] shadow-xs',
      outline:
        'bg-white text-[#0F172A] hover:bg-[#F8FAFC] hover:border-[#CBD5E1] focus-visible:ring-[#0F766E] border border-[#E2E8F0] shadow-2xs',
      ghost:
        'bg-transparent text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#0F172A] focus-visible:ring-[#0F766E]',
      danger:
        'bg-[#DC2626] text-white hover:bg-[#B91C1C] active:bg-[#991B1B] focus-visible:ring-[#DC2626] border border-[#DC2626] shadow-xs',
    }

    return (
      <button
        ref={ref}
        disabled={disabled || isLoading}
        className={cn(baseStyles, sizeStyles[size], variantStyles[variant], className)}
        {...props}
      >
        {isLoading && <Loader2 className="w-4 h-4 animate-spin" />}
        {!isLoading && leftIcon}
        <span>{children}</span>
        {!isLoading && rightIcon}
      </button>
    )
  }
)

Button.displayName = 'Button'
