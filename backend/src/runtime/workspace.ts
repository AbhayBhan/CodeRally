import { randomBytes } from 'node:crypto'
import WebSocket from 'ws'
import { ensure, Problem, type Change, type Member, type Runtime, type User } from '@rally/shared'
import { env } from '../config.ts'
import * as docker from './docker.ts'
import { preferredPort, pushFor, textHash, workspaceChanges, type Reported } from './sync.ts'
import type { Room } from '../services/room.ts'
import { readSecrets, redact, type Secret } from '../services/secrets.ts'

export const enabled = env.RUNTIME_PROVIDER === 'docker'
const workspaces = new Map<string, Workspace>()
const system: User = { id: 'workspace', name: 'Workspace' }
const containerName = (project: string) => 'rally-ws-' + project

export const existing = (project: string) => workspaces.get(project)
export function workspaceFor(r: Room) {
  let w = workspaces.get(r.id)
  if (!w) workspaces.set(r.id, (w = new Workspace(r)))
  w.room = r
  return w
}

export type CommandResult = {
  exitCode: number | null
  timedOut: boolean
  output: string
  install?: { command: string; exitCode: number | null; output: string }
  files: { path: string; text: string }[]
  deletes: string[]
  seconds: number
}
// An error reported by the running app in a member's browser: uncaught errors, unhandled
// rejections, console.error calls, failed resources and server errors from fetch.
export type BrowserProblem = {
  kind: 'error' | 'rejection' | 'console' | 'resource' | 'network'
  message: string
  source?: string
  stack?: string
  page?: string
  at: number
  count: number
  // The project revision when it was reported, so Rally can tell errors that predate an edit.
  revision: number
  user: string
}
// What Rally sees of the running app: its status, the end of the shared console and browser errors.
export type AppLogs = {
  state: Runtime['state']
  running: boolean
  phase?: 'install' | 'run'
  command?: string
  exit?: number | null
  port?: number
  console?: string
  browserErrors: (Omit<BrowserProblem, 'at' | 'user'> & { secondsAgo: number })[]
}
type Terminal = {
  user: string
  writable: boolean
  socket: { close(code?: number, reason?: string): void }
}
type RunnerEvent =
  | {
      type: 'status'
      running: boolean
      phase?: 'install' | 'run'
      command?: string
      exit?: number | null
      ports: number[]
    }
  | (Reported & { type: 'changes'; skipped: string[]; truncated: boolean })

export class Workspace {
  state: Runtime = { state: 'off', running: false, ports: [] }
  url = ''
  token = ''
  used = Date.now()
  lastActor?: User
  terminals = new Set<Terminal>()
  browser: BrowserProblem[] = []
  // Secret values last sent to the container, to hide them in output shown to Rally.
  private hidden: Secret[] = []
  private events?: WebSocket
  private booting?: Promise<void>
  private queue: Promise<unknown> = Promise.resolve()
  // Text last exchanged with the workspace, by path, for merging concurrent edits.
  private synced = new Map<string, string>()
  constructor(public room: Room) {}

