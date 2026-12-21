import type { ClientSession } from 'mongodb'
import { mongo } from './client.ts'
import {
  accounts,
  companyInvites,
  documents,
  history,
  invites,
  posts,
  projects,
  sessions,
} from './collections.ts'
import { acquireLease, extendLease, releaseLease, renewLease } from './lease.ts'

// Every write runs in a majority-acknowledged transaction that also extends this server's lease.
export async function transaction<T>(fn: (session: ClientSession) => Promise<T>) {
  return mongo.withSession((s) =>
    s.withTransaction(
      async () => {
        await extendLease(s)
        return fn(s)
      },
      { writeConcern: { w: 'majority' } },
    ),
  )
}

export async function connect() {
  await mongo.connect()
  for (const collection of [sessions, invites, companyInvites])
    await collection.createIndex({ expires: 1 }, { expireAfterSeconds: 0 })
  await accounts.createIndex({ id: 1 }, { unique: true })
  await accounts.createIndex({ company: 1 })
  await projects.createIndex({ 'data.company': 1 })
  await projects.createIndex({ 'data.members.id': 1 })
  await posts.createIndex({ project: 1, 'data.at': -1 })
  await posts.createIndex({ project: 1, 'data.thread': 1, 'data.at': -1 })
  await history.createIndex({ project: 1, 'data.revision': -1 })
  await documents.createIndex({ project: 1 })
  await acquireLease()
  renewLease()
  // Tasks that were running when the previous server stopped cannot resume.
  await transaction(async (session) => {
    await posts.updateMany(
      { 'data.status': 'running' },
      {
        $set: { 'data.status': 'failed' },
        $push: { 'data.activity': 'Interrupted by server restart. Submit again.' },
      },
      { session },
    )
  })
}

export async function closeStore() {
  await releaseLease()
  await mongo.close()
}
