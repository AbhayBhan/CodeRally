import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, Building2, Check, Copy, UserPlus, X } from 'lucide-react'
import type { CompanyRole, CompanyView } from '@rally/shared'
import { api } from '../services/api'
import { Avatar } from '../components/ui/Avatar'
import { Banner } from '../components/ui/Banner'
import { when } from '../utils/format'
import { useSubmit } from '../hooks/useSubmit'
import { roles, label } from '../utils/roles'

// Members, roles and invitations. Owners and admins manage; everyone else sees who is in.
export default function CompanyPage({ me, toggle }: { me: string; toggle: ReactNode }) {
  const [view, set] = useState<CompanyView>()
  const [name, rename] = useState('')
  const [invite, draft] = useState<{ email: string; role: CompanyRole }>({
    email: '',
    role: 'member',
  })
  const [link, made] = useState<{ email: string; url: string } | null>(null)
  const [copied, copy] = useState(false)
  const [removing, confirm] = useState<string | null>(null)
  const { busy, error, fail, run } = useSubmit()
  const load = () =>
    api<CompanyView>('company')
      .then((v) => {
        set(v)
        rename(v.company.name)
      })
      .catch((e) => fail(e.message))
  useEffect(() => {
    void load()
  }, [])
  const managing = view?.role === 'owner' || view?.role === 'admin'
  const owner = view?.role === 'owner'
  const act = (path: string, body: unknown) =>
    run(async () => {
      await api(path, body)
      await load()
    })
  return (
    <main className="dashboard company">
      <nav className="row">
        <a href="/" className="row">
          <ArrowLeft />
          Projects
        </a>
        <span className="grow" />
        {toggle}
      </nav>
      <section className="library">
        {!view ? (
          <div className="empty">{error ? <a href="/">Return home</a> : 'Loading company…'}</div>
        ) : (
          <>
            <div className="row">
              <Building2 />
              {managing ? (
                <form
                  className="row rename"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void act('company', { name })
                  }}
                >
                  <input
                    aria-label="Company name"
                    required
                    maxLength={80}
                    value={name}
                    onChange={(e) => rename(e.target.value)}
                  />
                  {name.trim() !== view.company.name && (
                    <button className="primary" disabled={busy}>
                      Save name
                    </button>
                  )}
                </form>
              ) : (
                <h1>{view.company.name}</h1>
              )}
              <span className="grow" />
              <span className="tag">You are {label(view.role).toLowerCase()}</span>
            </div>
            <p className="muted">
              Everyone in the company sees every company project. Owners and admins edit and manage them,
              members edit, viewers only view.
            </p>

            {managing && (
              <section className="island panel-card">
                <h2>
                  <UserPlus />
                  Invite someone
                </h2>
                <form
                  className="row invite"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void run(async () => {
                      const result = await api<{ link: string }>('company/invites', invite)
                      made({ email: invite.email, url: result.link })
                      copy(false)
                      draft({ ...invite, email: '' })
                      await load()
                    })
                  }}
                >
                  <input
                    required
                    type="email"
                    placeholder="name@company.com"
                    aria-label="Email to invite"
                    value={invite.email}
                    onChange={(e) => draft({ ...invite, email: e.target.value })}
                  />
                  <select
                    aria-label="Role for the invite"
                    value={invite.role}
                    onChange={(e) => draft({ ...invite, role: e.target.value as CompanyRole })}
                  >
                    {roles
                      .filter((r) => owner || r.value !== 'admin')
                      .map((r) => (
                        <option key={r.value} value={r.value}>
                          {r.label} · {r.detail}
                        </option>
                      ))}
                  </select>
                  <button className="primary" disabled={busy}>
                    Create invite link
                  </button>
                </form>
                {link && (
                  <div className="invite-link">
                    <p>
                      Send this link to <b>{link.email}</b>. It works once and expires in 7 days.
                    </p>
                    <div className="row">
                      <input
                        readOnly
                        aria-label="Invite link"
                        value={link.url}
                        onFocus={(e) => e.target.select()}
                      />
                      <button
                        onClick={() =>
                          navigator.clipboard
                            .writeText(link.url)
                            .then(() => copy(true))
                            .catch(() => fail('Copy failed. Select the link and copy it.'))
                        }
                      >
                        {copied ? <Check /> : <Copy />}
                        {copied ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  </div>
                )}
              </section>
            )}

            <section className="island panel-card">
              <h2>People · {view.members.length}</h2>
              <ul className="people">
                {view.members.map((m) => {
                  const self = m.id === me
                  const editable =
                    managing && !self && m.role !== 'owner' && (owner || m.role !== 'admin')
                  return (
                    <li key={m.id} className="row">
                      <Avatar user={m} />
                      <div className="grow">
                        <b>
                          {m.name}
                          {self && ' (you)'}
                        </b>
                        <small>
                          {m.email} · joined {when(m.joined)}
                        </small>
                      </div>
                      {editable ? (
                        <>
                          <select
                            aria-label={'Role of ' + m.name}
                            value={m.role}
                            disabled={busy}
                            onChange={(e) =>
                              void act('company/members/' + m.id, { role: e.target.value })
                            }
                          >
                            {roles
                              .filter((r) => owner || r.value !== 'admin')
                              .map((r) => (
                                <option key={r.value} value={r.value}>
                                  {r.label}
                                </option>
                              ))}
                          </select>
                          {removing === m.id ? (
                            <>
                              <button
                                className="danger"
                                disabled={busy}
                                onClick={() => {
                                  confirm(null)
                                  void act('company/members/' + m.id + '/remove', {})
                                }}
                              >
                                Remove {m.name}
                              </button>
                              <button aria-label="Keep" onClick={() => confirm(null)}>
                                <X />
                              </button>
                            </>
                          ) : (
                            <button onClick={() => confirm(m.id)}>Remove</button>
                          )}
                        </>
                      ) : (
                        <span className="tag">{label(m.role)}</span>
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>

            {managing && view.invites.length > 0 && (
              <section className="island panel-card">
                <h2>Pending invitations · {view.invites.length}</h2>
                <ul className="people">
                  {view.invites.map((i) => (
                    <li key={i.id} className="row">
                      <div className="grow">
                        <b>{i.email}</b>
                        <small>
                          {label(i.role)} · invited by {i.by} · expires{' '}
                          {new Date(i.expires).toLocaleDateString()}
                        </small>
                      </div>
                      <button
                        disabled={busy}
                        onClick={() => void act('company/invites/' + i.id + '/revoke', {})}
                      >
                        Revoke
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </section>
      <Banner message={error} close={() => fail('')} />
    </main>
  )
}
