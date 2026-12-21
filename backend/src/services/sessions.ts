import { ensure, type User } from '@rally/shared'
import { accounts, sessions } from '../repository/collections.ts'
import { hash, token } from '../utils/crypto.ts'

export const sessionSeconds = 86400

// The signed-in person for a session cookie.
export async function authenticate(cookie?: string): Promise<User> {
  ensure(cookie, 'Sign in to continue', 401)
  const session = await sessions.findOne({ _id: hash(cookie), expires: { $gt: new Date() } })
  const account = session && (await accounts.findOne({ id: session.user }))
  ensure(account, 'Your session expired', 401)
  return { id: account.id, name: account.name }
}

// A new session for an account. Each sign-in gets a fresh token; only its hash is stored.
export async function createSession(account: string) {
  const key = token()
  await sessions.insertOne({
    _id: hash(key),
    user: account,
    expires: new Date(Date.now() + sessionSeconds * 1000),
  })
  return key
}

export async function endSession(cookie?: string) {
  await sessions.deleteOne({ _id: hash(cookie ?? '') })
}
