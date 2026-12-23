import { useState, useEffect, useRef, useCallback, lazy, Suspense, type ReactNode } from 'react'
import { isWorkspaceProject, type User, type Presence } from '@rally/shared'
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import {
  PanelLeft,
  PanelRight,
  PanelBottom,
  Play,
  UserPlus,
  Users,
  Settings,
  Eye,
  Download,
  CloudOff,
  Trash2,
  PenLine,
  Square,
  SquareTerminal,
  KeyRound,
} from 'lucide-react'
import { Live, useLive } from '../services/live'
import { Avatar } from '../components/ui/Avatar'
import { Banner } from '../components/ui/Banner'
import { Brand } from '../components/ui/Brand'
import { AskDialog, type Ask } from '../components/ui/AskDialog'
import { Icon } from '../components/ui/Icon'
import { Modal } from '../components/ui/Modal'
import { Explorer } from '../components/editor/Explorer'
import { Preview } from '../components/workspace/Preview'
import { Chat, type Context } from '../components/chat/Chat'
import { Review, type Inspect } from '../components/workspace/Review'
import { Team } from '../components/workspace/Team'
import { TerminalPanel } from '../components/workspace/TerminalPanel'
import { Secrets } from '../components/workspace/Secrets'
import { downloadFile } from '../utils/download'
const Editor = lazy(() => import('../components/editor/Editor'))
type Props = {
  user: User
  id: string
  shell: string
  theme: string
  toggle: ReactNode
  standalone: boolean
}

