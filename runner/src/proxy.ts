import http from 'node:http'
import net from 'node:net'
import { promises as fs } from 'node:fs'
import type { Duplex } from 'node:stream'

// Dev servers bound to "localhost" often listen on [::1] only, and Node's client may try 127.0.0.1
// alone. Connect to the loopback address the kernel reports for each listening port.
const loopback = new Map<number, string>()
const target = (port: number) => loopback.get(port) ?? '127.0.0.1'
const hop = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
])

// The app's own Authorization header, moved aside by backend/src/runtime/headers.ts because the
// runner's token takes its place on the way here.
const appAuthorization = 'x-rally-app-authorization'

function waiting(port: number) {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>Starting…</title>
<body style="font:14px system-ui;display:grid;place-items:center;height:100vh;margin:0;color:#596359;background:#f5f5ed">
<p>Waiting for the app on port ${port}…</p></body>`
}

// The runner token never reaches the app. Host becomes localhost so dev servers accept the request.
export function forward(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  port: number,
  path: string,
) {
  const headers: http.OutgoingHttpHeaders = {}
  for (const [k, v] of Object.entries(req.headers))
    if (!hop.has(k) && k !== 'authorization' && k !== appAuthorization) headers[k] = v
  const own = req.headers[appAuthorization]
  if (typeof own === 'string') headers.authorization = own
  headers.host = 'localhost:' + port
  const upstream = http.request({ host: target(port), port, method: req.method, path, headers }, (r) => {
    const out: http.OutgoingHttpHeaders = {}
    for (const [k, v] of Object.entries(r.headers)) if (!hop.has(k) && v !== undefined) out[k] = v
    res.writeHead(r.statusCode ?? 502, out)
    r.pipe(res)
  })
  upstream.on('error', () => {
    if (res.headersSent) return res.destroy()
    res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(waiting(port))
  })
  req.pipe(upstream)
}

export function forwardUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  port: number,
  path: string,
) {
  const upstream = net.connect({ host: target(port), port }, () => {
    const lines = [req.method + ' ' + path + ' HTTP/1.1']
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase()
      if (name === appAuthorization) lines.push('Authorization: ' + req.rawHeaders[i + 1])
      else if (name !== 'authorization' && name !== 'host')
        lines.push(req.rawHeaders[i] + ': ' + req.rawHeaders[i + 1])
    }
    lines.push('Host: localhost:' + port)
    upstream.write(lines.join('\r\n') + '\r\n\r\n')
    if (head.length) upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  upstream.on('error', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
}

// Ports in LISTEN state inside this container, from the kernel's socket tables.
export async function listening(exclude: number) {
  const ports = new Set<number>()
  const ipv4 = new Set<number>()
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = ''
    try {
      text = await fs.readFile(table, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/)
      const [address, port] = cols[1]?.split(':') ?? []
      // 127.0.0.11 is Docker's embedded DNS resolver, not part of the project.
      if (cols[3] !== '0A' || address === '0B00007F') continue
      const n = parseInt(port, 16)
      ports.add(n)
      // IPv4 sockets and the IPv6 wildcard accept 127.0.0.1. Only [::1] needs IPv6.
      if (table.endsWith('tcp') || /^0+$/.test(address)) ipv4.add(n)
    }
  }
  loopback.clear()
  for (const n of ports) loopback.set(n, ipv4.has(n) ? '127.0.0.1' : '::1')
  ports.delete(exclude)
  return [...ports].sort((a, b) => a - b)
}
