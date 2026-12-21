import { useState } from 'react'
import { Modal } from './Modal'

// A small dialog that asks for a name or a confirmation.
export type Ask = {
  title: string
  initial?: string
  confirm?: string
  description?: string
  submit: (v: string) => Promise<boolean | void>
}
export function AskDialog({ ask, close }: { ask: Ask; close: () => void }) {
  const [value, set] = useState(ask.initial ?? '')
  const [busy, wait] = useState(false)
  return (
    <Modal title={ask.title} close={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          wait(true)
          try {
            if ((await ask.submit(value.trim())) !== false) close()
          } finally {
            wait(false)
          }
        }}
      >
        {ask.description && <p>{ask.description}</p>}
        {ask.initial !== undefined && (
          <input
            required
            autoFocus
            value={value}
            aria-label={ask.title}
            onChange={(e) => set(e.target.value)}
            onFocus={(e) => e.target.select()}
          />
        )}
        <div className="row end">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button disabled={busy} className={ask.confirm === 'Delete' ? 'danger' : 'primary'}>
            {ask.confirm ?? 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
