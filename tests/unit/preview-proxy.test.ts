import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { runnerHeaders, runnerUpgrade } from '../../backend/src/runtime/headers.ts'
import { forward, forwardUpgrade } from '../../runner/src/proxy.ts'

const token = 'runner-token-that-the-app-must-never-see'
const listen = async (t: TestContext, server: http.Server) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  return (server.address() as AddressInfo).port
}
// The app, the runner in front of it and the webview proxy in front of that, joined as they are in
// a workspace. The app answers with the headers it received.
async function chain(t: TestContext) {
  const app = http.createServer((req, res) => res.end(JSON.stringify(req.headers)))
  app.on('upgrade', (req, socket) => {
    socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n' + JSON.stringify(req.headers))
  })
  const appPort = await listen(t, app)
  const allowed = (req: http.IncomingMessage) => req.headers.authorization === 'Bearer ' + token
  const runner = http.createServer((req, res) => {
    if (!allowed(req)) return res.writeHead(401).end()
    forward(req, res, appPort, req.url!.replace('/proxy/' + appPort, ''))
  })
  runner.on('upgrade', (req, socket, head) => {
    if (!allowed(req)) return socket.destroy()
    forwardUpgrade(req, socket, head, appPort, req.url!.replace('/proxy/' + appPort, ''))
  })
  const port = await listen(t, runner)
  const webview = http.createServer((req, res) => {
    const path = '/proxy/' + appPort + req.url
    const headers = runnerHeaders(req, token, 'http')
    req.pipe(http.request({ port, method: req.method, path, headers }, (r) => r.pipe(res)))
  })
  webview.on('upgrade', (req, socket) => {
    const upstream = net.connect({ host: '127.0.0.1', port }, () => {
      upstream.write(runnerUpgrade(req, { host: 'runner', port: appPort, token, scheme: 'http' }))
      upstream.pipe(socket)
    })
  })
  return listen(t, webview)
}
const get = async (port: number, headers: Record<string, string>) =>
  (await (await fetch(`http://127.0.0.1:${port}/me`, { headers })).json()) as Record<string, string>
const upgrade = (port: number, lines: string[]) =>
  new Promise<Record<string, string>>((done, fail) => {
    let text = ''
    const socket = net.connect({ host: '127.0.0.1', port }, () =>
      socket.write(
        ['GET /live HTTP/1.1', 'Host: app', 'Connection: Upgrade', 'Upgrade: websocket', ...lines].join(
          '\r\n',
        ) + '\r\n\r\n',
      ),
    )
    socket.on('data', (chunk) => (text += chunk))
    socket.on('end', () => done(JSON.parse(text.slice(text.indexOf('{')))))
    socket.on('error', fail)
  })

test('an app in the webview receives its own Authorization header, never the runner token', async (t) => {
  const port = await chain(t)
  const own = 'Bearer the-app-login'
  for (const seen of [
    await get(port, { authorization: own }),
    await upgrade(port, ['Authorization: ' + own]),
  ]) {
    assert.equal(seen.authorization, own)
    assert.ok(!JSON.stringify(seen).includes(token))
    assert.equal('x-rally-app-authorization' in seen, false)
  }
})

test('an app gets no Authorization header when the request had none', async (t) => {
  const port = await chain(t)
  // The header Rally uses inside cannot be set from outside.
  const forged = 'Bearer forged'
  for (const seen of [
    await get(port, { 'x-rally-app-authorization': forged }),
    await upgrade(port, ['X-Rally-App-Authorization: ' + forged]),
  ]) {
    assert.equal(seen.authorization, undefined)
    assert.ok(!JSON.stringify(seen).includes('forged'))
    assert.ok(!JSON.stringify(seen).includes(token))
  }
})
