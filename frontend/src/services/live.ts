import { useSyncExternalStore } from 'react'
import { get, set, del } from 'idb-keyval'
import * as Y from 'yjs'
import {
  from64,
  to64,
  type Action,
  type ClientEvent,
  type History,
  type Post,
  type Presence,
  type Project,
  type Reply,
  type Runtime,
  type DailyUsage,
  type ServerEvent,
  type User,
  type View,
} from '@rally/shared'
import { api, fetchSourceArchive } from './api'

type Pending = { file: string; path: string; nonce: string; update: string; text: string }
type State = {
  models: string[]
  windows: Record<string, number>
  usage?: DailyUsage
  project?: Project
  peer?: string
  people: Presence[]
  posts: Post[]
  history: History[]
  status: 'Connecting' | 'Reconnecting' | 'Saved' | 'Saving' | 'Access removed' | 'Session expired'
  recoveries: Pending[]
  error: string
  runtime: Runtime
}
const initial: State = {
  models: [],
  windows: {},
  people: [],
  posts: [],
  history: [],
  recoveries: [],
  status: 'Connecting',
  error: '',
  runtime: { state: 'off', running: false, ports: [] },
}
const remote = Symbol('remote')
export class Live {
  state = initial
  docs = new Map<string, Y.Doc>()
  // Set by an open Webview: takes a picture of the running app.
  look?: (game?: boolean) => Promise<View | undefined>
  private queue: Pending[] = []
  private listeners = new Set<() => void>()
  private socket?: WebSocket
  private retry = 0
  private stopped = false
  private sent?: string
  private connected = false
  // The picture Rally is waiting for.
  private wanted?: string
  private timer?: number
  private saveTimer?: number
  private cache = Promise.resolve()
  private key: string
  constructor(
    public id: string,
    public user: User,
  ) {
    const tab = (sessionStorage.rallyTab ??= crypto.randomUUID())
    this.key = ['rally', user.id, id, tab].join('/')
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  current = () => this.state
  patch(p: Partial<State>) {
    this.state = { ...this.state, ...p }
    this.listeners.forEach((fn) => fn())
  }
  fail = (e: unknown) => this.patch({ error: e instanceof Error ? e.message : 'Connection failed' })
  // start may follow stop when React re-runs the effect, as hot reload does: connect again
  // instead of staying silently offline.
  async start() {
    this.stopped = false
    try {
      const saved = await get<{ queue: Pending[]; recoveries: Pending[] }>(this.key)
      if (saved) {
        this.queue = saved.queue
        this.patch({ recoveries: saved.recoveries })
      }
    } catch {
      this.fail(Error('Local recovery storage unavailable'))
    }
    if (!this.stopped && (!this.socket || this.socket.readyState > 1)) this.connect()
  }
  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    clearTimeout(this.saveTimer)
    this.socket?.close()
  }
  get hasPending() {
    return this.queue.length > 0
  }
  private persist() {
    const data = { queue: this.queue.map((q) => ({ ...q })), recoveries: this.state.recoveries }
    this.cache = this.cache
      .then(() => (data.queue.length || data.recoveries.length ? set(this.key, data) : del(this.key)))
      .catch(() => this.fail(Error('Unable to save local recovery copy')))
  }
  discard(nonce: string) {
    this.patch({ recoveries: this.state.recoveries.filter((f) => f.nonce !== nonce) })
    this.persist()
  }
  private recover(file: string) {
    const item = this.queue.filter((q) => q.file === file).at(-1)
    if (!item) return
    this.queue = this.queue.filter((q) => q.file !== file)
    this.patch({ recoveries: [...this.state.recoveries, item] })
    this.persist()
  }
  private connect() {
    if (this.stopped) return
    const ws = new WebSocket(
      (location.protocol === 'https:' ? 'wss://' : 'ws://') +
        location.host +
        '/api/' +
        this.id +
        '/live',
    )
    this.socket = ws
    ws.onmessage = (e) => {
      if (this.socket !== ws) return
      try {
        this.receive(JSON.parse(e.data))
      } catch {
        ws.close()
        this.fail(Error('Unable to reconcile files. Reconnecting…'))
      }
    }
    ws.onclose = (e) => {
      // A replaced socket closing late must not tear down or reconnect the current one.
      if (this.socket !== ws) return
      this.connected = false
      this.sent = undefined
      if (this.stopped) return
      if ([4401, 4403].includes(e.code)) {
        for (const { file } of this.queue) this.recover(file)
        this.docs.clear()
        this.patch({
          ...initial,
          project: undefined,
          peer: undefined,
          recoveries: this.state.recoveries,
          status: e.code === 4401 ? 'Session expired' : 'Access removed',
        })
        return
      }
      this.patch({ status: 'Reconnecting', people: [] })
      this.timer = window.setTimeout(
        () => this.connect(),
        Math.min(12000, 500 * 2 ** this.retry++) + Math.random() * 500,
      )
    }
  }
  send(event: ClientEvent) {
    if (this.connected && this.socket?.readyState === 1) this.socket.send(JSON.stringify(event))
  }
  // A page in a hidden tab does not draw, so the picture waits until the member comes back.
  private async show(id?: string, game?: boolean) {
    this.wanted = id
    if (!id) return
    if (this.look)
      while (document.hidden)
        await new Promise((done) => document.addEventListener('visibilitychange', done, { once: true }))
    if (this.wanted !== id) return
    const view = await this.look?.(game).catch(() => undefined)
    this.send({ type: 'looked', id, view })
  }
  private flush() {
    if (!this.connected || this.sent) return
    const first = this.queue[0]
    if (!first) {
      this.patch({ status: 'Saved' })
      return
    }
    if (first.update.length > 2_000_000) {
      this.recover(first.file)
      this.fail(Error('Change too large to sync. Save the recovery copy.'))
      this.socket?.close()
      return
    }
    this.sent = first.nonce
    this.send({ type: 'edit', nonce: first.nonce, file: first.file, update: first.update })
  }
  private makeDoc(file: string, snapshot: string): void {
    const doc = new Y.Doc()
    doc.getText('source')
    Y.applyUpdate(doc, from64(snapshot), remote)
    for (const item of this.queue.filter((q) => q.file === file))
      Y.applyUpdate(doc, from64(item.update), remote)
    if (doc.store.pendingDs || doc.store.pendingStructs) {
      if (!this.queue.some((q) => q.file === file)) throw Error('Incomplete source snapshot')
      this.recover(file)
      return this.makeDoc(file, snapshot)
    }
    doc.on('update', (delta: Uint8Array, origin: unknown) => {
      if (origin === remote) return
      const path = this.state.project!.items.find((f) => f.id === file)!.path
      const text = doc.getText('source').toString()
      const last = this.queue.at(-1)
      if (last && last.file === file && last.nonce !== this.sent) {
        last.update = to64(Y.mergeUpdates([from64(last.update), delta]))
        last.text = text
      } else this.queue.push({ file, path, text, nonce: crypto.randomUUID(), update: to64(delta) })
      this.persist()
      this.patch({ status: this.connected ? 'Saving' : 'Reconnecting' })
      clearTimeout(this.saveTimer)
      this.saveTimer = window.setTimeout(() => this.flush(), 350)
    })
    this.docs.set(file, doc)
  }
  private receive(e: ServerEvent) {
    switch (e.type) {
      case 'init': {
        this.connected = true
        this.retry = 0
        this.docs.clear()
        const writable = e.project.members.some((m) => m.id === this.user.id && m.role !== 'viewer')
        for (const q of this.queue) if (!writable || !e.docs[q.file]) this.recover(q.file)
        for (const [id, snapshot] of Object.entries(e.docs)) this.makeDoc(id, snapshot)
        this.patch({
          models: e.models ?? [],
          windows: e.windows ?? {},
          usage: e.usage,
          project: e.project,
          peer: e.peer,
          posts: e.posts,
          history: e.history,
          runtime: e.runtime ?? initial.runtime,
          status: this.queue.length ? 'Saving' : 'Saved',
        })
        this.flush()
        break
      }
      case 'project': {
        for (const [id, delta] of Object.entries(e.updates ?? {})) {
          const doc = this.docs.get(id)
          if (doc) Y.applyUpdate(doc, from64(delta), remote)
          else this.makeDoc(id, delta)
        }
        for (const id of this.docs.keys())
          if (!e.project.items.some((f) => f.id === id)) {
            this.recover(id)
            this.docs.delete(id)
          }
        this.patch({
          project: e.project,
          history: e.history ? [e.history, ...this.state.history] : this.state.history,
        })
        break
      }
      case 'usage':
        this.patch({ usage: e.usage })
        break
      case 'runtime':
        this.patch({ runtime: e.runtime })
        break
      case 'look':
        void this.show(e.id, e.game)
        break
      case 'ack':
        this.queue = this.queue.filter((q) => q.nonce !== e.nonce)
        this.sent = undefined
        this.persist()
        this.flush()
        break
      case 'presence':
        this.patch({ people: e.people })
        break
      case 'post':
        this.patch({
          posts: [...this.state.posts.filter((p) => p.id !== e.post.id), e.post].sort(
            (a, b) => a.at - b.at,
          ),
        })
        break
      case 'delta':
        this.patch({
          posts: this.state.posts.map((p) => (p.id === e.id ? { ...p, reply: p.reply + e.delta } : p)),
        })
        break
      case 'progress':
        this.patch({
          posts: this.state.posts.map((p) => (p.id === e.id ? { ...p, progress: e.progress } : p)),
        })
        break
      case 'error': {
        const pending = this.queue.find((q) => q.nonce === e.nonce)
        if (pending) this.recover(pending.file)
        if (e.nonce && e.nonce === this.sent) this.socket?.close()
        this.patch({ error: e.message })
        break
      }
    }
  }
  text = (id: string) => this.docs.get(id)?.getText('source').toString() ?? ''
  private async waitForPendingEdits() {
    if (!this.queue.length) return
    this.flush()
    for (let i = 0; i < 100 && this.queue.length && this.connected; i++)
      await new Promise((r) => setTimeout(r, 50))
    if (!this.connected || this.queue.length) throw Error('Wait for pending edits to save')
  }
  async sourceArchive() {
    await this.waitForPendingEdits()
    return fetchSourceArchive(this.id)
  }
  async act(a: Action) {
    try {
      if (!this.connected) throw Error('Reconnect before submitting changes')
      if (this.queue.length && !['cancel', 'invite', 'revoke', 'member', 'thread'].includes(a.type))
        await this.waitForPendingEdits()
      return await api<Reply>(this.id + '/action', a)
    } catch (e) {
      this.fail(e)
    }
  }
  async threadPosts(thread: string, before = Number.MAX_SAFE_INTEGER) {
    try {
      const posts = await api<Post[]>(
        this.id + '/older?kind=posts&thread=' + thread + '&before=' + before,
      )
      const all = new Map([...posts, ...this.state.posts].map((p) => [p.id, p]))
      if (this.state.project) this.patch({ posts: [...all.values()].sort((a, b) => a.at - b.at) })
      return posts.length
    } catch (e) {
      this.fail(e)
    }
  }
  async older() {
    try {
      const url = this.id + '/older?kind=history&before=' + this.state.history.at(-1)?.revision
      const rows = await api<History[]>(url)
      this.patch({ history: [...this.state.history, ...rows] })
      return rows.length
    } catch (e) {
      this.fail(e)
    }
  }
}
export function useLive(live: Live) {
  return useSyncExternalStore(live.subscribe, live.current)
}
