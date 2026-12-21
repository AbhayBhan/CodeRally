import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import * as pty from 'node-pty'
import type { WebSocket } from 'ws'
import { root, stateDir, hash, readText, valid } from './files.ts'
import { plain } from './text.ts'

export type Config = {
  run?: string
  install: string
  port?: number
  env: Record<string, string>
  ignore: string[]
}
export type Status = {
  running: boolean
  phase?: 'install' | 'run'
  command?: string
  exit?: number | null
}
type Session = {
  term?: pty.IPty
  buffer: string
  sockets: Set<WebSocket>
  idle?: NodeJS.Timeout
}
const MAX_BUFFER = 200_000
const IDLE_SHELL_MS = 20 * 60_000
const sessions = new Map<string, Session>()
let status: Status = { running: false }
let runGeneration = 0
let listener: (s: Status) => void = () => {}
// Values from the project's Secrets panel, held in memory only. The run command, its install and
// new shells receive them as environment variables. Rally's private commands never do.
let secrets: Record<string, string> = {}
export function setSecrets(next: Record<string, string>) {
  secrets = next
}
const withSecrets = (env: Record<string, string>) => ({ ...env, ...secrets })

export function onStatus(fn: (s: Status) => void) {
  listener = fn
}
export const currentStatus = () => status
function setStatus(next: Status) {
  status = next
  listener(next)
}

// rally.json configures the workspace. Without it, use the package.json dev or start script.
export async function config(base?: string): Promise<Config> {
  let raw: Record<string, unknown> = {}
  try {
    raw = JSON.parse((await readText('rally.json', base)) ?? '{}')
  } catch {}
  const text = (v: unknown, max = 2000) =>
    typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined
  let run = text(raw.run)
  if (!run) {
    try {
      const scripts = JSON.parse((await readText('package.json', base)) ?? '{}').scripts ?? {}
      run = scripts.dev ? 'npm run dev' : scripts.start ? 'npm start' : undefined
    } catch {}
  }
  const env: Record<string, string> = {}
  if (raw.env && typeof raw.env === 'object')
    for (const [k, v] of Object.entries(raw.env).slice(0, 100))
      if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) && typeof v === 'string' && v.length <= 4000)
        env[k] = v
  const port = Number(raw.port)
  return {
    run,
    install: typeof raw.install === 'string' ? raw.install.trim() : 'npm install',
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined,
    env,
    ignore: Array.isArray(raw.ignore)
      ? raw.ignore
          .filter((p): p is string => typeof p === 'string' && valid(p.replace(/\/$/, '')))
          .slice(0, 50)
      : [],
  }
}

export function environment(extra: Record<string, string>) {
  const base: Record<string, string> = {
    HOME: process.env.HOME ?? '/home/node',
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    NPM_CONFIG_PREFIX: process.env.NPM_CONFIG_PREFIX ?? '',
    USER: 'node',
    SHELL: '/bin/bash',
    LANG: 'C.UTF-8',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    FORCE_COLOR: '1',
    RALLY: '1',
  }
  return { ...base, ...extra }
}

function emit(s: Session, data: string) {
  s.buffer = (s.buffer + data).slice(-MAX_BUFFER)
  const message = JSON.stringify({ t: 'o', d: data })
  for (const socket of s.sockets) if (socket.readyState === 1) socket.send(message)
}
function spawn(s: Session, command: string[], env: Record<string, string>, size: [number, number]) {
  const term = pty.spawn(command[0], command.slice(1), {
    name: 'xterm-256color',
    cols: size[0],
    rows: size[1],
    cwd: root,
    env: environment(env),
  })
  s.term = term
  term.onData((d) => emit(s, d))
  return term
}
// node-pty starts each child as a session leader, so the negative pid reaches every process it started.
function signal(term: pty.IPty, sig: NodeJS.Signals) {
  try {
    process.kill(-term.pid, sig)
  } catch {
    try {
      term.kill(sig)
    } catch {}
  }
}
function session(id: string) {
  let s = sessions.get(id)
  if (!s) {
    s = { buffer: '', sockets: new Set() }
    sessions.set(id, s)
  }
  return s
}
const clamp = (n: unknown, min: number, max: number, fallback: number) =>
  Number.isInteger(n) ? Math.min(max, Math.max(min, n as number)) : fallback