export default function ProjectPage({ user, id, shell, theme, toggle, standalone }: Props) {
  const [live] = useState(() => new Live(id, user))
  const { project: p, peer, people, status, error, recoveries, posts, runtime } = useLive(live)
  const [active, focus] = useState<string>(),
    [thread, pick] = useState(''),
    [follow, track] = useState<string>()
  const [tabs, setTabs] = useState<string[]>([]),
    [location, jump] = useState<{ file: string; line: number }>()
  const [team, members] = useState(false),
    [settings, manage] = useState(false),
    [searching, search] = useState(false),
    [secrets, showSecrets] = useState(false)
  const [left, explore] = useState(innerWidth > 800),
    [right, chat] = useState(innerWidth > 980),
    [bottom, preview] = useState(true),
    [consoleOpen, showConsole] = useState<boolean>()
  const [max, zoom] = useState<'editor' | 'preview'>(),
    [dialog, ask] = useState<Ask>(),
    [inspect, review] = useState<Inspect>(),
    [context, attach] = useState<Context>({})
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [cursor, mark] = useState<Partial<Presence>>({})
  const [downloading, setDownloading] = useState(false)
  const me = p?.members.find((m) => m.id === user.id)
  const owner = me?.role === 'owner',
    write = !!me && me.role !== 'viewer'
  const workspace = !!p && isWorkspaceProject(p.items)
  function run() {
    preview(true)
    zoom(undefined)
    if (!workspace) return void live.act({ type: 'build', run: true })
    showConsole(true)
    void live.act({ type: 'runtime', op: runtime.running ? 'stop' : 'run' })
  }
  async function downloadSource() {
    setDownloading(true)
    try {
      const { blob, name } = await live.sourceArchive()
      downloadFile(blob, name)
    } catch (error) {
      live.fail(error)
    } finally {
      setDownloading(false)
    }
  }
  const target = people.find((o) => o.peer === follow)
  const open = useCallback((file: string, line?: number, following = false) => {
    if (!following) track(undefined)
    setTabs((t) => (t.includes(file) ? t : [...t, file]))
    focus(file)
    if (line) jump({ file, line })
    zoom((v) => (v === 'preview' ? undefined : v))
    if (innerWidth < 740) explore(false)
  }, [])
  function close(file: string) {
    const rest = tabs.filter((t) => t !== file)
    setTabs(rest)
    if (active === file) focus(rest.at(-1))
    track(undefined)
  }
  function change(t: string) {
    track(undefined)
    pick(t)
    attach({})
    chat(true)
    zoom(undefined)
    review(undefined)
  }
  function prompt(value: Context) {
    attach(value)
    chat(true)
    zoom(undefined)
    if (innerWidth < 740) explore(false)
  }
  useEffect(() => {
    void live.start()
    const leave = (e: BeforeUnloadEvent) => {
      if (live.hasPending) {
        e.preventDefault()
        e.returnValue = true
      }
    }
    window.addEventListener('beforeunload', leave)
    return () => {
      window.removeEventListener('beforeunload', leave)
      live.stop()
    }
  }, [live])
  useEffect(() => {
    if (!p || !peer) return
    if (!thread) {
      const recent = posts.at(-1)?.thread
      pick(recent ?? p.threads[0].id)
      const main = ['src/App.tsx', 'src/App.jsx', 'app.js', 'server.js', 'index.js', 'main.py']
      const initial =
        main.map((path) => p.items.find((f) => f.path === path)).find(Boolean) ??
        p.items.find((f) => !f.folder)
      if (initial) open(initial.id)
    }
    if (active && !p.items.some((f) => f.id === active)) {
      const rest = tabs.filter((t) => p.items.some((f) => f.id === t))
      setTabs(rest)
      focus(rest.at(-1))
    }
  }, [p, peer])
  useEffect(() => {
    if (!follow) return
    if (!target || target.following) {
      track(undefined)
      return
    }
    if (target.file && target.file !== active && p?.items.some((f) => f.id === target.file))
      open(target.file, undefined, true)
    if (target.thread && p?.threads.some((t) => t.id === target.thread) && target.thread !== thread) {
      pick(target.thread)
      attach({})
    }
  }, [target?.file, target?.thread, target?.following, follow, target?.peer])
  const latest = useRef<Partial<Presence>>({})
  useEffect(() => {
    latest.current = { ...cursor, file: active, thread: thread || undefined, following: follow }
  }, [cursor, active, thread, follow, peer])
  useEffect(() => {
    // A pop-out preview window watches the app; it is not editing, so it shares no cursor.
    if (!peer || standalone) return
    const timer = window.setInterval(() => {
      if (!latest.current) return
      const value = latest.current
      if (!Object.keys(value).length) return
      live.send({ type: 'presence', value: { editing: false, ...value } })
      latest.current = {}
    }, 90)
    return () => clearInterval(timer)
  }, [peer, standalone])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((!e.metaKey && !e.ctrlKey) || standalone || dialog || inspect || team || settings || secrets)
        return
      // Shells use Ctrl shortcuts such as Ctrl+W and Ctrl+B themselves.
      if (e.ctrlKey && e.key !== '`' && (e.target as HTMLElement).closest?.('.xterm')) return
      // In the chat box, Ctrl or Cmd+Enter sends the message instead of running the project.
      if (e.key === 'Enter' && (e.target as HTMLElement).closest?.('.composer')) return
      switch (e.key.toLowerCase()) {
        case 's':
          e.preventDefault()
          break
        case 'b':
          e.preventDefault()
          zoom(undefined)
          explore((v) => !v)
          break
        case 'j':
          e.preventDefault()
          zoom(undefined)
          chat((v) => !v)
          break
        case 'f':
          if (e.shiftKey) {
            e.preventDefault()
            zoom(undefined)
            explore(true)
            search(true)
          }
          break
        case 'w':
          if (active) {
            e.preventDefault()
            close(active)
          }
          break
        case 'enter':
          if (write) {
            e.preventDefault()
            run()
          }
          break
        case '`':
          e.preventDefault()
          zoom(undefined)
          showConsole(!(consoleOpen ?? workspace))
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  const recovery = recoveries.length > 0 && (
    <div className="recover">
      {recoveries.map((f) => (
        <div className="row" key={f.nonce}>
          <CloudOff />
          Unsaved · {f.path}
          <button
            onClick={() =>
              downloadFile(new Blob([f.text], { type: 'text/plain' }), f.path.split('/').at(-1)!)
            }
          >
            <Download />
            Save copy
          </button>
          <button onClick={() => live.discard(f.nonce)}>Dismiss</button>
        </div>
      ))}
    </div>
  )
  const banner = <Banner message={error} close={() => live.patch({ error: '' })} />
  if (!p || !me)
    return (
      <div className="center">
        <Brand />
        <h2>{status}</h2>
        {recovery}
        {banner}
        <a href="/">Back to projects</a>
      </div>
    )
  if (standalone)
    return (
      <main className="standalone">
        <Preview live={live} shell={shell} write={write} standalone />
        {banner}
      </main>
    )
  const online = [...new Set(people.map((o) => o.user))]
    .map((id) => p.members.find((m) => m.id === id)!)
    .filter(Boolean)
  const running = posts.filter((post) => post.status === 'running')
  const narrow = innerWidth < 740
  const files = left && !max,
    assistant = right && !max
  const showPreview = (bottom || max === 'preview') && max !== 'editor'
  const showEditor = max !== 'preview'
  const showTerminal = (consoleOpen ?? workspace) && !max
  return (
    <main className="workspace">
      <nav className="island row top">
        <Brand compact />
        {import.meta.env.DEV && import.meta.env.MODE === 'demo' && <span className="tag">Demo</span>}
        <button className="project" onClick={() => manage(true)}>
          <b className="truncate">{p.name}</b>
          <Settings />
        </button>
        <div className="row panes">
          <Icon
            label="Explorer · ⌘/Ctrl B"
            aria-pressed={files}
            onClick={() => {
              zoom(undefined)
              explore(!files)
              if (narrow) chat(false)
            }}
          >
            <PanelLeft />
          </Icon>
          <Icon
            label="Toggle preview"
            aria-pressed={showPreview}
            onClick={() => {
              zoom(undefined)
              preview(!showPreview)
            }}
          >
            <PanelBottom />
          </Icon>
          <Icon
            label="Terminal · Ctrl `"
            aria-pressed={showTerminal}
            onClick={() => {
              zoom(undefined)
              showConsole(!showTerminal)
            }}
          >
            <SquareTerminal />
          </Icon>
          {workspace && write && (
            <Icon label="Secrets" onClick={() => showSecrets(true)}>
              <KeyRound />
            </Icon>
          )}
          <Icon
            label="Assistant · ⌘/Ctrl J"
            aria-pressed={assistant}
            onClick={() => {
              zoom(undefined)
              chat(!assistant)
              if (narrow) explore(false)
            }}
          >
            <PanelRight />
            {!!running.length && <span className="pulse" />}
          </Icon>
        </div>
        <span className="grow" />
        {status === 'Reconnecting' && (
          <span role="status" className="warning">
            Reconnecting{live.hasPending ? ' · local edits pending' : ''}
          </span>
        )}
        {follow && (
          <button className="following" onClick={() => track(undefined)}>
            <Eye />
            Following {p.members.find((m) => m.id === target?.user)?.name} · Leave
          </button>
        )}
        {import.meta.env.DEV && import.meta.env.MODE === 'demo' && innerWidth > 950 && toggle}
        <button className="faces" aria-label="Online teammates" onClick={() => members(true)}>
          {online.slice(0, 4).map((m) => (
            <Avatar key={m.id} user={m} />
          ))}
          <small>{online.length} online</small>
        </button>
        {write && (
          <button
            className="run"
            aria-label={workspace && runtime.running ? 'Stop project' : 'Run project'}
            onClick={run}
          >
            {workspace && runtime.running ? <Square /> : <Play />}
            <span>{workspace && runtime.running ? 'Stop' : 'Run'}</span>
          </button>
        )}
        <button
          className="download"
          aria-label={downloading ? 'Preparing ZIP…' : 'Download ZIP'}
          title="Download project source"
          disabled={downloading}
          onClick={downloadSource}
        >
          <Download />
          <span>{downloading ? 'Preparing ZIP…' : 'Download ZIP'}</span>
        </button>
        <button className="primary" onClick={() => members(true)} aria-label={owner ? 'Invite' : 'Team'}>
          {owner ? <UserPlus /> : <Users />}
          <span>{owner ? 'Invite' : 'Team'}</span>
        </button>
        <button className="profile" aria-label="Workspace settings" onClick={() => manage(true)}>
          <Avatar user={me} />
        </button>
      </nav>
      {recovery}
      <PanelGroup direction="horizontal" autoSaveId="rally-columns" className="layout">
        {files && (
          <>
            <Panel id="files" order={1} defaultSize={17} minSize={12} maxSize={35} className="side">
              <Explorer {...{ live, active, open, ask, write, searching, search }} />
            </Panel>
            <PanelResizeHandle className="handle" />
          </>
        )}
        <Panel id="center" order={2} minSize={28}>
          <PanelGroup direction="vertical" autoSaveId="rally-rows">
            {showEditor && (
              <Panel id="code" order={1} minSize={18} defaultSize={showTerminal ? 42 : 58}>
                <Suspense fallback={<div className="empty">Loading editor…</div>}>
                  <Editor
                    {...{ live, active, theme, tabs, write, open, close, follow, location }}
                    max={max === 'editor'}
                    toggle={() => zoom(max ? undefined : 'editor')}
                    cursor={mark}
                    explain={(selection) => prompt({ selection, prompt: 'Explain this selection.' })}
                  />
                </Suspense>
              </Panel>
            )}
            {showPreview && showEditor && <PanelResizeHandle className="handle" />}
            {showPreview && (
              <Panel id="preview" order={2} minSize={16} defaultSize={showTerminal ? 33 : 42}>
                <Preview
                  {...{ live, shell, write }}
                  jump={open}
                  max={max === 'preview'}
                  toggle={() => zoom(max ? undefined : 'preview')}
                  ask={(errors) =>
                    prompt({ errors, prompt: 'Investigate this preview error and propose a fix.' })
                  }
                />
              </Panel>
            )}
            {showTerminal && (showEditor || showPreview) && <PanelResizeHandle className="handle" />}
            {showTerminal && (
              <Panel id="terminal" order={3} minSize={12} defaultSize={25}>
                <TerminalPanel {...{ live, write, theme }} />
              </Panel>
            )}
          </PanelGroup>
        </Panel>
        {assistant && (
          <>
            <PanelResizeHandle className="handle" />
            <Panel id="chat" order={3} minSize={22} maxSize={50} defaultSize={27} className="side">
              <Chat
                {...{ live, write, thread, change, ask, context, drafts, setDrafts }}
                setContext={attach}
                inspect={review}
              />
            </Panel>
          </>
        )}
      </PanelGroup>
      {dialog && <AskDialog ask={dialog} close={() => ask(undefined)} />}
      {secrets && <Secrets project={p.id} running={runtime.running} close={() => showSecrets(false)} />}
      {team && (
        <Team
          {...{ live, owner }}
          close={() => members(false)}
          follow={(id) => {
            track(id)
            members(false)
            chat(true)
            zoom(undefined)
          }}
        />
      )}
      {inspect && (
        <Review
          {...{ live, inspect, write }}
          close={() => review(undefined)}
          thread={change}
          revise={(post) => {
            change(post.thread)
            prompt({
              revisionOf: post.id,
              prompt: 'Revise your proposal for “' + post.prompt.slice(0, 200) + '”. ',
              include: post.files,
            })
          }}
        />
      )}
      {settings && (
        <Modal title="Workspace settings" close={() => manage(false)}>
          <div className="row">
            <Avatar user={me} />
            {user.name} · {me.role}
          </div>
          <div className="row">Appearance {toggle}</div>
          <p>
            Use ⌘ or Ctrl with B for files, J for chat, Shift F for search, or Enter to run. Ctrl `
            toggles the terminal. Edits save automatically.
          </p>
          {workspace ? (
            <p>
              Workspace project · Linux container with Node.js 24, npm, git and Python 3. The run
              command, port, environment and sync exclusions come from rally.json. Keep API keys in
              Secrets, not in files. Files created in the terminal sync to the project, except
              node_modules, build output, .env files and binaries.
            </p>
          ) : (
            <p>
              Preview entry · src/main.tsx
              <br />
              React 19.2.3 and React DOM 19.2.3 · JS, JSX, TS, TSX, CSS, JSON, SVG and text files. Add a
              rally.json with a run command to use npm packages and servers in the workspace.
            </p>
          )}
          {owner && (
            <div className="row">
              <button
                onClick={() => {
                  manage(false)
                  ask({
                    title: 'Rename project',
                    initial: p.name,
                    submit: async (name) => !!(await live.act({ type: 'rename', name })),
                  })
                }}
              >
                <PenLine />
                Rename
              </button>
              <button
                className="danger"
                onClick={() => {
                  manage(false)
                  ask({
                    title: 'Delete project?',
                    description:
                      'Permanently remove files, conversations and history. Enter “' +
                      p.name +
                      '” to confirm.',
                    initial: '',
                    confirm: 'Delete',
                    submit: async (name) => {
                      if (!(await live.act({ type: 'deleteProject', name }))) return false
                      window.location.assign('/')
                    },
                  })
                }}
              >
                <Trash2 />
                Delete
              </button>
            </div>
          )}
          <hr />
          <a href="/">All projects</a>
        </Modal>
      )}
      {banner}
    </main>
  )
}
