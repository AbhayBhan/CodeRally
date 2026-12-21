import { useEffect, useRef, useState } from 'react'
import { Terminal as XTerm, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { Play, Square, Plus, X, Power, SquareTerminal, MonitorPlay } from 'lucide-react'
import { Icon } from '../ui/Icon'
import { type Live, useLive } from '../../services/live'

const palettes: Record<string, ITheme> = {
  light: {
    background: '#ffffff',
    foreground: '#1c252d',
    cursor: '#006f58',
    selectionBackground: '#cfe9df',
  },
  dark: {
    background: '#181a1f',
    foreground: '#eceff4',
    cursor: '#8de4bd',
    selectionBackground: '#2f4b41',
  },
}
const socketUrl = (project: string, params: Record<string, string>) =>
  (location.protocol === 'https:' ? 'wss://' : 'ws://') +
  location.host +
  '/api/' +
  project +
  '/terminal?' +
  new URLSearchParams(params)

function Pane({
  live,
  session,
  readOnly,
  theme,
  visible,
}: {
  live: Live
  session: string
  readOnly: boolean
  theme: string
  visible: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const term = useRef<XTerm>(undefined)
  useEffect(() => {
    const t = new XTerm({
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 12.5,
      cursorBlink: !readOnly,
      disableStdin: readOnly,
      scrollback: 5000,
      theme: palettes[theme] ?? palettes.light,
    })
    term.current = t
    const fit = new FitAddon()
    t.loadAddon(fit)
    t.open(host.current!)
    const resize = () => {
      try {
        if (host.current?.offsetWidth) fit.fit()
      } catch {}
    }
    resize()
    let socket: WebSocket | undefined,
      dead = false,
      retry = 0,
      timer: number | undefined,
      waitingForKey = false
    const connect = () => {
      const ws = new WebSocket(
        socketUrl(live.id, { session, cols: String(t.cols), rows: String(t.rows) }),
      )
      socket = ws
      let replay = true
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data)
        if (m.t !== 'o') return
        // The first message replays the session's recent output after a reconnect.
        if (replay) t.reset()
        replay = false
        t.write(m.d)
      }
      ws.onopen = () => (retry = 0)
      ws.onclose = (e) => {
        if (dead) return
        if (e.code === 4401 || e.code === 4403)
          return t.write('\r\n\x1b[90m' + (e.reason || 'Disconnected') + '\x1b[0m\r\n')
        // Viewers wait for an editor to start the workspace. Editors restart it with a key press.
        if (e.code === 4409 || (readOnly && e.reason === 'Workspace stopped')) {
          timer = window.setTimeout(connect, 5000)
          return
        }
        if (e.reason === 'exit' || e.reason === 'Workspace stopped') {
          waitingForKey = true
          return t.write(
            '\r\n\x1b[90m' +
              (e.reason === 'exit' ? 'Shell exited' : 'Workspace stopped') +
              '. Press any key to start a new shell.\x1b[0m\r\n',
          )
        }
        timer = window.setTimeout(connect, Math.min(8000, 500 * 2 ** retry++))
      }
    }
    connect()
    const input = t.onData((d) => {
      if (readOnly) return
      if (waitingForKey) {
        waitingForKey = false
        return connect()
      }
      if (socket?.readyState === 1) socket.send(JSON.stringify({ t: 'i', d }))
    })
    const sized = t.onResize(({ cols, rows }) => {
      if (socket?.readyState === 1) socket.send(JSON.stringify({ t: 'r', c: cols, r: rows }))
    })
    const observer = new ResizeObserver(resize)
    observer.observe(host.current!)
    return () => {
      dead = true
      clearTimeout(timer)
      input.dispose()
      sized.dispose()
      observer.disconnect()
      socket?.close()
      t.dispose()
    }
  }, [live, session, readOnly])
  useEffect(() => {
    if (term.current) term.current.options.theme = palettes[theme] ?? palettes.light
  }, [theme])
  useEffect(() => {
    if (visible) term.current?.focus()
  }, [visible])
  return <div className="xterm-host" ref={host} style={{ display: visible ? undefined : 'none' }} />
}

