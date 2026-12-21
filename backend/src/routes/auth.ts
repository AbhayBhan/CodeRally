import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { Problem, name } from '@rally/shared'
import { local } from '../config.ts'
import { describe, logIn, rename, signUp } from '../services/accounts.ts'
import { authenticate, endSession } from '../services/sessions.ts'
import { email, password, typedPassword } from '../utils/validation.ts'
import { sessionCookie, signIn } from './cookies.ts'

export async function authRoutes(app: FastifyInstance) {
  app.post(
    '/api/signup',
    { config: { rateLimit: { max: 10, timeWindow: 60000 } } },
    async (req, res) => {
      const input = z.object({ company: name, name, email, password }).parse(req.body)
      await signIn(res, await signUp(input))
      return {}
    },
  )

  app.post('/api/login', { config: { rateLimit: { max: 20, timeWindow: 60000 } } }, async (req, res) => {
    const input = z.object({ email, password: typedPassword }).parse(req.body)
    await signIn(res, await logIn(input.email, input.password))
    return {}
  })

  app.get('/api/me', async (req) => {
    try {
      return await describe(await authenticate(req.cookies.session))
    } catch (e) {
      if (e instanceof Problem && e.statusCode === 401) return { user: null, local }
      throw e
    }
  })

  app.post('/api/profile', async (req) => {
    const user = await authenticate(req.cookies.session)
    return rename(user, z.object({ name }).parse(req.body).name)
  })

  app.post('/api/logout', async (req, res) => {
    await endSession(req.cookies.session)
    return res.clearCookie('session', sessionCookie).send({})
  })
}