  get name() {
    return containerName(this.room.id)
  }
  get ready() {
    return this.state.state === 'ready' && this.events?.readyState === WebSocket.OPEN
  }
  private publish(patch: Partial<Runtime>) {
    const next = { ...this.state, ...patch }
    next.port = next.running ? preferredPort(this.room.sources(), next.ports) : undefined
    this.state = next
    this.room.broadcast({ type: 'runtime', runtime: next })
  }
  private headers() {
    return { authorization: 'Bearer ' + this.token }
  }
  async call<T = unknown>(path: string, body: unknown = {}, timeout = 30000): Promise<T> {
    const res = await fetch(this.url + path, {
      method: 'POST',
      headers: { ...this.headers(), 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    })
    const value = await res.json().catch(() => ({}))
    ensure(
      res.ok,
      (value as { message?: string }).message ?? 'Workspace request failed',
      res.status === 400 ? 400 : 502,
    )
    return value as T
  }
  private async request<T>(path: string, body: unknown = {}, timeout = 30000) {
    try {
      return await this.call<T>(path, body, timeout)
    } catch (e) {
      throw e instanceof Problem ? e : new Problem('Workspace did not respond. Try again.', 502)
    }
  }

  ensure() {
    ensure(
      enabled,
      'Workspaces are off. Set RUNTIME_PROVIDER=docker and build the workspace image.',
      503,
    )
    this.used = Date.now()
    if (this.ready) return Promise.resolve()
    this.booting ??= this.boot().finally(() => (this.booting = undefined))
    return this.booting
  }
  private async boot() {
    this.publish({ state: 'starting', message: undefined })
    try {
      const image = await docker.imageId(env.RUNTIME_IMAGE)
      ensure(
        image,
        'Workspace image ' + env.RUNTIME_IMAGE + ' is missing. Run npm run workspace:image.',
        503,
      )
      await docker.ensureNetwork(env.RUNTIME_NETWORK)
      let c = await docker.inspect(this.name)
      // Recreate after an image update. The volume, and everything in the home folder, stays.
      if (c && (c.Image !== image || !c.Config.Labels['rally.token'])) {
        await docker.remove(this.name)
        c = undefined
      }
      if (!c)
        await docker.create({
          name: this.name,
          image: env.RUNTIME_IMAGE,
          token: randomBytes(24).toString('hex'),
          project: this.room.id,
          network: env.RUNTIME_NETWORK,
          host: env.RUNTIME_HOST,
          memoryMb: env.RUNTIME_MEMORY_MB,
          cpus: env.RUNTIME_CPUS,
          pids: env.RUNTIME_PIDS,
        })
      if (!c?.State.Running) await docker.start(this.name)
      c = await docker.inspect(this.name)
      const binding = c?.NetworkSettings.Ports['8800/tcp']?.[0]
      ensure(c && binding, 'Workspace container has no runner port.', 502)
      this.url = 'http://' + env.RUNTIME_HOST + ':' + binding.HostPort
      this.token = c.Config.Labels['rally.token']
      await this.healthy()
      await this.connect()
      await this.sendSecrets(false).catch((e) =>
        this.publish({ message: (e as Error).message || 'Could not load secrets.' }),
      )
      await this.fullSync()
      this.publish({ state: 'ready' })
    } catch (e) {
      this.events?.close()
      const message = (e as Error).message || 'Workspace unavailable.'
      this.publish({ state: 'failed', running: false, ports: [], message })
      throw e instanceof Problem ? e : new Problem(message, 503)
    }
  }
  private async healthy() {
    for (let i = 0; i < 60; i++) {
      try {
        const res = await fetch(this.url + '/health', {
          headers: this.headers(),
          signal: AbortSignal.timeout(2000),
        })
        if (res.ok) return
      } catch {}
      await new Promise((r) => setTimeout(r, 250))
    }
    throw new Error('Workspace did not start in time.')
  }
  private connect() {
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(this.url.replace(/^http/, 'ws') + '/events', {
        headers: this.headers(),
        maxPayload: 16_000_000,
      })
      this.events = socket
      socket.once('open', () => resolve())
      socket.once('error', reject)
      socket.on('message', (raw) => {
        try {
          this.receive(JSON.parse(raw.toString()) as RunnerEvent)
        } catch {}
      })
      socket.on('close', () => {
        if (this.events !== socket) return
        this.events = undefined
        if (this.state.state === 'ready')
          this.publish({ state: 'off', running: false, ports: [], message: 'Workspace stopped.' })
      })
    })
  }
  private receive(e: RunnerEvent) {
    if (e.type === 'status') {
      this.publish({
        running: e.running,
        phase: e.phase,
        command: e.command,
        exit: e.exit,
        ports: e.ports,
      })
      return
    }
    if (e.type !== 'changes') return
    void this.room
      .run(async () => {
        const sources = this.room.sources()
        const { changes, conflicts, refresh, invalid } = workspaceChanges(sources, e, (path, hash) => {
          const text = this.synced.get(path)
          return text !== undefined && textHash(text) === hash ? text : undefined
        })
        const notes: string[] = []
        if (changes.length) {
          const names = changes.map((c) => (c.after ?? c.before)!.path)
          try {
            await this.room.commit(changes, {
              actor: this.lastActor ?? system,
              label:
                'Workspace · ' +
                names.slice(0, 4).join(', ') +
                (names.length > 4 ? ' +' + (names.length - 4) : ''),
            })
          } catch (err) {
            notes.push('Could not save workspace changes: ' + (err as Error).message)
          }
        }
        // Write the shared version back where an editor change won, and record matching text.
        const current = new Map(this.room.sources().map((s) => [s.path, s]))
        const back = [...conflicts, ...refresh]
        if (back.length)
          this.enqueue({
            files: back.flatMap((p) => {
              const s = current.get(p)
              return s && !s.folder ? [{ path: p, text: s.text }] : []
            }),
            deletes: back.filter((p) => !current.get(p) || current.get(p)!.folder),
          })
        if (conflicts.length) notes.push('Kept the editor version of ' + conflicts.join(', ') + '.')
        if (invalid.length)
          notes.push('Not synced, rename to use supported characters: ' + invalid.slice(0, 5).join(', '))
        if (e.skipped.length)
          notes.push(
            'Kept in the workspace only (binary or over 1 MB): ' + e.skipped.slice(0, 5).join(', '),
          )
        if (e.truncated) notes.push('Over 3,000 files. Add generated folders to "ignore" in rally.json.')
        if (notes.length) this.publish({ message: notes.join(' ') })
      })
      .catch(() => {})
  }
  private enqueue(batch: {
    full?: boolean
    files: { path: string; text: string }[]
    deletes: string[]
  }) {
    for (const f of batch.files) this.synced.set(f.path, f.text)
    for (const p of batch.deletes) this.synced.delete(p)
    this.queue = this.queue
      .then(() => this.call<{ errors: string[] }>('/sync', batch, 60000))
      .then((r) => {
        if (r.errors?.length) this.publish({ message: r.errors.slice(0, 3).join(' ') })
      })
      .catch(() => this.publish({ message: 'Could not update workspace files. Restart the workspace.' }))
    return this.queue
  }
  private fullSync() {
    const files = this.room
      .sources()
      .filter((s) => !s.folder)
      .map(({ path, text }) => ({ path, text }))
    this.synced = new Map()
    return this.enqueue({ full: true, files, deletes: [] })
  }
  // Called after every committed project change. Editing a running project counts as activity.
  push(changes: Change[]) {
    if (!this.ready && this.state.state !== 'starting') return
    this.used = Date.now()
    const batch = pushFor(changes)
    if (batch.files.length || batch.deletes.length) void this.enqueue(batch)
    if (changes.some((c) => (c.after ?? c.before)?.path === 'rally.json')) this.publish({})
  }

  // Runs one command for Rally in the container's private copy of its draft. Starting the
  // workspace here is an explicit request from an editor's task, and counts as activity.
  async exec(
    files: { path: string; text: string }[],
    command: string,
    timeoutSeconds: number,
    signal?: AbortSignal,
  ): Promise<CommandResult> {
    await this.ensure()
    this.used = Date.now()
    const limit = AbortSignal.timeout((timeoutSeconds + 360) * 1000)
    let res: Response
    try {
      res = await fetch(this.url + '/agent/exec', {
        method: 'POST',
        headers: { ...this.headers(), 'content-type': 'application/json' },
        body: JSON.stringify({ files, command, timeout: timeoutSeconds }),
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      })
    } catch {
      signal?.throwIfAborted()
      throw new Problem('The workspace did not finish the command. Try again.', 502)
    } finally {
      this.used = Date.now()
    }
    const value = await res.json().catch(() => ({}))
    ensure(
      res.ok,
      (value as { message?: string }).message ?? 'The workspace could not run the command.',
      502,
    )
    return value as CommandResult
  }
  async run(user: User) {
    await this.ensure()
    this.lastActor = user
    await this.queue
    this.publish({ message: undefined })
    this.browser = []
    return this.request('/run', {}, 15000)
  }
  // Sends the project's secrets to the container's memory. After an edit in the Secrets panel a
  // running app restarts to read them. A stopped workspace receives them when it next starts.
  async sendSecrets(restart: boolean) {
    if (!this.ready && !(this.state.state === 'starting' && this.events)) return
    const list = await readSecrets(this.room.id)
    await this.call(
      '/secrets',
      { env: Object.fromEntries(list.map((s) => [s.name, s.value])), restart },
      20000,
    )
    this.hidden = list
    if (restart && this.state.running && this.state.phase === 'run') this.browser = []
  }
  report(problem: Omit<BrowserProblem, 'at' | 'count' | 'revision'>) {
    const same = this.browser.find((p) => p.kind === problem.kind && p.message === problem.message)
    if (same) {
      same.count++
      same.at = Date.now()
      same.revision = this.room.data.revision
      return
    }
    this.browser.push({ ...problem, at: Date.now(), count: 1, revision: this.room.data.revision })
    if (this.browser.length > 30) this.browser.shift()
  }
  // Text from the app without the project's secrets.
  hide(value: string) {
    return redact(value, this.hidden)
  }
  // A snapshot for Rally. It never starts a stopped workspace.
  async logs(): Promise<AppLogs> {
    const { state, running, phase, command, exit, port } = this.state
    let text: string | undefined
    if (this.ready)
      text = await this.call<{ text?: string }>('/console', {}, 10000)
        .then((r) => r.text)
        .catch(() => undefined)
    const hide = (value: string) => this.hide(value)
    return {
      state,
      running,
      phase,
      command,
      exit,
      port,
      console: text === undefined ? undefined : hide(text.slice(-8000)),
      browserErrors: this.browser.slice(-15).map(({ at, user: _, ...p }) => ({
        ...p,
        message: hide(p.message),
        stack: p.stack && hide(p.stack),
        secondsAgo: Math.round((Date.now() - at) / 1000),
      })),
    }
  }
  async stop() {
    this.used = Date.now()
    if (this.ready) await this.request('/stop', {}, 15000)
  }
  detach() {
    const socket = this.events
    this.events = undefined
    socket?.close()
    for (const t of this.terminals) t.socket.close(1001, 'Workspace stopped')
    this.terminals.clear()
  }
  async shutdown(message?: string) {
    this.detach()
    await docker.stop(this.name).catch(() => {
      throw new Problem('Could not stop the workspace container.', 502)
    })
    this.publish({ state: 'off', running: false, ports: [], message })
  }
  // Role changes and removals close terminals immediately and end shells left running.
  revoke(members: Member[], deleted: boolean) {
    const ended = new Set<string>()
    for (const t of this.terminals) {
      const m = members.find((x) => x.id === t.user)
      if (deleted || !m || (t.writable && m.role === 'viewer')) {
        t.socket.close(4403, 'Access removed')
        this.terminals.delete(t)
        ended.add(t.user)
      }
    }
    if (this.ready)
      for (const user of ended) void this.call('/close', { prefix: user + ':' }).catch(() => {})
    if (deleted) void destroy(this.room.id)
  }
}

