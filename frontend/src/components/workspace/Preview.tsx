import { useEffect, useRef, useState } from 'react'
import { view as viewSchema, type View } from '@rally/shared'
import {
  ExternalLink,
  Smartphone,
  Tablet,
  Monitor,
  RotateCw,
  Play,
  Square,
  TriangleAlert,
  Maximize2,
  Minimize2,
  RefreshCcw,
  Sparkles,
  X,
} from 'lucide-react'
import { isWorkspaceProject, type Artifact, type Diagnostic } from '@rally/shared'
import { Icon } from '../ui/Icon'
import { api } from '../../services/api'
import { type Live, useLive } from '../../services/live'

type Props = {
  live: Live
  shell: string
  write: boolean
  standalone?: boolean
  max?: boolean
  toggle?: () => void
  jump?: (file: string, line?: number) => void
  ask?: (message: string) => void
}
function Sandbox({
  shell,
  live,
  id,
  report,
}: {
  shell: string
  live: Live
  id: string
  report: (s: string) => void
}) {
  if (import.meta.env.DEV && import.meta.env.MODE === 'demo')
    return <iframe title="Example timer" sandbox="allow-scripts" srcDoc={shell} />
  return <RemotePreview shell={shell} id={id} live={live} report={report} />
}
function RemotePreview({
  shell,
  live,
  id,
  report,
}: {
  shell: string
  live: Live
  id: string
  report: (s: string) => void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [loaded, set] = useState(false)
  useEffect(() => {
    let port: MessagePort | undefined,
      dead = false
    const ready = (e: MessageEvent) => {
      if (e.origin !== shell || e.source !== frame.current?.contentWindow || e.data !== 'ready' || port)
        return
      const channel = new MessageChannel()
      port = channel.port1
      port.onmessage = async (event) => {
        if (typeof event.data === 'string') report(event.data.slice(0, 1500))
        else if (event.data?.ready) {
          try {
            const bundle = await api<Artifact>(live.id + '/build/' + id)
            if (!dead) {
              port?.postMessage(bundle)
              set(true)
            }
          } catch {
            if (!dead) report('Unable to retrieve the build. Refresh to retry.')
          }
        }
      }
      frame.current!.contentWindow!.postMessage('connect', shell, [channel.port2])
    }
    window.addEventListener('message', ready)
    frame.current!.src = shell
    const timeout = setTimeout(() => {
      if (!port) report('Preview shell did not answer. Check the configured origin.')
    }, 10000)
    return () => {
      dead = true
      clearTimeout(timeout)
      window.removeEventListener('message', ready)
      port?.close()
    }
  }, [shell, live, id])
  return (
    <>
      {!loaded && <span className="loading">Opening preview…</span>}
      <iframe
        title="Site preview"
        ref={frame}
        sandbox="allow-scripts allow-same-origin"
        referrerPolicy="no-referrer"
      />
    </>
  )
}

const sizes = [Monitor, Tablet, Smartphone]
function Sizes({ size, resize }: { size: number; resize: (n: number) => void }) {
  return (
    <div className="switch">
      {sizes.map((G, i) => (
        <Icon
          key={i}
          label={['Fit panel', 'Tablet · 768px', 'Phone · 390px'][i]}
          aria-pressed={size === [0, 768, 390][i]}
          onClick={() => resize([0, 768, 390][i])}
        >
          <G />
        </Icon>
      ))}
    </div>
  )
}

// The size Rally looks at a page in. The panel is often too small to judge one.
const lookSize = { width: 1280, height: 720 }
type BrowserProblem = { kind: string; message: string; source?: string }
// Workspace projects show the running server through the member's private preview origin.
// The proxy adds a reporter to the app's pages, which posts browser errors here and to Rally.
function Webview({
  live,
  write,
  standalone,
  max,
  toggle,
  ask,
}: Pick<Props, 'live' | 'write' | 'standalone' | 'max' | 'toggle' | 'ask'>) {
  const { runtime: rt, peer } = useLive(live)
  const frame = useRef<HTMLIFrameElement>(null)
  const [problems, setProblems] = useState<BrowserProblem[]>([])
  const [details, show] = useState(true)
  const [address, setAddress] = useState<{ origin: string; path: string; reload: number }>()
  const [error, fail] = useState('')
  const [size, resize] = useState(0)
  const [reload, refresh] = useState(0)
  const [path, go] = useState('/')
  const [typed, type] = useState('/')
  const serving = rt.state === 'ready' && rt.running && !!rt.port
  const origin = address?.origin
  // Set while Rally waits for a picture of the page.
  const request = useRef<{ id: string; game?: boolean; done: (view?: View) => void }>(undefined)
  const viewport = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0)
  useEffect(() => {
    live.look = (game) =>
      new Promise((resolve) => {
        const box = viewport.current?.getBoundingClientRect()
        if (!box?.width || !box.height) return resolve(undefined)
        const done = (view?: View) => {
          clearTimeout(timer)
          request.current = undefined
          setScale(0)
          // The page was played, so give it back as it opens.
          if (view?.played) refresh((n) => n + 1)
          resolve(view)
        }
        const timer = setTimeout(done, 60_000)
        request.current?.done()
        request.current = { id: crypto.randomUUID(), game, done }
        setScale(Math.min(1, box.width / lookSize.width, box.height / lookSize.height))
        // A fresh page shows what a visitor gets, without state left over from hot updates.
        refresh((n) => n + 1)
      })
    return () => {
      live.look = undefined
      request.current?.done()
    }
  }, [live])
  // Asks the page again whenever it loads, because a page can reload itself while it starts.
  function loaded() {
    const { id, game } = request.current ?? {}
    if (id && origin) frame.current?.contentWindow?.postMessage({ rally: 'look', id, game }, origin)
  }
  useEffect(() => {
    if (!serving) return
    // Reconnecting can mean the backend restarted and lost its issued addresses.
    let current = true
    fail('')
    api<{ url: string }>(live.id + '/webview', {})
      .then(({ url }) => {
        if (current) setAddress({ origin: url, path, reload })
      })
      .catch((e) => {
        if (!current) return
        setAddress(undefined)
        fail((e as Error).message)
      })
    return () => {
      current = false
    }
  }, [serving, live.id, peer, path, reload])
  useEffect(() => {
    if (!origin) return
    const listen = (e: MessageEvent) => {
      if (e.origin !== origin || e.source !== frame.current?.contentWindow) return
      if (e.data?.rally === 'looked') {
        if (e.data.id === request.current?.id)
          request.current?.done(viewSchema.safeParse(e.data.view).data)
        return
      }
      const p = e.data?.rally === 'problem' ? e.data.problem : undefined
      if (!p || typeof p.message !== 'string') return
      const problem: BrowserProblem = {
        kind: String(p.kind).slice(0, 20),
        message: p.message.slice(0, 2000),
        source: typeof p.source === 'string' ? p.source.slice(0, 300) : undefined,
      }
      setProblems((old) =>
        old.some((o) => o.message === problem.message) ? old : [...old.slice(-9), problem],
      )
      show(true)
    }
    window.addEventListener('message', listen)
    return () => window.removeEventListener('message', listen)
  }, [origin])
  useEffect(() => setProblems([]), [reload, rt.port, serving])
  const status =
    rt.state === 'starting'
      ? 'Starting workspace…'
      : rt.state === 'failed'
        ? (rt.message ?? 'Workspace unavailable')
        : rt.running && rt.phase === 'install'
          ? 'Installing packages…'
          : rt.running && !rt.port
            ? 'Waiting for the app to listen on a port…'
            : 'Press Run to start the app.'
  return (
    <section className="island preview panel">
      <header className="bar">
        <strong>Webview</strong>
        <span
          className={
            'signal ' +
            (serving ? 'ready' : rt.state === 'starting' || rt.phase === 'install' ? 'building' : '')
          }
        />
        <form
          className="address"
          onSubmit={(e) => {
            e.preventDefault()
            const next = '/' + typed.replace(/^\/+/, '')
            go(next)
            type(next)
            refresh((n) => n + 1)
          }}
        >
          <input
            aria-label="Preview path"
            value={typed}
            onChange={(e) => type(e.target.value)}
            disabled={!serving}
          />
        </form>
        {serving && <small>:{rt.port}</small>}
        <div className="grow" />
        <Sizes size={size} resize={resize} />
        <Icon label="Reload" onClick={() => refresh((n) => n + 1)}>
          <RotateCw />
        </Icon>
        {!standalone && (
          <>
            {address && serving && (
              <a
                className="icon"
                aria-label="Open preview in new tab"
                href={address.origin + address.path}
                target="_blank"
                rel="noreferrer"
              >
                <ExternalLink />
              </a>
            )}
            <Icon label={max ? 'Restore panels' : 'Maximize preview'} onClick={toggle}>
              {max ? <Minimize2 /> : <Maximize2 />}
            </Icon>
          </>
        )}
      </header>
      <div className="viewport" ref={viewport}>
        {serving && address ? (
          <div
            className={'device' + (scale ? ' looking' : '')}
            style={scale ? { ...lookSize, transform: `scale(${scale})` } : { width: size || '100%' }}
          >
            <iframe
              onLoad={loaded}
              ref={frame}
              key={address.reload + ':' + rt.port}
              title="Running app"
              src={address.origin + address.path}
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
              referrerPolicy="no-referrer"
            />
          </div>
        ) : (
          <div className="empty">{serving ? error || 'Opening preview…' : status}</div>
        )}
      </div>
      {!!problems.length && serving && (
        <div className="problems">
          <div className="row">
            <button onClick={() => show(!details)}>
              <TriangleAlert />
              {problems.length} browser {problems.length === 1 ? 'error' : 'errors'} · Rally can see
              these
            </button>
            <span className="grow" />
            <Icon label="Clear browser errors" onClick={() => setProblems([])}>
              <X />
            </Icon>
          </div>
          {details &&
            problems.map((d, i) => {
              const message = (d.source ? d.source + ' · ' : '') + d.message
              return (
                <div className="row" key={i}>
                  <span className="message">{message}</span>
                  {ask && write && (
                    <Icon label="Ask Rally about this error" onClick={() => ask(message)}>
                      <Sparkles />
                    </Icon>
                  )}
                </div>
              )
            })}
        </div>
      )}
    </section>
  )
}

