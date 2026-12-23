import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'

type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

const toneClasses: Record<BadgeTone, string> = {
  neutral: 'border-[#cbd5e1] bg-[#f1f5f9] text-[#334155]',
  info: 'border-[#bfdbfe] bg-[#eff6ff] text-[#1e3a8a]',
  success: 'border-[#86efac] bg-[#dcfce7] text-[#166534]',
  warning: 'border-[#fcd34d] bg-[#fef3c7] text-[#92400e]',
  danger: 'border-[#fca5a5] bg-[#fee2e2] text-[#991b1b]',
}

export function Badge({
  tone = 'neutral',
  icon,
  className,
  children,
}: {
  tone?: BadgeTone
  icon?: ReactNode
  className?: string
  children: ReactNode
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-semibold leading-none whitespace-nowrap',
        toneClasses[tone],
        className,
      )}
    >
      {icon}
      <span>{children}</span>
    </span>
  )
}
