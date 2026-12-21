import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import * as Dialog from '@radix-ui/react-dialog'
import { Icon } from './Icon'

export function Modal({
  title,
  close,
  children,
  wide = false,
  className = '',
}: {
  title: string
  close: () => void
  children: ReactNode
  wide?: boolean
  className?: string
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content
          aria-describedby={undefined}
          className={'modal island ' + (wide ? 'wide ' : '') + className}
        >
          <div className="row">
            <Dialog.Title>{title}</Dialog.Title>
            <span className="grow" />
            <Icon label="Close" onClick={close}>
              <X />
            </Icon>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