// The "run" session is shared by everyone in the project. Other sessions are personal shells.
export async function attach(
  socket: WebSocket,
  id: string,
  cols: number,
  rows: number,
  readOnly: boolean,
) {
  const s = session(id)
  clearTimeout(s.idle)
  if (id !== 'run' && !s.term) {
    const { env } = await config()
    const term = spawn(s, ['/bin/bash', '-l'], withSecrets(env), [
      clamp(cols, 2, 500, 100),
      clamp(rows, 1, 200, 30),
    ])
    term.onExit(({ exitCode }) => {
      emit(s, '\r\n\x1b[90m[shell exited ' + exitCode + ']\x1b[0m\r\n')
      for (const socket of s.sockets) socket.close(1000, 'exit')
      sessions.delete(id)
    })
  }
  if (id === 'run' && !s.buffer) s.buffer = '\x1b[90mPress Run to start the project.\x1b[0m\r\n'
  socket.send(JSON.stringify({ t: 'o', d: s.buffer }))
  s.sockets.add(socket)
  socket.on('message', (raw) => {
    let m: { t?: string; d?: unknown; c?: unknown; r?: unknown }
    try {
      m = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (readOnly) return
    if (m.t === 'i' && typeof m.d === 'string') s.term?.write(m.d)
    else if (m.t === 'r') s.term?.resize(clamp(m.c, 2, 500, 100), clamp(m.r, 1, 200, 30))
  })
  socket.on('close', () => {
    s.sockets.delete(socket)
    if (id !== 'run' && !s.sockets.size)
      s.idle = setTimeout(() => {
        if (s.term) signal(s.term, 'SIGKILL')
        sessions.delete(id)
      }, IDLE_SHELL_MS)
  })
}
export function close(prefix: string) {
  for (const [id, s] of sessions)
    if (id !== 'run' && id.startsWith(prefix)) {
      for (const socket of s.sockets) socket.close(4403, 'Access removed')
      if (s.term) signal(s.term, 'SIGKILL')
      sessions.delete(id)
    }
}

const installFile = join(stateDir, 'install.json')
// Changes to dependency fields or the lockfile need an install. Scripts and other fields do not.
export async function dependencyHash(base?: string) {
  const manifest = await readText('package.json', base)
  if (manifest === undefined) return undefined
  let fields: unknown = manifest
  try {
    const pkg = JSON.parse(manifest)
    fields = [
      pkg.dependencies,
      pkg.devDependencies,
      pkg.optionalDependencies,
      pkg.overrides,
      pkg.workspaces,
    ]
  } catch {}
  return hash(JSON.stringify(fields) + '\0' + ((await readText('package-lock.json', base)) ?? ''))
}
export async function needsInstall(cfg: Config) {
  const current = await dependencyHash()
  if (!cfg.install || current === undefined) return undefined
  let installed: string | undefined
  try {
    installed = JSON.parse(await fs.readFile(installFile, 'utf8')).hash
  } catch {}
  const modules = await fs.stat(join(root, 'node_modules')).then(
    () => true,
    () => false,
  )
  return installed === current && modules ? undefined : current
}

function step(s: Session, command: string, env: Record<string, string>) {
  emit(s, '\r\n\x1b[1;90m$ ' + command + '\x1b[0m\r\n')
  const term = spawn(s, ['/bin/bash', '-lc', command], env, [s.term?.cols ?? 120, s.term?.rows ?? 30])
  return new Promise<number>((resolve) =>
    term.onExit(({ exitCode }) => {
      if (s.term === term) s.term = undefined
      resolve(exitCode)
    }),
  )
}
// Returns once the install and run sequence has started. Progress arrives as status events.
export async function run(): Promise<Status> {
  const cfg = await config()
  if (!cfg.run)
    throw Error('Add a "run" command to rally.json or a dev or start script to package.json.')
  await stop()
  const generation = ++runGeneration
  const s = session('run')
  s.buffer = ''
  emit(s, '\x1bc')
  const install = await needsInstall(cfg)
  setStatus({
    running: true,
    phase: install ? 'install' : 'run',
    command: install ? cfg.install : cfg.run,
  })
  void sequence(s, { ...cfg, run: cfg.run }, install, generation).catch((e) => {
    emit(s, '\r\n\x1b[31m' + (e as Error).message + '\x1b[0m\r\n')
    setStatus({ running: false, exit: null })
  })
  return status
}
async function sequence(
  s: Session,
  cfg: Config & { run: string },
  install: string | undefined,
  generation: number,
) {
  if (install) {
    setStatus({ running: true, phase: 'install', command: cfg.install })
    const code = await step(s, cfg.install, withSecrets(cfg.env))
    if (generation !== runGeneration) return
    if (code !== 0) {
      emit(s, '\r\n\x1b[31mInstall failed with exit code ' + code + '.\x1b[0m\r\n')
      setStatus({ running: false, phase: 'install', command: cfg.install, exit: code })
      return
    }
    await fs.mkdir(stateDir, { recursive: true })
    await fs.writeFile(installFile, JSON.stringify({ hash: (await dependencyHash()) ?? install }))
    if (generation !== runGeneration) return
  }
  setStatus({ running: true, phase: 'run', command: cfg.run })
  void step(s, cfg.run, withSecrets(cfg.env)).then((code) => {
    if (generation !== runGeneration) return
    emit(s, '\r\n\x1b[90m[exited with code ' + code + ']\x1b[0m\r\n')
    setStatus({ running: false, phase: 'run', command: cfg.run, exit: code })
  })
}
export async function stop() {
  runGeneration++
  const s = sessions.get('run')
  const term = s?.term
  if (s && term) {
    const exited = new Promise<void>((resolve) => term.onExit(() => resolve()))
    signal(term, 'SIGTERM')
    const timer = setTimeout(() => signal(term, 'SIGKILL'), 3000)
    await exited
    clearTimeout(timer)
    emit(s, '\r\n\x1b[90m[stopped]\x1b[0m\r\n')
  }
  if (status.running) setStatus({ ...status, running: false, exit: null })
}

// After the shared project changes its dependencies, a running app reinstalls and restarts once
// edits settle, so a package added in the editor or by Rally works without pressing Run again.
let restartTimer: NodeJS.Timeout | undefined
export function dependenciesChanged() {
  clearTimeout(restartTimer)
  restartTimer = setTimeout(async () => {
    if (!status.running || status.phase !== 'run') return
    const cfg = await config()
    if (!(await needsInstall(cfg))) return
    emit(session('run'), '\r\n\x1b[90mDependencies changed. Reinstalling and restarting…\x1b[0m\r\n')
    await run().catch(() => {})
  }, 3000)
}

// The end of the shared run console, as everyone in the project sees it.
export function consoleText(max = 16_000) {
  const buffer = sessions.get('run')?.buffer ?? ''
  return plain(buffer)
    .replace(/\n{3,}/g, '\n\n')
    .slice(-max)
}
