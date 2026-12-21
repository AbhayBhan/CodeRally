import type { ButtonHTMLAttributes } from 'react'
import * as Tooltip from '@radix-ui/react-tooltip'

// An icon-only button. The label is its accessible name and its tooltip.
export function Icon({
  label,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          aria-label={label}
          {...props}
          className={'icon ' + (props.className ?? '')}
        >
          {children}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="tip" sideOffset={6}>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}
