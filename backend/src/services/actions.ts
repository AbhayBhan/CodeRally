import { randomUUID } from 'node:crypto'
import {
  ensure,
  inverse,
  isWorkspaceProject,
  type Change,
  type User,
  type Action,
  type Invitation,
  type Reply,
} from '@rally/shared'
import { transaction } from '../repository/database.ts'
import { history, projects, documents, posts, invites, secrets } from '../repository/collections.ts'
import { hash, token } from '../utils/crypto.ts'
import type { Room } from './room.ts'
import { schedule } from './build.ts'
import { env } from '../config.ts'
import { updateMemories } from '../agent/memory.ts'
import { applyChecked } from '../agent/apply.ts'
import { validateDraft } from '../agent/compile.ts'
import { afterApply, send } from './ai.ts'
import { destroy } from '../runtime/workspace.ts'

export async function redeem(r: Room, user: User, key: string) {
  const item = await invites.findOne({ _id: hash(key), project: r.id, expires: { $gt: new Date() } })
  ensure(item, 'Invitation expired or already used', 410)
  ensure(!r.data.members.some((m) => m.id === user.id), 'Already a member')
  const used = new Set(r.data.members.map((m) => m.color))
  let color = 0
  while (used.has(color)) color++
  await r.save(
    { members: [...r.data.members, { ...user, role: item.data.role, color }] },
    async (session) => {
      const result = await invites.deleteOne(
        { _id: item._id, expires: { $gt: new Date() } },
        { session },
      )
      ensure(result.deletedCount, 'Invitation expired', 410)
    },
  )
  return { id: r.id }
}

export async function perform(r: Room, user: User, a: Action): Promise<Reply> {
  r.check(
    user,
    ['rename', 'deleteProject', 'member', 'invite', 'revoke'].includes(a.type) ? 'owner' : 'editor',
  )
  const project = r.id
  switch (a.type) {
    case 'rename':
      await r.save({ name: a.name, updated: Date.now() })
      break
    case 'deleteProject':
      ensure(a.name === r.data.name, 'Type the project name to confirm')
      await transaction(async (session) => {
        await projects.deleteOne({ _id: project }, { session })
        for (const c of [history, posts, invites, documents, secrets])
          await c.deleteMany({ project }, { session })
      })
      r.deleted = true
      r.revoke()
      schedule(r)
      void destroy(project)
      break
    case 'member': {
      ensure(
        r.data.members.some((m) => m.id === a.id && m.role !== 'owner'),
        'Member cannot be changed',
      )
      const members = r.data.members
        .filter((m) => m.id !== a.id || a.role)
        .map((m) => (m.id === a.id ? { ...m, role: a.role! } : m))
      await r.save({ members })
      break
    }
    case 'invite': {
      const key = token()
      const data: Invitation = { id: randomUUID(), role: a.role, expires: Date.now() + 86400000 }
      await transaction((session) =>
        invites.insertOne(
          { _id: hash(key), data, project, expires: new Date(data.expires) },
          { session },
        ),
      )
      return { url: env.APP_ORIGIN + '/join/' + key }
    }
    case 'revoke':
      await transaction((session) => invites.deleteOne({ project, 'data.id': a.id }, { session }))
      break
    case 'create': {
      const id = randomUUID()
      await r.commit(
        [
          {
            before: null,
            after: { id, path: a.path, folder: a.folder, text: (a.text ?? '').replace(/\r\n?/g, '\n') },
          },
        ],
        { actor: user, label: 'Created ' + a.path },
      )
      return { id }
    }
    case 'move':
    case 'delete': {
      const files = r.sources()
      const file = files.find((f) => f.id === a.id)
      ensure(file, 'File no longer exists')
      if (a.type === 'move')
        ensure(!a.path.startsWith(file.path + '/') && file.path !== a.path, 'Choose a new path')
      const changes: Change[] = files
        .filter((f) => f.id === file.id || f.path.startsWith(file.path + '/'))
        .map((before) => ({
          before,
          after:
            a.type === 'delete'
              ? null
              : { ...before, path: a.path + before.path.slice(file.path.length) },
        }))
      await r.commit(changes, {
        actor: user,
        label: (a.type === 'move' ? 'Moved ' : 'Deleted ') + file.path,
      })
      break
    }
    case 'build':
      await r.save({ build: { ...r.data.build, state: a.run ? 'building' : 'stopped', errors: [] } })
      schedule(r)
      break
    case 'thread': {
      ensure(r.data.threads.length < 500, 'Thread limit reached')
      const id = randomUUID()
      await r.save({
        threads: [
          a.name ? { id, title: a.name } : { id, title: 'New conversation', auto: true },
          ...r.data.threads,
        ],
      })
      return { id }
    }
    case 'remember':
    case 'memory':
      await r.save({
        memories: updateMemories(r.data.memories, user, a.text, a.type === 'memory' ? a : undefined),
      })
      break
    case 'suggestion': {
      const post = (await posts.findOne({ _id: a.id, project }))?.data
      ensure(post?.suggestion && !post.suggestionStatus, 'Suggestion is no longer pending.')
      post.suggestionStatus = a.accept ? 'saved' : 'dismissed'
      if (!a.accept) await r.put(post)
      else {
        const memories = updateMemories(r.data.memories, user, post.suggestion, undefined, post.id)
        memories[0].sourcePrompt = post.prompt.slice(0, 300)
        await r.save({ memories }, async (session) =>
          posts.updateOne({ _id: post.id, project }, { $set: { data: post } }, { session }),
        )
        r.broadcast({ type: 'post', post })
      }
      break
    }
    case 'send':
      return send(r, user, a)
    case 'cancel': {
      const job = r.jobs.get(a.id)
      ensure(job?.user === user.id, 'Only the requester can stop a running task')
      job.abort.abort()
      break
    }
    case 'review': {
      const stored = (await posts.findOne({ _id: a.id, project }))?.data
      const post = stored && r.present(stored)
      ensure(post?.changes && ['review', 'conflict'].includes(post.status), 'Proposal no longer pending')
      ensure(!a.apply, 'Use checked approval.')
      await r.put({ ...post, status: 'rejected', reviewer: user })
      break
    }
    case 'undo': {
      const entry = (await history.findOne({ _id: a.id, project }))?.data
      ensure(entry, 'Change not found', 404)
      return r.apply(
        inverse(entry.changes),
        {
          actor: user,
          label: 'Undo · ' + entry.label.slice(0, 90),
          thread: entry.thread,
          undoOf: entry.id,
        },
        a.resolution,
      )
    }
  }
  return {}
}

export async function approve(
  r: Room,
  user: User,
  a: Extract<Action, { type: 'review' }>,
  authenticate: () => Promise<User>,
) {
  const reply = await applyChecked(
    r,
    async () => {
      ensure((await authenticate()).id === user.id, 'Session changed.', 403)
      r.check(user, 'editor')
      const stored = (await posts.findOne({ _id: a.id, project: r.id }))?.data
      const post = stored && r.present(stored)
      ensure(post?.changes && ['review', 'conflict'].includes(post.status), 'Proposal no longer pending')
      return post
    },
    (sources, changed) =>
      isWorkspaceProject(sources)
        ? Promise.resolve([])
        : validateDraft(env.COMPILER_URL, sources, undefined, changed),
    user,
    a.resolution,
  )
  void afterApply(r, a.id, user)
  return reply
}
