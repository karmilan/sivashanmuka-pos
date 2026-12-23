import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils'

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 rounded-lg whitespace-nowrap font-semibold transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[#1e40af] disabled:pointer-events-none disabled:opacity-55',
  {
    variants: {
      variant: {
        default: 'bg-[#1e40af] text-white hover:bg-[#1e3a8a]',
        success: 'bg-[#15803d] text-white hover:bg-[#166534]',
        secondary: 'border border-[#cbd5e1] bg-white text-[#0f172a] hover:bg-[#f1f5f9]',
        danger: 'bg-[#b91c1c] text-white hover:bg-[#991b1b]',
        dangerOutline: 'border border-[#fca5a5] bg-white text-[#991b1b] hover:bg-[#fee2e2]',
        ghost: 'bg-transparent text-[#334155] hover:bg-[#f1f5f9]',
      },
      size: {
        default: 'min-h-12 px-5 text-sm',
        lg: 'min-h-14 px-6 text-base font-bold',
        small: 'min-h-11 px-4 text-sm',
        icon: 'min-h-11 min-w-11 size-11 p-0',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
)

type ButtonProps = Omit<ComponentProps<'button'>, 'size'> & VariantProps<typeof buttonVariants> & { asChild?: boolean }

export function Button({ className, variant, size, asChild = false, ...props }: ButtonProps) {
  const Component = asChild ? Slot : 'button'
  return <Component data-slot="button" className={cn(buttonVariants({ variant, size }), className)} {...props} />
}
