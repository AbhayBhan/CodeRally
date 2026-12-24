import { randomUUID } from 'node:crypto'
import type { ClientSession } from 'mongodb'
import type { WebSocket } from 'ws'
import {
  ensure,
  Problem,
  reconcile,
  type Presence,
  type ServerEvent,
  type History,
  type Post,
  type Project,
  type Change,
  type User,
  type Resolution,
  type Reply,
  type Build,
  type Template,
  type CompanyRole,
} from '@rally/shared'
import { transaction } from '../repository/database.ts'
import { accounts, projects, documents, history, posts } from '../repository/collections.ts'
import { authenticate } from './sessions.ts'
import { admit } from './access.ts'
import { restore, stage, source, encode, type Live } from '../utils/documents.ts'
import { schedule } from './build.ts'
import { presentPost } from '../agent/replies.ts'
import { starter } from './starter.ts'
import { materialize } from '../agent/tree.ts'
import { contextWindow, models } from '../config.ts'
import { dailyUsage } from './allowance.ts'
import { existing } from '../runtime/workspace.ts'

type Peer = { socket: WebSocket; user: User; cookie?: string; state: Presence }
const rooms = new Map<string, Promise<Room>>()
// Project members, and everyone in the project's company, may open it. A company member is added
// on the way in, with the role their company role implies.
export async function room(id: string, user?: User) {
  let role: CompanyRole | undefined
  if (user) {
    const row = await projects.findOne(
      { _id: id },
      { projection: { 'data.members': 1, 'data.company': 1 } },
    )
    const account = row?.data.company
      ? await accounts.findOne({ id: user.id }, { projection: { company: 1, companyRole: 1 } })
      : null
    if (account?.company === row?.data.company) role = account?.companyRole
    ensure(row && (role || row.data.members.some((m) => m.id === user.id)), 'Project unavailable', 403)
  }
  const r = await open(id)
  if (user && role)
    await r.run(async () => {
      const next = admit(r.data.members, user, role)
      if (next) await r.save({ members: next })
    })
  return r
}
function open(id: string) {
  if (!rooms.has(id)) {
    const loading = load(id).catch((e) => {
      rooms.delete(id)
      throw e
    })
    rooms.set(id, loading)
  }
  return rooms.get(id)!
}
async function load(id: string) {
  const row = await projects.findOne({ _id: id })
  ensure(row, 'Project not found', 404)
  const r = new Room(row.data, row.seq)
  for await (const file of documents.find({ project: id }))
    r.docs.set(file._id, restore(file.snapshot, file.patches))
  if (r.data.build.state === 'building') schedule(r)
  return r
}
export async function createProject(
  user: User,
  name: string,
  template: Template = 'react',
  company?: string,
) {
  const id = randomUUID()
  const files = starter(template)
  const data: Project = {
    id,
    name,
    ...(company ? { company } : {}),
    updated: Date.now(),
    revision: 0,
    members: [{ ...user, role: 'owner', color: 0 }],
    items: files.map(({ text, ...item }) => item),
    threads: [{ id: randomUUID(), title: 'Getting started', auto: true }],
    // Workspace templates preview the running app instead of the instant bundle.
    build: { state: template === 'react' ? 'building' : 'stopped', errors: [] },
  }
  await transaction(async (session) => {
    await projects.insertOne({ _id: id, data, seq: 0 }, { session })
    await documents.insertMany(
      files
        .filter((f) => !f.folder)
        .map((f) => ({
          _id: f.id,
          project: id,
          snapshot: stage(undefined, f.text).snapshot,
          patches: [],
        })),
      { session },
    )
  })
  await room(id)
  return { id }
}
// Working logs stay on the server: they are large and only the model reads them.
const visible = (post: Post): Post => (post.steps ? { ...post, steps: undefined } : post)
export function emit(socket: WebSocket, event: ServerEvent) {
  if (socket.readyState !== 1) return
  if (event.type === 'post') event = { ...event, post: visible(event.post) }
  else if (event.type === 'init') event = { ...event, posts: event.posts.map(visible) }
  if (socket.bufferedAmount > 16_000_000) return socket.close(1013)
  socket.send(JSON.stringify(event))
}
type Extra = (session: ClientSession) => Promise<unknown>
export class Room {
  docs = new Map<string, Live>()
  peers = new Map<string, Peer>()
  // Running tasks by post. looking marks one whose changes are applied, while Rally checks the app. It
  // gives way to the person's next message.
  jobs = new Map<string, { user: string; abort: AbortController; post: Post; looking?: boolean }>()
  tail: Promise<unknown> = Promise.resolve()
  deleted = false
  touched = Date.now()
  busy = 0
  constructor(
    public data: Project,
    private seq: number,
  ) {}
  get id() {
    return this.data.id
  }
  run<T>(fn: () => Promise<T>): Promise<T> {
    this.busy++
    const result = this.tail.then(() => {
      ensure(!this.deleted, 'Project closed', 410)
      return fn()
    })
    this.tail = result
      .catch(() => {})
      .finally(() => {
        this.busy--
        this.touched = Date.now()
      })
    return result
  }
  check(user: User, level: 'viewer' | 'editor' | 'owner' = 'viewer') {
    const member = this.data.members.find((m) => m.id === user.id)
    ensure(
      member && (level === 'viewer' || member.role === 'owner' || member.role === level),
      'Insufficient project access',
      403,
    )
    return member
  }
  sources() {
    return this.data.items.map((i) => source(i, this.docs.get(i.id)))
  }
  // Keeps the working log: server code saves what it presents. emit strips it for browsers.
  present(post: Post) {
    return presentPost(post, this.data.revision, () => this.sources())
  }
  broadcast(event: ServerEvent) {
    for (const p of this.peers.values()) emit(p.socket, event)
  }
  presence() {
    this.broadcast({ type: 'presence', people: [...this.peers.values()].map((p) => p.state) })
  }
  // Tell everyone here where their daily limits stand, after a model call.
  async showUsage() {
    const users = new Map([...this.peers.values()].map((p) => [p.user.id, p.user]))
    for (const user of users.values()) {
      const usage = await dailyUsage(user)
      for (const p of this.peers.values())
        if (p.user.id === user.id) emit(p.socket, { type: 'usage', usage })
    }
  }
  async join(socket: WebSocket, user: User, cookie?: string) {
    this.check(user)
    const peer = randomUUID()
    const query = { project: this.id }
    const recent = await posts
      .find(query, { projection: { 'data.steps': 0 } })
      .sort({ 'data.at': -1 })
      .limit(30)
      .toArray()
    const running = await posts.find({ ...query, 'data.status': 'running' }).toArray()
    for (const job of running) if (!recent.some((row) => row._id === job._id)) recent.push(job)
    const log = await history.find(query).sort({ 'data.revision': -1 }).limit(30).toArray()
    const usage = await dailyUsage(user)
    const p: Peer = { socket, user, cookie, state: { user: user.id, peer, editing: false } }
    if (socket.readyState !== 1) return
    this.peers.set(peer, p)
    socket.on('close', () => {
      this.peers.delete(peer)
      this.presence()
    })
    emit(socket, {
      type: 'init',
      models,
      windows: Object.fromEntries(models.map((m) => [m, contextWindow(m)])),
      usage,
      peer,
      project: this.data,
      docs: Object.fromEntries([...this.docs].map(([id, v]) => [id, encode(v.doc)])),
      posts: recent.reverse().map((r) => this.jobs.get(r._id)?.post ?? this.present(r.data)),
      history: log.map((r) => r.data),
      runtime: existing(this.id)?.state,
    })
    this.presence()
    return p
  }
  revoke() {
    for (const [id, p] of this.peers) {
      if (this.deleted || !this.data.members.some((m) => m.id === p.user.id)) {
        this.peers.delete(id)
        p.socket.close(4403, 'Access removed')
      }
    }
    for (const job of this.jobs.values())
      if (this.deleted || !this.data.members.some((m) => m.id === job.user && m.role !== 'viewer'))
        job.abort.abort()
    existing(this.id)?.revoke(this.data.members, this.deleted)
    this.presence()
    if (this.deleted) rooms.delete(this.id)
  }
  async save(patch: Partial<Project>, extra?: Extra, updates?: Record<string, string>, entry?: History) {
    const data = { ...this.data, ...patch }
    await transaction(async (session) => {
      const result = await projects.updateOne(
        { _id: this.id, seq: this.seq },
        { $set: { data }, $inc: { seq: 1 } },
        { session },
      )
      ensure(result.matchedCount, 'Project changed. Reconnect.', 409)
      if (extra) await extra(session)
    })
    this.seq++
    this.data = data
    if (patch.members) this.revoke()
    this.broadcast({ type: 'project', project: data, updates, history: entry })
  }
  async put(post: Post) {
    await transaction(async (session) => {
      await posts.replaceOne(
        { _id: post.id, project: this.id },
        { project: this.id, data: post },
        { session, upsert: true },
      )
    })
    this.broadcast({ type: 'post', post })
  }
  async edit(user: User, file: string, update: string) {
    this.check(user, 'editor')
    const before = this.sources().find((i) => i.id === file && !i.folder)
    ensure(before, 'This file was removed. Recover your copy.')
    const staged = stage(this.docs.get(file), before.text, update)
    const after = source(before, staged)
    if (staged.snapshot === encode(this.docs.get(file)!.doc)) return
    await this.commit(
      [{ before, after }],
      { actor: user, label: 'Edited ' + before.path },
      undefined,
      staged,
    )
  }
  async apply(
    changes: Change[],
    info: Pick<History, 'actor' | 'label' | 'reviewer' | 'thread' | 'undoOf'>,
    resolution?: Resolution,
    post?: Post,
  ): Promise<Reply> {
    if (resolution)
      ensure(
        resolution.revision === this.data.revision,
        'Files changed again. Review the latest versions.',
        409,
      )
    const { ready, conflicts } = reconcile(this.sources(), changes, resolution)
    if (conflicts.length) {
      if (post) await this.put({ ...post, status: 'conflict', reviewer: undefined })
      return { conflicts, revision: this.data.revision }
    }
    if (!ready.length) {
      if (post) await this.put(post)
      else throw new Problem('No changes to apply')
    } else await this.commit(ready, info, post)
    return {}
  }
  async commit(
    changes: Change[],
    info: Pick<History, 'actor' | 'label' | 'reviewer' | 'thread' | 'undoOf'>,
    post?: Post,
    manual?: ReturnType<typeof stage>,
  ) {
    const files = materialize(this.sources(), changes)
    const next = new Map(this.docs)
    const updates: Record<string, string> = {}
    const pending = new Map<string, ReturnType<typeof stage>>()
    for (const { before, after } of changes) {
      if (!after) {
        next.delete(before!.id)
        continue
      }
      if (after.folder || (!manual && before?.text === after.text)) continue
      const staged = manual ?? stage(next.get(after.id), after.text)
      updates[after.id] = staged.delta
      pending.set(after.id, staged)
      next.set(after.id, { doc: staged.doc, count: staged.count })
    }
    const revision = this.data.revision + 1
    const entry: History = { ...info, changes, id: randomUUID(), at: Date.now(), revision }
    const build: Build =
      this.data.build.state === 'stopped' ? this.data.build : { ...this.data.build, state: 'building' }
    await this.save(
      { items: [...files.values()].map(({ text, ...i }) => i), revision, updated: entry.at, build },
      async (session) => {
        for (const [id, staged] of pending) {
          const filter = { _id: id, project: this.id }
          if (staged.count) {
            const saved = await documents.updateOne(
              filter,
              { $push: { patches: staged.delta } },
              { session },
            )
            ensure(saved.matchedCount, 'Document changed. Reconnect.', 409)
          } else
            await documents.replaceOne(
              filter,
              { ...filter, snapshot: staged.snapshot, patches: [] },
              { session, upsert: true },
            )
        }
        for (const id of this.docs.keys())
          if (!next.has(id)) await documents.deleteOne({ _id: id, project: this.id }, { session })
        await history.insertOne({ _id: entry.id, project: this.id, data: entry }, { session })
        if (post)
          await posts.updateOne(
            { _id: post.id, project: this.id },
            { $set: { data: post } },
            { session },
          )
      },
      updates,
      entry,
    )
    this.docs = next
    existing(this.id)?.push(changes)
    if (post) this.broadcast({ type: 'post', post })
    if (build.state === 'building') schedule(this)
  }
}
setInterval(() => {
  for (const [id, promise] of rooms)
    void promise
      .then((r) => {
        for (const p of r.peers.values()) {
          void authenticate(p.cookie).catch(() => p.socket.close(4401))
          p.socket.ping()
        }
        if (
          !r.busy &&
          !r.peers.size &&
          !r.jobs.size &&
          r.data.build.state !== 'building' &&
          Date.now() - r.touched > 300000
        )
          rooms.delete(id)
      })
      .catch(() => {})
}, 15000).unref()