export async function destroy(project: string) {
  const w = workspaces.get(project)
  workspaces.delete(project)
  w?.detach()
  if (!enabled) return
  await docker.remove(containerName(project)).catch(() => {})
  await docker.removeVolume(containerName(project)).catch(() => {})
}

// Stop workspaces after a period without activity: terminal input, Run or Stop, project edits or
// webview requests. Open tabs alone do not keep a container running. Containers left by an earlier
// API process are stopped after the same delay.
const orphans = new Map<string, number>()
if (enabled)
  setInterval(async () => {
    const idle = env.RUNTIME_IDLE_MINUTES * 60_000
    for (const w of workspaces.values())
      if (w.ready && Date.now() - w.used > idle)
        void w
          .shutdown(
            'Stopped after ' +
              env.RUNTIME_IDLE_MINUTES +
              (env.RUNTIME_IDLE_MINUTES === 1 ? ' minute' : ' minutes') +
              ' without activity. Press Run to start again.',
          )
          .catch(() => {})
    try {
      for (const c of await docker.managed()) {
        const project = c.Labels['rally.project']
        if (!project || c.State !== 'running' || workspaces.get(project)?.ready) {
          orphans.delete(project)
          continue
        }
        const since = orphans.get(project) ?? Date.now()
        orphans.set(project, since)
        if (Date.now() - since > idle) await docker.stop(containerName(project))
      }
    } catch {}
  }, 60_000).unref()
