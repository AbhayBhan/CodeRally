import { useEffect, useState, type ReactNode } from 'react'
import { ArrowRight, LogOut } from 'lucide-react'
import type { CompanyRole } from '@rally/shared'
import { api } from '../services/api'
import { Banner } from '../components/ui/Banner'
import { Brand } from '../components/ui/Brand'
import { useSubmit } from '../hooks/useSubmit'
import { label } from '../utils/roles'

type InviteInfo = { company: string; email: string; role: CompanyRole; by: string; account: boolean }

// Accepting an invitation creates the account for the invited address and joins the company.
export default function InvitePage({
  token,
  signedIn,
  toggle,
}: {
  token: string
  signedIn?: string
  toggle: ReactNode
}) {
  const [info, load] = useState<InviteInfo | null>()
  const [form, set] = useState({ name: '', password: '' })
  const { busy, error, fail, run } = useSubmit()
  useEffect(() => {
    api<InviteInfo>('invites/' + token)
      .then(load)
      .catch((e) => {
        load(null)
        fail(e.message)
      })
  }, [token])
  return (
    <main className="center">
      <section className="welcome island auth">
        <Brand />
        {info === undefined ? (
          <p>Opening invitation…</p>
        ) : info === null ? (
          <>
            <h1>Invitation unavailable</h1>
            <p>{error || 'This invitation has expired or was already used.'}</p>
            <a href="/">Go to Code Rally</a>
          </>
        ) : signedIn ? (
          <>
            <h1>Join {info.company}</h1>
            <p>
              You are signed in as {signedIn}. This invitation is for {info.email}. Log out first, then
              open the link again.
            </p>
            <button className="primary" onClick={() => api('logout', {}).then(() => location.reload())}>
              <LogOut />
              Log out
            </button>
          </>
        ) : (
          <>
            <h1>Join {info.company}</h1>
            <p>
              {info.by} invited <b>{info.email}</b> as {label(info.role).toLowerCase()}.
              {info.account
                ? ' Enter your password to join.'
                : ' Choose your name and a password to create your account.'}
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void run(async () => {
                  await api(
                    'invites/' + token + '/accept',
                    info.account ? { password: form.password } : form,
                  )
                  location.assign('/')
                })
              }}
            >
              {!info.account && (
                <label>
                  Your name
                  <input
                    required
                    maxLength={80}
                    autoComplete="name"
                    value={form.name}
                    onChange={(e) => set({ ...form, name: e.target.value })}
                  />
                </label>
              )}
              <label>
                Password
                <input
                  required
                  type="password"
                  minLength={info.account ? undefined : 10}
                  autoComplete={info.account ? 'current-password' : 'new-password'}
                  value={form.password}
                  onChange={(e) => set({ ...form, password: e.target.value })}
                />
                {!info.account && <small>At least 10 characters.</small>}
              </label>
              <button className="primary" disabled={busy}>
                {busy ? 'Please wait…' : 'Join ' + info.company}
                <ArrowRight />
              </button>
            </form>
          </>
        )}
      </section>
      {toggle}
      <Banner message={info === null ? '' : error} close={() => fail('')} />
    </main>
  )
}
