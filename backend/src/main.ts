import './telemetry.ts'
import { env } from './config.ts'
import { closeStore, connect } from './repository/database.ts'
import { cleanup } from './services/build.ts'
import { enabled as workspaces } from './runtime/workspace.ts'
import { startPreviewServer } from './runtime/preview.ts'
import { createServer } from './server.ts'

await connect()
const app = await createServer()
// Old preview bundles are removed hourly.
setInterval(() => void cleanup().catch(() => app.log.warn('Bundle cleanup failed')), 3600000).unref()
if (workspaces) startPreviewServer()
process.once('SIGTERM', async () => {
  for (const socket of app.websocketServer.clients) socket.close(1012)
  await app.close()
  await closeStore()
  process.exit(0)
})
await app.listen({
  host: process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1',
  port: env.PORT,
})
