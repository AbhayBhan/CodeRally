import type http from 'node:http'

// What a webview request carries into its workspace. The runner's token takes the Authorization
// header, so the app's own header travels beside it and runner/src/proxy.ts puts it back.
export const appAuthorization = 'x-rally-app-authorization'

export const hop = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
])

const forwarded = (req: http.IncomingMessage, scheme: string) => ({
  'x-forwarded-host': req.headers.host ?? '',
  'x-forwarded-proto': scheme,
})

export function runnerHeaders(req: http.IncomingMessage, token: string, scheme: string) {
  const headers: http.OutgoingHttpHeaders = forwarded(req, scheme)
  for (const [k, v] of Object.entries(req.headers))
    if (!hop.has(k) && k !== 'host' && k !== appAuthorization) headers[k] = v
  if (req.headers.authorization) headers[appAuthorization] = req.headers.authorization
  headers.authorization = 'Bearer ' + token
  return headers
}

// The opening lines of a WebSocket request.
export function runnerUpgrade(
  req: http.IncomingMessage,
  { host, port, token, scheme }: { host: string; port: number; token: string; scheme: string },
) {
  const lines = [
    'GET /proxy/' + port + (req.url ?? '/') + ' HTTP/1.1',
    'Host: ' + host,
    'Authorization: Bearer ' + token,
  ]
  for (const [k, v] of Object.entries(forwarded(req, scheme))) lines.push(k + ': ' + v)
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase()
    if (name === 'authorization') lines.push(appAuthorization + ': ' + req.rawHeaders[i + 1])
    else if (name !== 'host' && name !== appAuthorization && !name.startsWith('x-forwarded-'))
      lines.push(req.rawHeaders[i] + ': ' + req.rawHeaders[i + 1])
  }
  return lines.join('\r\n') + '\r\n\r\n'
}
