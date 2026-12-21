import WebSocket from 'ws'
import { ensure, Problem, type User } from '@rally/shared'
import type { Room } from '../services/room.ts'
import { workspaceFor } from './workspace.ts'

// Bridges a browser terminal to the workspace runner. "run" is the shared console; any other
// session is the user's own shell, keyed by user and browser tab so a reload reattaches.
export async function openTerminal(
  r: Room,
  user: User,
  client: WebSocket,
  options: { session: string; cols: number; rows: number },
) {
  const member = r.check(user)
  const shared = options.session === 'run'
  const writable = member.role !== 'viewer'
  ensure(shared || writable, 'Only owners and editors can open a shell.', 403)
  const w = workspaceFor(r)
  // Terminals never start containers. An owner or editor starts one with Run or Start workspace.
  if (!w.ready) throw new Problem('The workspace is not running.', 409)
  const params = new URLSearchParams({
    session: shared ? 'run' : user.id + ':' + options.session,
    cols: String(options.cols),
    rows: String(options.rows),
    readonly: writable ? '0' : '1',
  })
  const upstream = new WebSocket(w.url.replace(/^http/, 'ws') + '/pty?' + params, {
    headers: { authorization: 'Bearer ' + w.token },
    maxPayload: 4_000_000,
  })
  const entry = { user: user.id, writable, socket: client }
  w.terminals.add(entry)
  const waiting: string[] = []
  upstream.on('open', () => {
    for (const m of waiting.splice(0)) upstream.send(m)
  })
  upstream.on('message', (data) => {
    if (client.readyState === WebSocket.OPEN) client.send(data.toString())
  })
  client.on('message', (data) => {
    if (!writable) return
    w.used = Date.now()
    w.lastActor = user
    const text = data.toString()
    if (upstream.readyState === WebSocket.OPEN) upstream.send(text)
    else if (waiting.length < 100) waiting.push(text)
  })
  const end = () => {
    w.terminals.delete(entry)
    if (upstream.readyState <= WebSocket.OPEN) upstream.close()
    if (client.readyState <= WebSocket.OPEN) client.close(1000)
  }
  upstream.on('close', end)
  upstream.on('error', end)
  client.on('close', end)
  client.on('error', end)
}
