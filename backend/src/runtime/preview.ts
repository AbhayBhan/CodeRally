import http from 'node:http'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { User } from '@rally/shared'
import { env } from '../config.ts'
import { room, type Room } from '../services/room.ts'
import { existing } from './workspace.ts'
import { inject, problemReport, reporterPath, reporterScript, reportPath } from './reporter.ts'

// Each member gets a private, unguessable origin per project, like <label>.preview.localhost.
// The hostname is the credential, so the app's own cookies and storage never share an origin with
// Code Rally or with another project, and no third-party cookie is needed inside the editor frame.
type Capability = { project: string; user: string; expires: number }
const capabilities = new Map<string, Capability>()
const LIFETIME = 12 * 3600_000
const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
const hop = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
])

function label() {
  let s = ''
  for (const byte of randomBytes(24)) s += alphabet[byte & 31]
  return s
}
function origin(cap: string) {
  return (
    env.RUNTIME_PREVIEW_SCHEME +
    '://' +
    cap +
    '.' +
    env.RUNTIME_PREVIEW_DOMAIN +
    (env.RUNTIME_PREVIEW_SCHEME === 'http' ? ':' + env.RUNTIME_PREVIEW_PORT : '')
  )
}
export function webviewOrigin(r: Room, user: User) {
  r.check(user)
  const now = Date.now()
  for (const [cap, c] of capabilities) {
    if (c.expires < now) capabilities.delete(cap)
    else if (c.project === r.id && c.user === user.id && c.expires - now > LIFETIME / 2)
      return origin(cap)
  }
  const cap = label()
  capabilities.set(cap, { project: r.id, user: user.id, expires: now + LIFETIME })
  return origin(cap)
}

// A TLS certificate may be issued only for a live webview address. A deployment's reverse proxy asks
// before getting one, so random names under the preview domain never reach the certificate authority.
export function issuable(domain: string) {
  const suffix = '.' + env.RUNTIME_PREVIEW_DOMAIN
  const c = domain.endsWith(suffix) && capabilities.get(domain.slice(0, -suffix.length))
  return !!c && c.expires > Date.now()
}
// The check is answered only on the proxy's own loopback address, never for a webview host.
function certificateCheck(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://local')
  if (req.headers.host !== '127.0.0.1:' + env.RUNTIME_PREVIEW_PORT || url.pathname !== '/tls-check')
    return false
  res.writeHead(issuable(url.searchParams.get('domain') ?? '') ? 200 : 403, {
    'cache-control': 'no-store',
  })
  res.end()
  return true
}

async function target(host: string | undefined) {
  const name = (host ?? '').split(':')[0].toLowerCase()
  const suffix = '.' + env.RUNTIME_PREVIEW_DOMAIN
  if (!name.endsWith(suffix)) return { error: 'Unknown preview address.' }
  const key = name.slice(0, -suffix.length)
  const cap = capabilities.get(key)
  if (!cap || cap.expires < Date.now())
    return { error: 'This preview link expired. Reopen the preview from Code Rally.' }
  const r = await room(cap.project).catch(() => undefined)
  if (!r || r.deleted || !r.data.members.some((m) => m.id === cap.user)) {
    capabilities.delete(key)
    return { error: 'You no longer have access to this project.' }
  }
  const w = existing(cap.project)
  if (!w?.ready || !w.state.running)
    return { error: 'The app is not running. Press Run in Code Rally.', wait: true }
  if (!w.state.port) return { error: 'Waiting for the app to listen on a port…', wait: true }
  w.used = Date.now()
  return { w, port: w.state.port, user: cap.user }
}
function page(res: http.ServerResponse, status: number, message: string, wait?: boolean) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end(`<!doctype html><meta charset="utf-8">${wait ? '<meta http-equiv="refresh" content="2">' : ''}<title>Preview</title>
<body style="font:14px system-ui;display:grid;place-items:center;height:100vh;margin:0;color:#596359;background:#f5f5ed"><p>${message}</p></body>`)
}
function forwarded(req: http.IncomingMessage) {
  return { 'x-forwarded-host': req.headers.host ?? '', 'x-forwarded-proto': env.RUNTIME_PREVIEW_SCHEME }
}

