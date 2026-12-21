import { X } from 'lucide-react'
import { Icon } from './Icon'

// A dismissible error message at the bottom of the page.
export function Banner({ message, close }: { message: string; close: () => void }) {
  return message ? (
    <div className="banner row" role="alert">
      {message}
      <Icon label="Dismiss" onClick={close}>
        <X />
      </Icon>
    </div>
  ) : null
}
