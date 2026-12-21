import { useEffect, useState, lazy, Suspense } from 'react'
import { api, ApiError } from './services/api'
import { Brand } from './components/ui/Brand'
import { useTheme } from './hooks/useTheme'
import AuthPage from './pages/AuthPage'
import CompanyPage from './pages/CompanyPage'
import DashboardPage from './pages/DashboardPage'
import InvitePage from './pages/InvitePage'
import JoinPage from './pages/JoinPage'
import type { Session } from './types'

const ProjectPage = lazy(() => import('./pages/ProjectPage'))

// Routes: /login, /signup, /invite/<key>, /join/<key>, /company, /p/<project>, /preview/<project>
// and the dashboard at /.
const [, route, param] = location.pathname.split('/')

export default function App() {
  const { theme, toggle } = useTheme()
  const [session, set] = useState<Session | { user: null; local?: boolean } | null>(),
    [error, fail] = useState('')
  useEffect(() => {
    api<Session>('me')
      .then(set)
      .catch((e) => (e instanceof ApiError && e.status === 401 ? set(null) : fail(e.message)))
  }, [])
  const joining = route === 'join' && param
  const loading = (
    <div className="center" role="status">
      <Brand />
      Opening workspace…
    </div>
  )
  if (error)
    return (
      <div className="center">
        <Brand />
        <p role="alert">{error}</p>
        <a href="/">Return home</a>
      </div>
    )
  if (session === undefined) return loading
  if (route === 'invite' && param)
    return <InvitePage token={param} signedIn={session?.user?.name} toggle={toggle} />
  if (!session?.user)
    return (
      <AuthPage
        mode={route === 'signup' ? 'signup' : 'login'}
        toggle={toggle}
        next={joining ? location.pathname : '/'}
      />
    )
  if (joining) return <JoinPage invite={param} user={session.user} toggle={toggle} fail={fail} />
  if (route === 'login' || route === 'signup') {
    location.replace('/')
    return loading
  }
  if (route === 'company') return <CompanyPage me={session.user.id} toggle={toggle} />
  return ['p', 'preview'].includes(route) && param ? (
    <Suspense fallback={loading}>
      <ProjectPage
        {...session}
        id={param}
        theme={theme}
        toggle={toggle}
        standalone={route === 'preview'}
      />
    </Suspense>
  ) : (
    <DashboardPage
      user={session.user}
      email={session.email}
      company={session.company}
      toggle={toggle}
      workspaces={!!session.workspaces}
    />
  )
}