const script = reporterScript(env.APP_ORIGIN)
async function received(req: http.IncomingMessage, max: number) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > max) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}
// Adds the error reporter to a page. Pages over 8 MB pass through unchanged. Latin-1 keeps every
// byte as it was, whatever the page's encoding, because the inserted tag is ASCII.
function rewrite(
  r: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  out: http.OutgoingHttpHeaders,
) {
  const chunks: Buffer[] = []
  let size = 0,
    streaming = false
  r.on('data', (chunk: Buffer) => {
    if (streaming) return void res.write(chunk)
    chunks.push(chunk)
    size += chunk.length
    if (size <= 8_000_000) return
    streaming = true
    res.writeHead(status, out)
    for (const c of chunks) res.write(c)
  })
  r.on('end', () => {
    if (streaming) return void res.end()
    const body = Buffer.from(inject(Buffer.concat(chunks).toString('latin1')), 'latin1')
    res.writeHead(status, { ...out, 'content-length': body.length })
    res.end(body)
  })
  r.on('error', () => res.destroy())
}

export function startPreviewServer() {
  const server = http.createServer(async (req, res) => {
    if (certificateCheck(req, res)) return
    const t = await target(req.headers.host)
    if (!('w' in t) || !t.w) return page(res, t.wait ? 503 : 403, t.error!, t.wait)
    const url = req.url ?? '/'
    if (url === reporterPath && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      })
      return res.end(script)
    }
    if (url === reportPath && req.method === 'POST') {
      try {
        const parsed = problemReport.safeParse(JSON.parse((await received(req, 16_000)) ?? ''))
        if (parsed.success) t.w.report({ ...parsed.data, user: t.user })
      } catch {}
      res.writeHead(204, { 'cache-control': 'no-store' })
      return res.end()
    }
    const headers: http.OutgoingHttpHeaders = { ...forwarded(req) }
    for (const [k, v] of Object.entries(req.headers)) if (!hop.has(k) && k !== 'host') headers[k] = v
    headers.authorization = 'Bearer ' + t.w.token
    // Ask for pages uncompressed, so the reporter can be added.
    const document = req.method === 'GET' && /text\/html/i.test(req.headers.accept ?? '')
    if (document) headers['accept-encoding'] = 'identity'
    const upstream = http.request(
      t.w.url + '/proxy/' + t.port + url,
      { method: req.method, headers },
      (r) => {
        const out: http.OutgoingHttpHeaders = {}
        for (const [k, v] of Object.entries(r.headers))
          if (!hop.has(k) && k !== 'x-frame-options' && v !== undefined) out[k] = v
        out['referrer-policy'] = 'no-referrer'
        const status = r.statusCode ?? 502
        const encoding = String(r.headers['content-encoding'] ?? 'identity').toLowerCase()
        if (
          document &&
          status >= 200 &&
          status < 300 &&
          encoding === 'identity' &&
          /^text\/html/i.test(String(r.headers['content-type'] ?? ''))
        )
          return rewrite(r, res, status, out)
        res.writeHead(status, out)
        r.pipe(res)
      },
    )
    upstream.on('error', () =>
      res.headersSent ? res.destroy() : page(res, 502, 'The app is not responding.', true),
    )
    req.pipe(upstream)
  })
  server.on('upgrade', async (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy())
    const t = await target(req.headers.host)
    if (!('w' in t) || !t.w) return socket.destroy()
    const { w, port } = t
    const runner = new URL(w.url)
    const upstream = net.connect({ host: runner.hostname, port: Number(runner.port) }, () => {
      const lines = [
        'GET /proxy/' + port + (req.url ?? '/') + ' HTTP/1.1',
        'Host: ' + runner.host,
        'Authorization: Bearer ' + w.token,
      ]
      for (const [k, v] of Object.entries(forwarded(req))) lines.push(k + ': ' + v)
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i].toLowerCase()
        if (name !== 'host' && name !== 'authorization' && !name.startsWith('x-forwarded-'))
          lines.push(req.rawHeaders[i] + ': ' + req.rawHeaders[i + 1])
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('close', () => upstream.destroy())
  })
  server.listen(
    env.RUNTIME_PREVIEW_PORT,
    process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1',
  )
  return server
}
