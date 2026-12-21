import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { Problem, ensure, id } from '@rally/shared'
import { room } from '../services/room.ts'
import { readSecrets, writeSecrets } from '../services/secrets.ts'
import { authenticate } from '../services/sessions.ts'
import { enabled as workspaces, workspaceFor } from '../runtime/workspace.ts'
import { openTerminal } from '../runtime/terminal.ts'
import { webviewOrigin } from '../runtime/preview.ts'
import { secretList } from '../utils/sealed.ts'
import type { ProjectRoute } from './projects.ts'

export async function workspaceRoutes(app: FastifyInstance) {
  // Each member gets a private webview address for the running app.
  app.post<ProjectRoute>('/api/:project/webview', async (req) => {
    const user = await authenticate(req.cookies.session)
    const r = await room(id.parse(req.params.project), user)
    ensure(workspaces, 'Workspaces are off on this server.', 503)
    return { url: webviewOrigin(r, user) }
  })

  // Editors manage secrets, which the app and shells receive as environment variables. Values are
  // returned only here, never in project state, so viewers and Rally do not see them.
  app.get<ProjectRoute>('/api/:project/secrets', async (req, res) => {
    const user = await authenticate(req.cookies.session)
    const r = await room(id.parse(req.params.project), user)
    r.check(user, 'editor')
    res.header('cache-control', 'no-store')
    try {
      return { secrets: await readSecrets(r.id) }
    } catch (e) {
      if (e instanceof Problem && e.statusCode === 409) return { secrets: [], error: e.message }
      throw e
    }
  })

  app.post<ProjectRoute>('/api/:project/secrets', async (req, res) => {
    const user = await authenticate(req.cookies.session)
    const r = await room(id.parse(req.params.project), user)
    r.check(user, 'editor')
    const { secrets } = z.object({ secrets: secretList }).parse(req.body)
    await writeSecrets(r.id, secrets, user)
    res.header('cache-control', 'no-store')
    // A running app restarts with the new values. Saving still succeeds if the workspace is busy.
    let applied = true
    if (workspaces)
      await workspaceFor(r)
        .sendSecrets(true)
        .catch(() => (applied = false))
    return { names: secrets.map((s) => s.name), applied }
  })

  // A shell or the shared Run console, streamed over a WebSocket.
  app.get<ProjectRoute>('/api/:project/terminal', { websocket: true }, (socket, req) => {
    const input = z
      .object({
        session: z.string().regex(/^(run|[\w-]{1,40})$/),
        cols: z.coerce.number().int().min(2).max(500).default(100),
        rows: z.coerce.number().int().min(1).max(200).default(30),
      })
      .safeParse(req.query)
    if (!input.success) return socket.close(1008, 'Invalid terminal')
    void (async () => {
      const user = await authenticate(req.cookies.session)
      const r = await room(id.parse(req.params.project), user)
      await openTerminal(r, user, socket, input.data)
    })().catch((e) => {
      const message = e instanceof Problem ? e.message : 'Workspace unavailable'
      if (socket.readyState === 1)
        socket.send(JSON.stringify({ t: 'o', d: '\r\n\x1b[31m' + message + '\x1b[0m\r\n' }))
      const code =
        e instanceof Problem
          ? ({ 401: 4401, 409: 4409 } as Record<number, number>)[e.statusCode]
          : undefined
      socket.close(code ?? 4403, message.slice(0, 120))
    })
  })
}
