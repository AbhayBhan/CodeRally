import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { action, ensure, id, name, templates } from '@rally/shared'
import { approve, perform } from '../services/actions.ts'
import {
  buildBundle,
  joinProject,
  listProjects,
  newProject,
  olderHistory,
  olderPosts,
  projectArchive,
  projectInvites,
} from '../services/projects.ts'
import { room } from '../services/room.ts'
import { authenticate } from '../services/sessions.ts'
import { workspaceFor } from '../runtime/workspace.ts'
import { linkKey } from '../utils/validation.ts'

export type ProjectRoute = { Params: { project: string } }

export async function projectRoutes(app: FastifyInstance) {
  app.get('/api/projects', async (req) => listProjects(await authenticate(req.cookies.session)))

  app.post('/api/projects', async (req) => {
    const user = await authenticate(req.cookies.session)
    const input = z.object({ name, template: z.enum(templates).default('react') }).parse(req.body)
    return newProject(user, input.name, input.template)
  })

  app.post('/api/join', async (req) => {
    const user = await authenticate(req.cookies.session)
    return joinProject(user, z.object({ key: linkKey }).parse(req.body).key)
  })

  app.get<ProjectRoute>('/api/:project/source.zip', async (req, res) => {
    const user = await authenticate(req.cookies.session)
    const r = await room(id.parse(req.params.project), user)
    const { name, bytes } = await projectArchive(r, user)
    const filename = encodeURIComponent(name).replace(
      /['()*]/g,
      (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase(),
    )
    return res
      .type('application/zip')
      .header('Content-Disposition', `attachment; filename="project.zip"; filename*=UTF-8''${filename}`)
      .send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  })

  // Every change to a project arrives here as one validated action.
  app.post<ProjectRoute>('/api/:project/action', async (req) => {
    const user = await authenticate(req.cookies.session)
    const r = await room(id.parse(req.params.project), user)
    const a = action.parse(req.body)
    if (a.type === 'review' && a.apply)
      return approve(r, user, a, () => authenticate(req.cookies.session))
    // Starting a container can take seconds, so workspace actions run outside the edit queue.
    if (a.type === 'runtime') {
      r.check(user, 'editor')
      const w = workspaceFor(r)
      if (a.op === 'start') await w.ensure()
      else if (a.op === 'run') await w.run(user)
      else if (a.op === 'stop') await w.stop()
      else await w.shutdown()
      return {}
    }
    return r.run(async () => perform(r, await authenticate(req.cookies.session), a))
  })

  app.get<ProjectRoute>('/api/:project/invites', async (req) => {
    const user = await authenticate(req.cookies.session)
    const r = await room(id.parse(req.params.project), user)
    r.check(user, 'owner')
    return projectInvites(r)
  })

  app.get<ProjectRoute>('/api/:project/older', async (req) => {
    const user = await authenticate(req.cookies.session)
    const r = await room(id.parse(req.params.project), user)
    r.check(user)
    const { kind, before, thread } = z
      .object({
        thread: id.optional(),
        kind: z.enum(['posts', 'history']),
        before: z.coerce.number().int(),
      })
      .parse(req.query)
    if (kind === 'history') return olderHistory(r, before)
    ensure(thread, 'Choose a conversation')
    return olderPosts(r, thread, before)
  })

  app.get<ProjectRoute & { Params: { build: string } }>(
    '/api/:project/build/:build',
    async (req, res) => {
      const user = await authenticate(req.cookies.session)
      const r = await room(id.parse(req.params.project), user)
      r.check(user)
      return res.type('application/json').send(await buildBundle(r, req.params.build))
    },
  )
}
