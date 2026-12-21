import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { companyRole, name } from '@rally/shared'
import {
  acceptInvite,
  changeRole,
  companyView,
  createCompany,
  describeInvite,
  invite,
  manager,
  removeMember,
  renameCompany,
  revokeInvite,
} from '../services/company.ts'
import { authenticate } from '../services/sessions.ts'
import { email, linkKey, password, typedPassword } from '../utils/validation.ts'
import { signIn } from './cookies.ts'

const assignable = companyRole.exclude(['owner'])
type ById = { Params: { id: string } }
type ByKey = { Params: { key: string } }

export async function companyRoutes(app: FastifyInstance) {
  const managing = async (cookie?: string) => manager(await authenticate(cookie))

  app.get('/api/company', async (req) => companyView(await authenticate(req.cookies.session)))

  app.post('/api/company/create', async (req) => {
    const user = await authenticate(req.cookies.session)
    return createCompany(user, z.object({ name }).parse(req.body).name)
  })

  app.post('/api/company', async (req) => {
    const by = await managing(req.cookies.session)
    await renameCompany(by, z.object({ name }).parse(req.body).name)
    return {}
  })

  app.post('/api/company/invites', async (req) => {
    const by = await managing(req.cookies.session)
    const input = z.object({ email, role: assignable }).parse(req.body)
    return invite(by, input.email, input.role)
  })

  app.post<ById>('/api/company/invites/:id/revoke', async (req) => {
    const by = await managing(req.cookies.session)
    await revokeInvite(by, z.uuid().parse(req.params.id))
    return {}
  })

  app.post<ById>('/api/company/members/:id', async (req) => {
    const by = await managing(req.cookies.session)
    const input = z.object({ role: assignable }).parse(req.body)
    await changeRole(by, z.uuid().parse(req.params.id), input.role)
    return {}
  })

  app.post<ById>('/api/company/members/:id/remove', async (req) => {
    const by = await managing(req.cookies.session)
    await removeMember(by, z.uuid().parse(req.params.id))
    return {}
  })

  app.get<ByKey>(
    '/api/invites/:key',
    { config: { rateLimit: { max: 30, timeWindow: 60000 } } },
    async (req) => describeInvite(linkKey.parse(req.params.key)),
  )

  app.post<ByKey>(
    '/api/invites/:key/accept',
    { config: { rateLimit: { max: 10, timeWindow: 60000 } } },
    async (req, res) => {
      const id = await acceptInvite(linkKey.parse(req.params.key), (existing) =>
        existing
          ? z.object({ password: typedPassword }).parse(req.body)
          : z.object({ name, password }).parse(req.body),
      )
      await signIn(res, id)
      return {}
    },
  )
}
