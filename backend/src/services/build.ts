import { ObjectId } from 'mongodb'
import { buildResult, bytes, limit } from '@rally/shared'
import { env } from '../config.ts'
import { bucket, artifacts, projects } from '../repository/collections.ts'
import type { Room } from './room.ts'
import { finished } from 'node:stream/promises'
const timers = new WeakMap<Room, NodeJS.Timeout>()
const generations = new WeakMap<Room, number>()
export function schedule(r: Room) {
  clearTimeout(timers.get(r))
  const generation = (generations.get(r) ?? 0) + 1
  generations.set(r, generation)
  if (r.data.build.state === 'building')
    timers.set(
      r,
      setTimeout(
        () => void compile(r, generation).catch(() => console.error('Build persistence failed')),
        600,
      ),
    )
}
async function compile(r: Room, generation: number) {
  const start = Date.now()
  const { revision, id: project } = r.data
  const current = () =>
    !r.deleted &&
    r.data.revision === revision &&
    r.data.build.state === 'building' &&
    generations.get(r) === generation
  if (!current()) return
  try {
    const response = await fetch(env.COMPILER_URL + '/compile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        r
          .sources()
          .filter((f) => !f.folder)
          .map(({ path, text }) => ({ path, text })),
      ),
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) throw Error()
    const result = buildResult.parse(await response.json())
    if (!current()) return
    if ('errors' in result)
      return r.run(async () => {
        if (current())
          await r.save({ build: { ...r.data.build, state: 'failed', errors: result.errors } })
      })
    const body = JSON.stringify(result)
    if (bytes(body) > limit.bundle) throw Error()
    const upload = bucket.openUploadStream('preview.json', { metadata: { project, revision } })
    upload.end(body)
    await finished(upload)
    await r.run(async () => {
      if (!current()) return bucket.delete(upload.id)
      await r.save({ build: { id: upload.id.toHexString(), state: 'ready', revision, errors: [] } })
    })
    console.info(JSON.stringify({ event: 'build', revision, ms: Date.now() - start }))
  } catch {
    if (current())
      await r.run(async () => {
        if (current())
          await r.save({
            build: {
              ...r.data.build,
              state: 'failed',
              errors: [{ message: 'Compiler unavailable or bundle too large. Restart to retry.' }],
            },
          })
      })
  }
}
export async function cleanup() {
  for await (const file of artifacts.find(
    { uploadDate: { $lt: new Date(Date.now() - 3600000) } },
    { projection: { _id: 1, 'metadata.project': 1 } },
  )) {
    if (
      !(await projects.findOne(
        { _id: file.metadata.project, 'data.build.id': file._id.toHexString() },
        { projection: { _id: 1 } },
      ))
    )
      await bucket.delete(new ObjectId(file._id))
  }
}
