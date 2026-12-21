import { randomUUID } from 'node:crypto'
import { Problem, ensure, type CompanyRole, type CompanyView, type User } from '@rally/shared'
import { env } from '../config.ts'
import { transaction } from '../repository/database.ts'
import { accounts, companies, companyInvites, projects, sessions } from '../repository/collections.ts'
import { hash, token } from '../utils/crypto.ts'
import { verifyPassword } from '../utils/passwords.ts'
import { admit } from './access.ts'
import { ensureSignupOpen, identity, registerAccount } from './accounts.ts'
import { room } from './room.ts'

type Assignable = Exclude<CompanyRole, 'owner'>
const week = 7 * 86400000

// Apply a company role change, or a removal (null), to every project of the company.
async function sync(company: string, user: User, role: CompanyRole | null) {
  for await (const row of projects.find(
    { 'data.company': company, 'data.members.id': user.id },
    { projection: { _id: 1 } },
  )) {
    const r = await room(row._id)
    await r.run(async () => {
      const next = admit(r.data.members, user, role)
      if (next) await r.save({ members: next })
    })
  }
}

// Who may manage the company: owners and admins. Only owners manage admins.
export async function manager(user: User) {
  const account = await accounts.findOne({ id: user.id })
  ensure(account?.company, 'Create or join a company first.', 403)
  ensure(
    account.companyRole === 'owner' || account.companyRole === 'admin',
    'Only company owners and admins can manage the company.',
    403,
  )
  return { user, account, company: account.company, owner: account.companyRole === 'owner' }
}
export type Manager = Awaited<ReturnType<typeof manager>>

// The company page: members for everyone, pending invitations for managers.
export async function companyView(user: User): Promise<CompanyView> {
  const account = await accounts.findOne({ id: user.id })
  ensure(account?.company, 'Create or join a company first.', 404)
  const company = await companies.findOne({ _id: account.company })
  ensure(company, 'Company not found', 404)
  const members = await accounts.find({ company: company._id }).sort({ joined: 1 }).toArray()
  const managing = account.companyRole === 'owner' || account.companyRole === 'admin'
  const invites = managing
    ? await companyInvites
        .find({ company: company._id, expires: { $gt: new Date() } })
        .sort({ created: -1 })
        .toArray()
    : []
  return {
    company: { id: company._id, name: company.name },
    role: account.companyRole!,
    members: members.map((m) => ({
      id: m.id,
      name: m.name,
      email: m.email ?? '',
      role: m.companyRole!,
      joined: m.joined ?? 0,
    })),
    invites: invites.map((i) => ({
      id: i.id,
      email: i.email,
      role: i.role,
      expires: i.expires.getTime(),
      by: i.by,
    })),
  }
}

// A person without a company, such as one who was removed, can start their own.
export async function createCompany(user: User, name: string) {
  const account = await accounts.findOne({ id: user.id })
  ensure(account && !account.company, 'You already belong to a company.', 409)
  const id = randomUUID()
  await transaction(async (session) => {
    await companies.insertOne({ _id: id, name, owner: user.id, created: Date.now() }, { session })
    await accounts.updateOne(
      { id: user.id, company: { $exists: false } },
      { $set: { company: id, companyRole: 'owner', joined: Date.now() } },
      { session },
    )
  })
  return { id }
}

export async function renameCompany({ company }: Manager, name: string) {
  await transaction((session) => companies.updateOne({ _id: company }, { $set: { name } }, { session }))
}

// An invitation is a single-use link for one email address. Only its hash is stored.
export async function invite({ user, company, owner }: Manager, email: string, role: Assignable) {
  ensure(owner || role !== 'admin', 'Only the owner can invite admins.', 403)
  const existing = await accounts.findOne({ _id: identity(email) })
  ensure(!existing?.company, 'This person already belongs to a company.', 409)
  if (!existing) await ensureSignupOpen()
  const key = token(),
    id = randomUUID()
  await transaction(async (session) => {
    await companyInvites.deleteMany({ company, email }, { session })
    await companyInvites.insertOne(
      {
        _id: hash(key),
        id,
        company,
        email,
        role,
        by: user.name,
        created: Date.now(),
        expires: new Date(Date.now() + week),
      },
      { session },
    )
  })
  return { id, link: env.APP_ORIGIN + '/invite/' + key }
}

