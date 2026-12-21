import type { FastifyReply } from 'fastify'
import { env } from '../config.ts'
import { createSession, sessionSeconds } from '../services/sessions.ts'

export const sessionCookie = {
  httpOnly: true,
  secure: env.APP_ORIGIN.startsWith('https:'),
  sameSite: 'lax' as const,
  path: '/',
}

// Starts a session for the account and sets its cookie on the response.
export async function signIn(res: FastifyReply, account: string) {
  res.setCookie('session', await createSession(account), { ...sessionCookie, maxAge: sessionSeconds })
}
