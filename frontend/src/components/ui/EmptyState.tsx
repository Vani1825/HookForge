import React, { type ReactNode } from 'react'
import { Inbox } from 'lucide-react'
import { cn } from '../../utils/cn'

interface EmptyStateProps {
  icon?: ReactNode
  title: string
  description: string
  action?: ReactNode
  className?: string
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  icon,
  title,
  description,
  action,
  className,
}) => {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center text-center p-8 sm:p-12 border-2 border-dashed border-[#E2E8F0] rounded-xl bg-[#F8FAFC] my-4',
        className
      )}
    >
      <div className="w-12 h-12 rounded-xl bg-[#F0FDFA] flex items-center justify-center text-[#0F766E] mb-3 border border-[#CCFBF1] shadow-2xs">
        {icon || <Inbox className="w-6 h-6 text-[#0F766E]" />}
      </div>
      <h3 className="text-sm font-semibold text-[#0F172A]">{title}</h3>
      <p className="text-xs text-[#64748B] max-w-sm mt-1 mb-4 leading-relaxed">{description}</p>
      {action && <div>{action}</div>}
    </div>
  )
}
