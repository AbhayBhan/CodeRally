import { ObjectId } from 'mongodb'
import { ensure, type Listing, type Template, type User } from '@rally/shared'
import { sourceZip, sourceZipName } from '@rally/shared/archive'
import {
  accounts,
  artifacts,
  bucket,
  history,
  invites,
  posts,
  projects,
} from '../repository/collections.ts'
import { hash } from '../utils/crypto.ts'
import { projectRole } from './access.ts'
import { redeem } from './actions.ts'
import { createProject, room, type Room } from './room.ts'
import { enabled as workspaces } from '../runtime/workspace.ts'

// Projects you are a member of, and every project of your company.
export async function listProjects(user: User): Promise<Listing[]> {
  const account = await accounts.findOne({ id: user.id })
  const rows = await projects
    .find(
      account?.company
        ? { $or: [{ 'data.members.id': user.id }, { 'data.company': account.company }] }
        : { 'data.members.id': user.id },
    )
    .sort({ 'data.updated': -1 })
    .toArray()
  return rows.map(({ data: d }) => {
    const member = d.members.find((m) => m.id === user.id)
    const companyRole = account?.company && d.company === account.company && account.companyRole
    return {
      id: d.id,
      name: d.name,
      role: member?.role ?? (companyRole ? projectRole(companyRole) : 'viewer'),
      count: d.members.length,
      updated: d.updated,
    }
  })
}

// A new project belongs to the creator's company. Company viewers cannot create projects.
export async function newProject(user: User, name: string, template: Template) {
  ensure(template === 'react' || workspaces, 'Workspaces are off on this server.', 503)
  const account = await accounts.findOne({ id: user.id })
  ensure(!account?.company || account.companyRole !== 'viewer', 'Viewers cannot create projects.', 403)
  return createProject(user, name, template, account?.company)
}

// Accepts a single-use project invitation.
export async function joinProject(user: User, key: string) {
  const invite = await invites.findOne({ _id: hash(key), expires: { $gt: new Date() } })
  ensure(invite, 'Invitation expired or already used', 410)
  const r = await room(invite.project)
  return r.run(() => redeem(r, user, key))
}

export async function projectInvites(r: Room) {
  const rows = await invites.find({ project: r.id, expires: { $gt: new Date() } }).toArray()
  return rows.map((i) => i.data)
}

export async function projectArchive(r: Room, user: User) {
  const { name, files } = await r.run(async () => {
    r.check(user)
    return { name: r.data.name, files: r.sources() }
  })
  return { name: sourceZipName(name), bytes: sourceZip(files) }
}

// Earlier history entries, newest first, 30 at a time.
export async function olderHistory(r: Room, before: number) {
  const rows = await history
    .find({ project: r.id, 'data.revision': { $lt: before } })
    .sort({ 'data.revision': -1 })
    .limit(30)
    .toArray()
  return rows.map((i) => i.data)
}

// Earlier messages of a conversation, oldest first, 30 at a time. Working logs stay on the server.
export async function olderPosts(r: Room, thread: string, before: number) {
  const rows = await posts
    .find(
      { project: r.id, 'data.thread': thread, 'data.at': { $lt: before } },
      { projection: { 'data.steps': 0 } },
    )
    .sort({ 'data.at': -1 })
    .limit(30)
    .toArray()
  return rows.reverse().map((i) => r.present(i.data))
}

// The compiled bundle of the project's current build, for the instant preview.
export async function buildBundle(r: Room, build: string) {
  ensure(r.data.build.id === build && r.data.build.state !== 'stopped', 'Build superseded', 404)
  const _id = new ObjectId(build)
  ensure(await artifacts.findOne({ _id, 'metadata.project': r.id }), 'No bundle available', 404)
  return bucket.openDownloadStream(_id)
}
