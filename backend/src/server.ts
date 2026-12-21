import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import staticFiles from '@fastify/static'
import websocket from '@fastify/websocket'
import rateLimit from '@fastify/rate-limit'
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { Problem, ensure } from '@rally/shared'
import { env, local } from './config.ts'
import { requestDuration } from './telemetry.ts'
import { authRoutes } from './routes/auth.ts'
import { companyRoutes } from './routes/company.ts'
import { projectRoutes } from './routes/projects.ts'
import { workspaceRoutes } from './routes/workspace.ts'
import { liveRoutes } from './routes/live.ts'

const production = process.env.NODE_ENV === 'production'
// Workspace webviews load in a frame from each member's private origin under the preview domain.
const webviews =
  env.RUNTIME_PROVIDER === 'none'
    ? ''
    : ' ' +
      env.RUNTIME_PREVIEW_SCHEME +
      '://*.' +
      env.RUNTIME_PREVIEW_DOMAIN +
      (env.RUNTIME_PREVIEW_SCHEME === 'http' ? ':' + env.RUNTIME_PREVIEW_PORT : '')

// The API server: security headers and origin checks on every request, JSON errors, the routes
// and, in production, the compiled editor.
export async function createServer() {
  const app = Fastify({
    logger: true,
    disableRequestLogging: true,
    bodyLimit: 8000000,
    trustProxy: production ? (_address: string, hop: number) => hop === 0 : false,
  })
  await app.register(cookie)
  await app.register(rateLimit, { max: 300, timeWindow: 60000 })
  await app.register(websocket, { options: { maxPayload: 2200000 } })

  app.addHook('onRequest', async (req, res) => {
    if (local)
      ensure(
        req.raw.socket.remoteAddress === '127.0.0.1' &&
          [new URL(env.APP_ORIGIN).host, '127.0.0.1:' + env.PORT].includes(req.headers.host ?? ''),
        'Local access only',
        403,
      )
    res
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Frame-Options', 'DENY')
      .header('Cache-Control', 'private, no-store')
    if (production)
      res.header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' " +
          env.APP_ORIGIN.replace('https:', 'wss:') +
          '; frame-src ' +
          env.PREVIEW_ORIGIN +
          webviews +
          "; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      )
    if ((req.method !== 'GET' && req.method !== 'HEAD') || req.headers.origin || req.headers.upgrade)
      ensure(req.headers.origin === env.APP_ORIGIN, 'Invalid origin', 403)
    if (req.method === 'POST')
      ensure(req.headers['content-type']?.startsWith('application/json'), 'Expected JSON', 415)
  })
  app.addHook('onResponse', async (req, res) => {
    requestDuration.record(res.elapsedTime, {
      route: req.routeOptions.url ?? 'unknown',
      status: res.statusCode,
    })
  })
  app.setErrorHandler((error, req, res) => {
    const status =
      error instanceof z.ZodError
        ? 400
        : error instanceof Problem
          ? error.statusCode
          : ((error as { statusCode?: number }).statusCode ?? 500)
    if (status >= 500)
      app.log.error({ request: req.id, route: req.routeOptions.url, status }, 'Request failed')
    res.code(status).send({
      message:
        error instanceof Problem
          ? error.message
          : error instanceof z.ZodError
            ? error.issues[0].message
            : status === 429
              ? 'Too many requests. Retry in a minute.'
              : 'Unable to complete request',
      request: req.id,
    })
  })

  app.get('/health', async () => ({ ready: true }))
  await authRoutes(app)
  await companyRoutes(app)
  await projectRoutes(app)
  await workspaceRoutes(app)
  await liveRoutes(app)

  if (production) {
    await app.register(staticFiles, {
      root: fileURLToPath(new URL('../../frontend/dist', import.meta.url)),
    })
    app.setNotFoundHandler((req, res) =>
      req.method === 'GET' && !req.url.startsWith('/api/')
        ? res.sendFile('index.html')
        : res.code(404).send({ message: 'Not found' }),
    )
  }
  return app
}
