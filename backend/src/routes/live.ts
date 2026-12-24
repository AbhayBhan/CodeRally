import type { FastifyInstance } from 'fastify'
import { Problem, client, id } from '@rally/shared'
import { emit, room } from '../services/room.ts'
import { looked } from '../services/look.ts'
import { authenticate } from '../services/sessions.ts'
import { roomConnections } from '../telemetry.ts'
import type { ProjectRoute } from './projects.ts'

// The project's live connection: initial state, presence, file edits and every project event.
export async function liveRoutes(app: FastifyInstance) {
  app.get<ProjectRoute>('/api/:project/live', { websocket: true }, (socket, req) => {
    const cookie = req.cookies.session
    const joined = (async () => {
      const user = await authenticate(cookie)
      const r = await room(id.parse(req.params.project), user)
      const peer = await r.run(() => r.join(socket, user, cookie))
      roomConnections.add(1)
      return { r, user, peer }
    })()
    void joined.catch((e) =>
      socket.close(e instanceof Problem ? (e.statusCode === 401 ? 4401 : 4403) : 1011),
    )
    // A connection that stops answering pings is dropped after about a minute.
    let count = 0,
      since = Date.now(),
      alive = true
    const heartbeat = setInterval(() => {
      if (!alive) socket.terminate()
      alive = false
    }, 35000)
    socket.on('pong', () => {
      alive = true
    })
    socket.on('close', () => clearInterval(heartbeat))
    socket.on('error', () => socket.terminate())
    socket.on('message', async (raw) => {
      // At most 60 messages a second per connection.
      if (Date.now() - since >= 1000) {
        count = 0
        since = Date.now()
      }
      if (++count > 60) return socket.close(1008)
      let nonce: string | undefined
      try {
        const { r, user, peer } = await joined
        if (!peer || !r.peers.has(peer.state.peer)) return
        const message = client.parse(JSON.parse(raw.toString()))
        if (message.type === 'presence') {
          peer.state = { ...message.value, user: user.id, peer: peer.state.peer }
          r.presence()
        } else if (message.type === 'looked') looked(peer.state.peer, message.id, message.view)
        else {
          nonce = message.nonce
          await r.run(async () => {
            const current = await authenticate(cookie)
            await r.edit(current, message.file, message.update)
          })
          emit(socket, { type: 'ack', nonce })
        }
      } catch (e) {
        if (e instanceof Problem && e.statusCode === 401) return socket.close(4401)
        emit(socket, {
          type: 'error',
          nonce,
          message: e instanceof Problem ? e.message : 'Could not save that edit.',
        })
      }
    })
  })
}