export async function revokeInvite({ company }: Manager, id: string) {
  await transaction((session) => companyInvites.deleteOne({ id, company }, { session }))
}

export async function changeRole({ user, company, owner }: Manager, id: string, role: Assignable) {
  const target = await accounts.findOne({ id, company })
  ensure(target, 'Member not found', 404)
  ensure(target.companyRole !== 'owner', 'The owner keeps the owner role.', 403)
  ensure(target.id !== user.id, 'You cannot change your own role.', 403)
  ensure(
    owner || (target.companyRole !== 'admin' && role !== 'admin'),
    'Only the owner manages admins.',
    403,
  )
  await transaction((session) =>
    accounts.updateOne({ id: target.id }, { $set: { companyRole: role } }, { session }),
  )
  await sync(company, { id: target.id, name: target.name }, role)
}

// Removing someone ends their sessions and takes them out of every company project.
export async function removeMember({ user, company, owner }: Manager, id: string) {
  const target = await accounts.findOne({ id, company })
  ensure(target, 'Member not found', 404)
  ensure(target.companyRole !== 'owner', 'The owner cannot be removed.', 403)
  ensure(target.id !== user.id, 'You cannot remove yourself.', 403)
  ensure(owner || target.companyRole !== 'admin', 'Only the owner removes admins.', 403)
  await transaction(async (session) => {
    await accounts.updateOne(
      { id: target.id },
      { $unset: { company: '', companyRole: '', joined: '' } },
      { session },
    )
    await sessions.deleteMany({ user: target.id }, { session })
  })
  await sync(company, { id: target.id, name: target.name }, null)
}

// Anyone with the link can see which company invited which address, but nothing else.
export async function describeInvite(key: string) {
  const invite = await companyInvites.findOne({ _id: hash(key), expires: { $gt: new Date() } })
  ensure(invite, 'This invitation has expired or was already used.', 410)
  const company = await companies.findOne({ _id: invite.company })
  const existing = await accounts.findOne({ _id: identity(invite.email) })
  return {
    company: company?.name ?? 'your company',
    email: invite.email,
    role: invite.role,
    by: invite.by,
    account: !!existing,
  }
}

// Accepting creates the account for the invited address, or, for an existing account without a
// company, checks its password. The link is used once. Returns the account's id.
export async function acceptInvite(
  link: string,
  credentials: (existing: boolean) => { name?: string; password: string },
) {
  const key = hash(link)
  const invite = await companyInvites.findOne({ _id: key, expires: { $gt: new Date() } })
  ensure(invite, 'This invitation has expired or was already used.', 410)
  const existing = await accounts.findOne({ _id: identity(invite.email) })
  const input = credentials(!!existing)
  const now = Date.now()
  if (existing) {
    ensure(!existing.company, 'This account already belongs to a company.', 409)
    if (!(await verifyPassword(input.password, existing.password)))
      throw new Problem('Password is incorrect.', 401)
    await transaction(async (session) => {
      const used = await companyInvites.deleteOne({ _id: key }, { session })
      ensure(used.deletedCount, 'This invitation was already used.', 410)
      await accounts.updateOne(
        { id: existing.id },
        { $set: { company: invite.company, companyRole: invite.role, joined: now } },
        { session },
      )
    })
    return existing.id
  }
  const id = randomUUID()
  await registerAccount(input.password, async (session, secret) => {
    const used = await companyInvites.deleteOne({ _id: key }, { session })
    ensure(used.deletedCount, 'This invitation was already used.', 410)
    await accounts.insertOne(
      {
        _id: identity(invite.email),
        id,
        name: input.name!,
        email: invite.email,
        password: secret,
        company: invite.company,
        companyRole: invite.role,
        joined: now,
      },
      { session },
    )
  })
  return id
}
