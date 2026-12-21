import { useEffect, useState, type ReactNode } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  Boxes,
  Building2,
  ChevronDown,
  FolderCode,
  Plus,
  Search,
  Users,
} from 'lucide-react'
import type { Listing, User } from '@rally/shared'
import { api } from '../services/api'
import { Avatar } from '../components/ui/Avatar'
import { Banner } from '../components/ui/Banner'
import { Brand } from '../components/ui/Brand'
import { CreateCompany } from '../components/company/CreateCompany'
import { NewProjectDialog } from '../components/dashboard/NewProjectDialog'
import { ProfileDialog } from '../components/dashboard/ProfileDialog'
import { when } from '../utils/format'
import type { Session } from '../types'

// The project library: every project you can open, with filters and search.
export default function DashboardPage({
  user,
  email,
  company,
  toggle,
  workspaces,
}: {
  user: User
  email?: string
  company?: Session['company']
  toggle: ReactNode
  workspaces: boolean
}) {
  const [projects, set] = useState<Listing[]>(),
    [query, search] = useState(''),
    [filter, choose] = useState('All')
  const [create, show] = useState(false),
    [profile, open] = useState(false),
    [error, fail] = useState('')
  const load = () =>
    api<Listing[]>('projects')
      .then(set)
      .catch((e) => fail(e.message))
  useEffect(() => {
    void load()
  }, [])
  const visible = projects?.filter(
    (p) =>
      (filter === 'All' || (filter === 'Owned') === (p.role === 'owner')) &&
      p.name.toLowerCase().includes(query.toLowerCase()),
  )
  return (
    <main className="dashboard">
      <nav className="row">
        <Brand />
        <span className="grow" />
        {company && (
          <a className="button company-link" href="/company">
            <Building2 />
            {company.name}
          </a>
        )}
        {toggle}
        <button onClick={() => open(true)}>
          <Avatar user={user} />
          {user.name}
          <ChevronDown />
        </button>
      </nav>
      <section className="library">
        {!company && <CreateCompany />}
        <div className="row">
          <h1>Projects</h1>
          <div className="grow" />
          <button className="primary" onClick={() => show(true)}>
            <Plus />
            New project
          </button>
        </div>
        <div className="row filters">
          {['All', 'Owned', 'Shared'].map((f) => (
            <button key={f} aria-pressed={filter === f} onClick={() => choose(f)}>
              {f}
            </button>
          ))}
          <span className="grow" />
          <label className="search">
            <Search />
            <input placeholder="Find a project" value={query} onChange={(e) => search(e.target.value)} />
          </label>
        </div>
        {!visible ? (
          <div className="empty">
            {error ? <button onClick={load}>Retry</button> : 'Loading projects…'}
          </div>
        ) : !visible.length ? (
          <div className="empty island">
            <Boxes />
            <h2>{projects?.length ? 'No matching projects' : 'Start with a React playground'}</h2>
            <p>
              {projects?.length
                ? 'Try another name or filter.'
                : 'Edit together, ask AI for changes, and see a live preview.'}
            </p>
            <button onClick={() => (projects?.length ? (search(''), choose('All')) : show(true))}>
              {projects?.length ? 'Clear filters' : 'Create your first project'}
              <ArrowRight />
            </button>
          </div>
        ) : (
          <div className="cards">
            {visible.map((p) => (
              <a className="card island" href={'/p/' + p.id} key={p.id}>
                <div className="row">
                  <FolderCode />
                  <span className="grow" />
                  <span className="tag">{p.role}</span>
                  <ArrowUpRight />
                </div>
                <h2>{p.name}</h2>
                <div className="row muted">
                  <Users />
                  {p.count}
                  <span className="grow" />
                  {when(p.updated)}
                </div>
              </a>
            ))}
          </div>
        )}
      </section>
      {profile && (
        <ProfileDialog
          user={user}
          email={email}
          company={company}
          toggle={toggle}
          close={() => open(false)}
          fail={fail}
        />
      )}
      {create && <NewProjectDialog close={() => show(false)} fail={fail} workspaces={workspaces} />}
      <Banner message={error} close={() => fail('')} />
    </main>
  )
}