export function Preview({ live, shell, write, standalone, max, toggle, jump, ask }: Props) {
  const p = useLive(live).project!
  if (isWorkspaceProject(p.items)) return <Webview {...{ live, write, standalone, max, toggle, ask }} />
  return <Bundle {...{ live, shell, write, standalone, max, toggle, jump, ask }} />
}
function Bundle({ live, shell, write, standalone, max, toggle, jump, ask }: Props) {
  const p = useLive(live).project!,
    b = p.build
  const [size, resize] = useState(0),
    [reload, refresh] = useState(0),
    [runtime, set] = useState<string[]>([]),
    [details, show] = useState(true)
  useEffect(() => {
    set([])
  }, [b.id, reload])
  useEffect(() => {
    if (b.errors.length || runtime.length) show(true)
  }, [b.errors, runtime.length])
  const stopped = b.state === 'stopped'
  const problems: Diagnostic[] = [
    ...b.errors,
    ...runtime.map((message) => ({ message: 'Runtime · ' + message })),
  ]
  return (
    <section className="island preview panel">
      <header className="bar">
        <strong>Preview</strong>
        <span className={'signal ' + b.state} />
        <small>
          {b.id && b.revision !== p.revision ? 'Stale · ' : ''}
          {b.state === 'ready' ? 'Live · r' + b.revision : b.state}
        </small>
        <div className="grow" />
        <Sizes size={size} resize={resize} />
        <Icon label="Refresh this browser" onClick={() => refresh(reload + 1)}>
          <RotateCw />
        </Icon>
        {write && (
          <>
            <Icon
              label={stopped ? 'Start shared preview' : 'Stop shared preview'}
              onClick={() => live.act({ type: 'build', run: stopped })}
            >
              {stopped ? <Play /> : <Square />}
            </Icon>
            {!stopped && (
              <Icon label="Rebuild for everyone" onClick={() => live.act({ type: 'build', run: true })}>
                <RefreshCcw />
              </Icon>
            )}
          </>
        )}
        {!standalone && (
          <>
            <a
              className="icon"
              aria-label="Open preview in new tab"
              href={'/preview/' + p.id}
              target="_blank"
              rel="noreferrer"
            >
              <ExternalLink />
            </a>
            <Icon label={max ? 'Restore panels' : 'Maximize preview'} onClick={toggle}>
              {max ? <Minimize2 /> : <Maximize2 />}
            </Icon>
          </>
        )}
      </header>
      <div className="viewport">
        {!stopped && b.id ? (
          <div className="device" style={{ width: size || '100%' }}>
            <Sandbox
              key={b.id + reload}
              id={b.id}
              live={live}
              shell={shell}
              report={(s) => set((old) => [...old.slice(-9), s])}
            />
          </div>
        ) : (
          <div className="empty">
            {stopped
              ? 'Preview stopped'
              : b.state === 'failed'
                ? 'Fix the build to start preview'
                : 'Compiling the project…'}
          </div>
        )}
      </div>
      {!!problems.length && !stopped && (
        <div className="problems">
          <button onClick={() => show(!details)}>
            <TriangleAlert />
            {problems.length} {problems.length === 1 ? 'problem' : 'problems'}
          </button>
          {details &&
            problems.map((d, i) => {
              const file = p.items.find((f) => f.path === d.path)
              const message = (d.path ? d.path + ':' + d.line + ' · ' : '') + d.message
              return (
                <div className="row" key={i}>
                  <button disabled={!file || !jump} onClick={() => file && jump?.(file.id, d.line)}>
                    {message}
                  </button>
                  {ask && write && (
                    <Icon label="Include this error in AI chat" onClick={() => ask(message)}>
                      <Sparkles />
                    </Icon>
                  )}
                </div>
              )
            })}
        </div>
      )}
    </section>
  )
}
