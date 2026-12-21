import { fork } from 'node:child_process'
import Fastify from 'fastify'
import { snapshot, buildResult, path } from '@rally/shared'
import { z } from 'zod'
const port = z.coerce.number().int().positive().default(4000).parse(process.env.PORT)
const app = Fastify({ bodyLimit: 8_000_000 })
// A plain snapshot builds the preview. Drafts add changed paths to check on their own.
const request = z.union([
  snapshot.transform((files) => ({ files, check: [] as string[] })),
  z.object({ files: snapshot, check: z.array(path).max(200).default([]) }),
])
let running = 0
app.get('/health', async () => ({ ok: true }))
app.post('/compile', async (req, res) => {
  const parsed = request.safeParse(req.body)
  if (!parsed.success) return res.code(400).send()
  if (running >= 2) return res.code(503).send()
  running++
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const child = fork(new URL('./job.ts', import.meta.url), [], {
        execArgv: ['--import', 'tsx', '--max-old-space-size=192'],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { NODE_ENV: 'production', PATH: process.env.PATH },
      })
      const timeout = setTimeout(() => child.kill('SIGKILL'), 10000)
      child.on('error', reject)
      child.on('exit', () => {
        clearTimeout(timeout)
        resolve({ errors: [{ message: 'Compilation timed out or exceeded memory limits.' }] })
      })
      child.on('message', (value) => {
        const result = buildResult.safeParse(value)
        child.kill()
        if (result.success) resolve(result.data)
        else reject(Error('Invalid compiler output'))
      })
      child.send(parsed.data)
    })
  } finally {
    running--
  }
})
await app.listen({ port, host: process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1' })
