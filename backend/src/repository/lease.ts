import { randomUUID } from 'node:crypto'
import type { ClientSession } from 'mongodb'
import { ensure } from '@rally/shared'
import { db } from './client.ts'

// One server at a time owns the application: rooms, AI jobs and workspaces live in its memory.
// Every write transaction extends the lease, and a server that loses it stops.
const leases = db.collection<{
  _id: string
  holder: string
  until: Date
  revision: string
  retired: string[]
  writes?: number
}>('leases')
const holder = randomUUID()
const revision = process.env.CONTAINER_APP_REVISION ?? 'local'
const expiry = () => new Date(Date.now() + 30000)

// Inside a transaction: fails when another server has taken over.
export async function extendLease(session: ClientSession) {
  // Force a write even if two transactions set the same expiry millisecond. Concurrent
  // signups must conflict and retry before they can both claim the last account.
  const result = await leases.updateOne(
    { _id: 'app', holder },
    { $set: { until: expiry() }, $inc: { writes: 1 } },
    { session },
  )
  ensure(result.matchedCount, 'Application lease expired. Reconnect.', 503)
}

// The next revision takes ownership once. A fenced replica stops accepting writes.
// Never let a restarted older revision reclaim the lease during a rollout.
export async function acquireLease() {
  for (;;) {
    try {
      const old = await leases.findOne({ _id: 'app' })
      const handoff =
        old && old.revision !== revision && !old.retired?.includes(revision) && revision !== 'local'
      if (handoff) {
        const changed = await leases.updateOne(
          { _id: 'app', holder: old.holder },
          { $set: { revision, holder, until: expiry() }, $addToSet: { retired: old.revision } },
        )
        if (!changed.matchedCount) continue
      } else {
        await leases.updateOne(
          { _id: 'app', until: { $lte: new Date() } },
          { $set: { revision, holder, until: expiry() } },
          { upsert: true },
        )
      }
      return
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error
      await new Promise((r) => setTimeout(r, 2000))
    }
  }
}

// Another server must change the holder to take over, so a lease that is still ours is safe to
// extend after a pause such as a sleeping laptop. Losing the holder stops this server.
export function renewLease() {
  let renewing = false
  let failing = false
  setInterval(async () => {
    if (renewing) return
    renewing = true
    try {
      const r = await leases.updateOne({ _id: 'app', holder }, { $set: { until: expiry() } })
      if (!r.matchedCount) {
        console.error('Another server holds the application lease. Stopping this one.')
        process.exit(1)
      }
      if (failing) console.error('Renewed the application lease.')
      failing = false
    } catch (error) {
      if (!failing)
        console.error('Could not renew the application lease. Retrying:', (error as Error).message)
      failing = true
    } finally {
      renewing = false
    }
  }, 8000).unref()
}

export async function releaseLease() {
  await leases.deleteOne({ _id: 'app', holder })
}
