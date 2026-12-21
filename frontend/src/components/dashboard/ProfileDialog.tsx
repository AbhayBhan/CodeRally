import { useState, type ReactNode } from 'react'
import { LogOut } from 'lucide-react'
import type { User } from '@rally/shared'
import { api } from '../../services/api'
import { Avatar } from '../ui/Avatar'
import { Modal } from '../ui/Modal'
import type { Session } from '../../types'

// Your name, company and appearance, and signing out.
export function ProfileDialog({
  user,
  email,
  company,
  toggle,
  close,
  fail,
}: {
  user: User
  email?: string
  company?: Session['company']
  toggle: ReactNode
  close: () => void
  fail: (message: string) => void
}) {
  const [display, rename] = useState(user.name)
  return (
    <Modal title="Profile" close={close}>
      <p className="row">
        <Avatar user={user} />
        {user.name}
        {email && <small className="muted">{email}</small>}
      </p>
      {company && (
        <p className="muted">
          {company.name} · {company.role}
        </p>
      )}
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          try {
            await api('profile', { name: display })
            location.reload()
          } catch (e) {
            fail((e as Error).message)
          }
        }}
      >
        <label>
          Display name
          <input required maxLength={80} value={display} onChange={(e) => rename(e.target.value)} />
        </label>
        <button disabled={display.trim() === user.name} className="primary">
          Save name
        </button>
      </form>
      <div className="row">Appearance {toggle}</div>
      <hr />
      <button
        onClick={async () => {
          try {
            await api('logout', {})
            location.assign('/')
          } catch (e) {
            fail((e as Error).message)
          }
        }}
      >
        <LogOut />
        Sign out
      </button>
    </Modal>
  )
}
