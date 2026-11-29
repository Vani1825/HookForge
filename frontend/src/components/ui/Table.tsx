import React, { type HTMLAttributes, type ThHTMLAttributes, type TdHTMLAttributes } from 'react'
import { cn } from '../../utils/cn'
import { Loader2 } from 'lucide-react'

export interface TableProps extends HTMLAttributes<HTMLTableElement> {
  containerClassName?: string
}

export const Table = React.forwardRef<HTMLTableElement, TableProps>(
  ({ className, containerClassName, ...props }, ref) => (
    <div className={cn('w-full overflow-x-auto rounded-xl border border-[#E2E8F0] bg-white shadow-xs', containerClassName)}>
      <table
        ref={ref}
        className={cn('w-full caption-bottom text-xs sm:text-sm text-left border-collapse text-[#0F172A]', className)}
        {...props}
      />
    </div>
  )
)
Table.displayName = 'Table'

export const TableHeader = React.forwardRef<HTMLTableSectionElement, HTMLAttributes<HTMLTableSectionElement>>(
  ({ className, ...props }, ref) => (
    <thead
      ref={ref}
      className={cn('bg-[#F8FAFC] border-b border-[#E2E8F0] text-3xs sm:text-xs font-semibold text-[#64748B] uppercase tracking-wider', className)}
      {...props}
    />
  )
)
TableHeader.displayName = 'TableHeader'

export const TableBody = React.forwardRef<HTMLTableSectionElement, HTMLAttributes<HTMLTableSectionElement>>(
  ({ className, ...props }, ref) => (
    <tbody
      ref={ref}
      className={cn('divide-y divide-[#E2E8F0] bg-white [&_tr:last-child]:border-0', className)}
      {...props}
    />
  )
)
TableBody.displayName = 'TableBody'

export const TableFooter = React.forwardRef<HTMLTableSectionElement, HTMLAttributes<HTMLTableSectionElement>>(
  ({ className, ...props }, ref) => (
    <tfoot
      ref={ref}
      className={cn('border-t border-[#E2E8F0] bg-[#F8FAFC] font-medium text-[#0F172A]', className)}
      {...props}
    />
  )
)
TableFooter.displayName = 'TableFooter'

export const TableRow = React.forwardRef<HTMLTableRowElement, HTMLAttributes<HTMLTableRowElement>>(
  ({ className, ...props }, ref) => (
    <tr
      ref={ref}
      className={cn(
        'border-b border-[#E2E8F0] transition-colors hover:bg-[#F8FAFC]/80 data-[state=selected]:bg-[#F0FDFA]',
        className
      )}
      {...props}
    />
  )
)
TableRow.displayName = 'TableRow'

export const TableHead = React.forwardRef<HTMLTableCellElement, ThHTMLAttributes<HTMLTableCellElement>>(
  ({ className, ...props }, ref) => (
    <th
      ref={ref}
      className={cn(
        'h-10 px-4 py-3 text-left align-middle font-semibold text-[#64748B] text-3xs sm:text-xs uppercase tracking-wider whitespace-nowrap [&:has([role=checkbox])]:pr-0',
        className
      )}
      {...props}
    />
  )
)
TableHead.displayName = 'TableHead'

export const TableCell = React.forwardRef<HTMLTableCellElement, TdHTMLAttributes<HTMLTableCellElement>>(
  ({ className, ...props }, ref) => (
    <td
      ref={ref}
      className={cn('p-4 align-middle text-xs sm:text-sm text-[#0F172A] [&:has([role=checkbox])]:pr-0', className)}
      {...props}
    />
  )
)
TableCell.displayName = 'TableCell'

export const TableCaption = React.forwardRef<HTMLTableCaptionElement, HTMLAttributes<HTMLTableCaptionElement>>(
  ({ className, ...props }, ref) => (
    <caption
      ref={ref}
      className={cn('mt-3 p-2 text-xs text-[#64748B] text-center', className)}
      {...props}
    />
  )
)
TableCaption.displayName = 'TableCaption'

export interface TableEmptyProps {
  colSpan: number
  title?: string
  description?: string
  action?: React.ReactNode
  icon?: React.ReactNode
}

export const TableEmpty: React.FC<TableEmptyProps> = ({
  colSpan,
  title = 'No records found',
  description = 'There are no items to display matching your criteria.',
  action,
  icon,
}) => (
  <TableRow>
    <TableCell colSpan={colSpan} className="text-center py-12">
      <div className="flex flex-col items-center justify-center space-y-2">
        {icon && <div className="text-[#64748B] mb-1">{icon}</div>}
        <h4 className="text-sm font-semibold text-[#0F172A]">{title}</h4>
        <p className="text-xs text-[#64748B] max-w-sm">{description}</p>
        {action && <div className="pt-2">{action}</div>}
      </div>
    </TableCell>
  </TableRow>
)

export interface TableLoadingProps {
  colSpan: number
  rows?: number
  label?: string
}

export const TableLoading: React.FC<TableLoadingProps> = ({
  colSpan,
  rows = 4,
  label = 'Loading data...',
}) => (
  <>
    <TableRow>
      <TableCell colSpan={colSpan} className="text-center py-8">
        <div className="flex items-center justify-center gap-2 text-xs text-[#0F766E] font-medium">
          <Loader2 className="w-4 h-4 animate-spin text-[#0F766E]" />
          <span>{label}</span>
        </div>
      </TableCell>
    </TableRow>
    {Array.from({ length: Math.max(0, rows - 1) }).map((_, i) => (
      <TableRow key={i}>
        <TableCell colSpan={colSpan} className="py-4">
          <div className="h-4 bg-slate-100 animate-pulse rounded" />
        </TableCell>
      </TableRow>
    ))}
  </>
)
