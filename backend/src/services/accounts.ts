import { randomUUID } from 'node:crypto'
import type { ClientSession } from 'mongodb'
import { Problem, ensure, type User } from '@rally/shared'
import { env, local } from '../config.ts'
import { transaction } from '../repository/database.ts'
import { accounts, companies, projects } from '../repository/collections.ts'
import { hash } from '../utils/crypto.ts'
import { hashPassword, verifyPassword } from '../utils/passwords.ts'
import { room } from './room.ts'

// Email accounts are keyed by their address, so each address has one account.
export const identity = (address: string) => hash('email:' + address)

// Temporary launch limit across all companies, including accounts created by invitation.
const accountLimit = 15
export async function ensureSignupOpen(session?: ClientSession) {
  const count = await accounts.countDocuments({}, { limit: accountLimit, session })
  ensure(
    count < accountLimit,
    'Code Rally has reached its temporary user limit. Signups are closed.',
    403,
  )
}

export async function registerAccount(
  password: string,
  create: (session: ClientSession, secret: string) => Promise<void>,
) {
  // Skip password hashing when full, then recheck under the application lease before writing.
  await ensureSignupOpen()
  const secret = await hashPassword(password)
  await transaction(async (session) => {
    await ensureSignupOpen(session)
    await create(session, secret)
  })
}

// Registering creates a company with this person as its owner. Returns the new account's id.
export async function signUp(input: { company: string; name: string; email: string; password: string }) {
  const id = randomUUID(),
    company = randomUUID(),
    now = Date.now()
  try {
    await registerAccount(input.password, async (session, secret) => {
      await companies.insertOne(
        { _id: company, name: input.company, owner: id, created: now },
        { session },
      )
      await accounts.insertOne(
        {
          _id: identity(input.email),
          id,
          name: input.name,
          email: input.email,
          password: secret,
          company,
          companyRole: 'owner',
          joined: now,
        },
        { session },
      )
    })
  } catch (e) {
    if ((e as { code?: number }).code === 11000)
      throw new Problem('An account with this email already exists. Log in instead.', 409)
    throw e
  }
  return id
}

// Failed log-ins per address, kept in memory: ten within 15 minutes locks the address for the rest
// of that window. The route also has a per-client rate limit.
const failures = new Map<string, { count: number; since: number }>()
const window = 15 * 60000
function failed(address: string) {
  const now = Date.now()
  const f = failures.get(address)
  failures.set(
    address,
    f && now - f.since < window ? { count: f.count + 1, since: f.since } : { count: 1, since: now },
  )
}
function locked(address: string) {
  const f = failures.get(address)
  return !!f && Date.now() - f.since < window && f.count >= 10
}

// Checks an email and password. Returns the account's id.
export async function logIn(address: string, password: string) {
  ensure(!locked(address), 'Too many failed attempts. Try again in 15 minutes.', 429)
  const account = await accounts.findOne({ _id: identity(address) })
  // Verify even for unknown addresses, so timing does not reveal which accounts exist.
  if (!(await verifyPassword(password, account?.password)) || !account) {
    failed(address)
    throw new Problem('Email or password is incorrect.', 401)
  }
  failures.delete(address)
  return account.id
}

// What the browser needs after sign-in: the person, their company and server features.
export async function describe(user: User) {
  const account = await accounts.findOne({ id: user.id })
  const company = account?.company ? await companies.findOne({ _id: account.company }) : null
  return {
    user,
    email: account?.email,
    company: company && { id: company._id, name: company.name, role: account!.companyRole },
    shell: env.PREVIEW_ORIGIN,
    local,
    workspaces: env.RUNTIME_PROVIDER !== 'none',
  }
}

// Changes the display name on the account and in every project's member list. Names on older
// history entries stay as originally recorded.
export async function rename(user: User, name: string) {
  await transaction((session) => accounts.updateOne({ id: user.id }, { $set: { name } }, { session }))
  for await (const row of projects.find({ 'data.members.id': user.id }, { projection: { _id: 1 } })) {
    const r = await room(row._id)
    await r.run(async () => {
      if (r.data.members.some((m) => m.id === user.id))
        await r.save({ members: r.data.members.map((m) => (m.id === user.id ? { ...m, name } : m)) })
    })
  }
  return { ...user, name }
}
