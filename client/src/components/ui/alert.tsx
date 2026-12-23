import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'
import { AlertCircleIcon, AlertTriangleIcon, CheckCircleIcon, InfoIcon } from './icons'

type AlertTone = 'info' | 'success' | 'warning' | 'danger'

const alertStyles: Record<AlertTone, string> = {
  info: 'border-[#bfdbfe] bg-[#eff6ff] text-[#1e3a8a]',
  success: 'border-[#86efac] bg-[#dcfce7] text-[#166534]',
  warning: 'border-[#fcd34d] bg-[#fef3c7] text-[#92400e]',
  danger: 'border-[#fca5a5] bg-[#fee2e2] text-[#991b1b]',
}

function ToneIcon({ tone }: { tone: AlertTone }) {
  if (tone === 'success') return <CheckCircleIcon size={18} className="shrink-0 mt-0.5" />
  if (tone === 'warning') return <AlertTriangleIcon size={18} className="shrink-0 mt-0.5" />
  if (tone === 'danger') return <AlertCircleIcon size={18} className="shrink-0 mt-0.5" />
  return <InfoIcon size={18} className="shrink-0 mt-0.5" />
}

export function Alert({
  tone = 'info',
  role,
  className,
  children,
}: {
  tone?: AlertTone
  role?: 'alert' | 'status'
  className?: string
  children: ReactNode
}) {
  return (
    <div
      role={role ?? (tone === 'danger' ? 'alert' : 'status')}
      aria-live={tone === 'danger' ? 'assertive' : 'polite'}
      className={cn(
        'flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-sm font-medium',
        alertStyles[tone],
        className,
      )}
    >
      <ToneIcon tone={tone} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}
