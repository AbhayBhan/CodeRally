import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { WebSocketServer, type WebSocket } from 'ws'
import { apply, isSynced, load, scan } from './files.ts'
import {
  attach,
  close,
  config,
  consoleText,
  currentStatus,
  dependenciesChanged,
  onStatus,
  run,
  setSecrets,
  stop,
} from './terminals.ts'
import { forward, forwardUpgrade, listening } from './proxy.ts'
import { exec } from './agent.ts'

// One authenticated port carries everything, so the same image works behind any container host.
const PORT = 8800
const token = process.env.RALLY_RUNNER_TOKEN ?? ''
delete process.env.RALLY_RUNNER_TOKEN
if (token.length < 32) throw Error('Set RALLY_RUNNER_TOKEN')
const expected = Buffer.from('Bearer ' + token)
function authorized(req: http.IncomingMessage) {
  const given = Buffer.from(req.headers.authorization ?? '')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

const events = new Set<WebSocket>()
let ports: number[] = []
function broadcast(message: unknown) {
  const text = JSON.stringify(message)
  for (const socket of events) if (socket.readyState === 1) socket.send(text)
}
const state = () => ({ type: 'status', ...currentStatus(), ports, synced: isSynced() })
onStatus(() => broadcast(state()))

async function body(req: http.IncomingMessage, max = 12_000_000) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > max) throw Object.assign(Error('Request too large'), { status: 413 })
    chunks.push(chunk)
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}
function send(res: http.ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}
const proxied = (url: string) => /^\/proxy\/(\d{1,5})(\/.*)?$/.exec(url)

const server = http.createServer(async (req, res) => {
  if (!authorized(req)) return send(res, 401, { message: 'Unauthorized' })
  const url = req.url ?? '/'
  const target = proxied(url)
  if (target) return forward(req, res, Number(target[1]), target[2] ?? '/')
  try {
    if (req.method === 'GET' && url === '/health') return send(res, 200, state())
    if (req.method !== 'POST') return send(res, 404, { message: 'Not found' })
    if (url === '/sync') {
      const input = await body(req)
      const { errors, dependencies } = await apply({
        full: !!input.full,
        files: Array.isArray(input.files) ? input.files : [],
        deletes: Array.isArray(input.deletes) ? input.deletes : [],
      })
      if (dependencies) dependenciesChanged()
      return send(res, 200, { errors })
    }
    if (url === '/run') return send(res, 200, await run())
    if (url === '/console') return send(res, 200, { ...state(), text: consoleText() })
    if (url === '/secrets') {
      const input = await body(req, 4_000_000)
      const env: Record<string, string> = {}
      if (input.env && typeof input.env === 'object')
        for (const [k, v] of Object.entries(input.env).slice(0, 200))
          if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) && typeof v === 'string') env[k] = v
      setSecrets(env)
      // A running app restarts so it reads the new values. Open shells keep their environment.
      const { running, phase } = currentStatus()
      if (input.restart && running && phase === 'run') await run()
      return send(res, 200, {})
    }
    if (url === '/agent/exec') {
      const input = await body(req)
      if (typeof input.command !== 'string' || !input.command.trim() || input.command.length > 4000)
        return send(res, 400, { message: 'Provide a command.' })
      // Cancelling the request, for example when the user stops the task, kills the command.
      const controller = new AbortController()
      res.on('close', () => {
        if (!res.writableEnded) controller.abort()
      })
      const result = await exec(
        {
          files: Array.isArray(input.files) ? input.files : [],
          command: input.command,
          timeout: Number(input.timeout) || 180,
        },
        controller.signal,
      )
      return send(res, 200, result)
    }
    if (url === '/stop') {
      await stop()
      return send(res, 200, currentStatus())
    }
    if (url === '/close') {
      const { prefix } = await body(req, 10_000)
      if (typeof prefix !== 'string' || prefix.length < 8)
        return send(res, 400, { message: 'Invalid prefix' })
      close(prefix)
      return send(res, 200, {})
    }
    send(res, 404, { message: 'Not found' })
  } catch (e) {
    send(res, (e as { status?: number }).status ?? 400, { message: (e as Error).message })
  }
})

const sockets = new WebSocketServer({ noServer: true, maxPayload: 2_000_000 })
server.on('upgrade', (req, socket, head) => {
  if (!authorized(req)) return socket.destroy()
  const url = new URL(req.url ?? '/', 'http://runner')
  const target = proxied(req.url ?? '')
  if (target) return forwardUpgrade(req, socket, head, Number(target[1]), target[2] ?? '/')
  sockets.handleUpgrade(req, socket, head, (ws) => {
    if (url.pathname === '/events') {
      events.add(ws)
      ws.on('close', () => events.delete(ws))
      ws.send(JSON.stringify(state()))
    } else if (url.pathname === '/pty') {
      const id = url.searchParams.get('session') ?? ''
      if (!/^[\w:.-]{1,120}$/.test(id)) return ws.close(1008, 'Invalid session')
      void attach(
        ws,
        id,
        Number(url.searchParams.get('cols')),
        Number(url.searchParams.get('rows')),
        url.searchParams.get('readonly') === '1',
      ).catch(() => ws.close(1011, 'Unable to start shell'))
    } else ws.close(1008, 'Unknown channel')
  })
})

// Report workspace changes only while the application listens, so nothing is marked reported unseen.
let scanning = false
setInterval(async () => {
  if (scanning) return
  scanning = true
  try {
    const next = await listening(PORT)
    if (next.join() !== ports.join()) {
      ports = next
      broadcast(state())
    }
    if (events.size) {
      const { ignore } = await config()
      const changes = await scan(ignore)
      if (changes) broadcast({ type: 'changes', ...changes })
    }
  } catch (e) {
    console.error('scan failed', (e as Error).message)
  } finally {
    scanning = false
  }
}, 1000)

await load()
process.on('SIGTERM', async () => {
  await stop().catch(() => {})
  process.exit(0)
})
// Agent commands and installs can take several minutes.
server.requestTimeout = 15 * 60_000
server.listen(PORT, '0.0.0.0', () => console.log('runner listening on ' + PORT))