function shells(project: string): string[] {
  try {
    const saved = JSON.parse(sessionStorage['rally-shells-' + project] ?? '[]')
    if (Array.isArray(saved) && saved.every((s) => /^[\w-]{1,40}$/.test(s))) return saved
  } catch {}
  return []
}
const newShell = () => 's' + crypto.randomUUID().slice(0, 8)

export function TerminalPanel({ live, write, theme }: { live: Live; write: boolean; theme: string }) {
  const { runtime: rt } = useLive(live)
  const [tabs, setTabs] = useState<string[]>(() => {
    const saved = shells(live.id)
    return write ? (saved.length ? saved : [newShell()]) : []
  })
  const [current, pick] = useState('run')
  useEffect(() => {
    sessionStorage['rally-shells-' + live.id] = JSON.stringify(tabs)
  }, [tabs, live.id])
  const status =
    rt.state === 'starting'
      ? 'Starting workspace…'
      : rt.state === 'failed'
        ? 'Workspace unavailable'
        : rt.state === 'off'
          ? 'Workspace off'
          : rt.running
            ? rt.phase === 'install'
              ? 'Installing · ' + rt.command
              : 'Running · ' + rt.command
            : rt.exit != null
              ? 'Exited · code ' + rt.exit
              : 'Ready'
  return (
    <section className="island panel term-panel">
      <header className="bar">
        <div className="tabs">
          <div className={'tab' + (current === 'run' ? ' current' : '')}>
            <button onClick={() => pick('run')}>
              <MonitorPlay />
              Console
            </button>
          </div>
          {tabs.map((id, i) => (
            <div key={id} className={'tab' + (current === id ? ' current' : '')}>
              <button onClick={() => pick(id)}>
                <SquareTerminal />
                Shell{tabs.length > 1 ? ' ' + (i + 1) : ''}
              </button>
              <Icon
                label="Close shell"
                onClick={() => {
                  const rest = tabs.filter((t) => t !== id)
                  setTabs(rest)
                  if (current === id) pick(rest.at(-1) ?? 'run')
                }}
              >
                <X />
              </Icon>
            </div>
          ))}
        </div>
        {write && (
          <Icon
            label="New shell"
            onClick={() => {
              const id = newShell()
              setTabs([...tabs, id])
              pick(id)
            }}
          >
            <Plus />
          </Icon>
        )}
        <span
          className={
            'signal ' +
            (rt.state === 'ready'
              ? rt.running
                ? 'ready'
                : ''
              : rt.state === 'starting'
                ? 'building'
                : rt.state === 'failed'
                  ? 'failed'
                  : '')
          }
        />
        <small className="truncate" title={status}>
          {status}
          {rt.running && rt.ports.length ? ' · port ' + rt.ports.join(', ') : ''}
        </small>
        <div className="grow" />
        {write && (
          <>
            {rt.running ? (
              <Icon label="Stop" onClick={() => live.act({ type: 'runtime', op: 'stop' })}>
                <Square />
              </Icon>
            ) : (
              <Icon label="Run" onClick={() => live.act({ type: 'runtime', op: 'run' })}>
                <Play />
              </Icon>
            )}
            {rt.state === 'ready' && (
              <Icon label="Stop workspace" onClick={() => live.act({ type: 'runtime', op: 'shutdown' })}>
                <Power />
              </Icon>
            )}
          </>
        )}
      </header>
      {rt.message && <div className="note">{rt.message}</div>}
      <div className="terminals">
        {rt.state === 'ready' ? (
          <>
            <Pane
              live={live}
              session="run"
              readOnly={!write}
              theme={theme}
              visible={current === 'run'}
            />
            {tabs.map((id) => (
              <Pane
                key={id}
                live={live}
                session={id}
                readOnly={false}
                theme={theme}
                visible={current === id}
              />
            ))}
          </>
        ) : (
          // Containers start only on request, so an open project costs nothing until someone runs it.
          <div className="empty">
            {rt.state === 'starting' ? (
              'Starting workspace…'
            ) : write ? (
              <>
                <p>The workspace is stopped. Start it to open shells, or press Run to start the app.</p>
                <button className="primary" onClick={() => live.act({ type: 'runtime', op: 'start' })}>
                  <Power />
                  Start workspace
                </button>
              </>
            ) : (
              'The workspace is stopped. An owner or editor can start it.'
            )}
          </div>
        )}
      </div>
    </section>
  )
}
