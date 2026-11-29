import React from 'react'
import { CheckCircle2, AlertTriangle, AlertCircle, Info, X } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { cn } from '../../utils/cn'

export const ToastContainer: React.FC = () => {
  const { toasts, removeToast } = useApp()

  if (toasts.length === 0) return null

  return (
    <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-sm w-full pointer-events-none">
      {toasts.map((toast) => {
        const icons = {
          success: <CheckCircle2 className="w-5 h-5 text-[#059669] shrink-0" />,
          warning: <AlertTriangle className="w-5 h-5 text-[#D97706] shrink-0" />,
          error: <AlertCircle className="w-5 h-5 text-[#DC2626] shrink-0" />,
          info: <Info className="w-5 h-5 text-[#0F766E] shrink-0" />,
        }

        const borderColors = {
          success: 'border-[#059669]/30 bg-white',
          warning: 'border-[#D97706]/30 bg-white',
          error: 'border-[#DC2626]/30 bg-white',
          info: 'border-[#0F766E]/30 bg-white',
        }

        return (
          <div
            key={toast.id}
            className={cn(
              'pointer-events-auto flex items-start gap-3 p-4 rounded-xl border shadow-lg transition-all animate-slide-up',
              borderColors[toast.type]
            )}
          >
            {icons[toast.type]}
            <div className="flex-1 min-w-0 text-left">
              <h4 className="text-xs font-semibold text-[#0F172A]">{toast.title}</h4>
              {toast.description && (
                <p className="text-xs text-[#64748B] mt-0.5 line-clamp-2 leading-relaxed">{toast.description}</p>
              )}
            </div>
            <button
              onClick={() => removeToast(toast.id)}
              aria-label="Dismiss toast"
              className="text-[#64748B] hover:text-[#0F172A] rounded p-1 hover:bg-[#F8FAFC] transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
