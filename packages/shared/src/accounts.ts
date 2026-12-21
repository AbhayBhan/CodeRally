import { z } from 'zod'

// People, roles and companies.
export const role = z.enum(['editor', 'viewer'])
export type Role = 'owner' | z.infer<typeof role>
export type User = { id: string; name: string }
// via company: added because the person belongs to the project's company, with the role their
// company role implies. Such entries follow company role changes and removals.
export type Member = User & { role: Role; color: number; via?: 'company' }
// A company owns projects and accounts. Each account belongs to one company.
export const companyRole = z.enum(['owner', 'admin', 'member', 'viewer'])
export type CompanyRole = z.infer<typeof companyRole>
export type CompanyView = {
  company: { id: string; name: string }
  role: CompanyRole
  members: { id: string; name: string; email: string; role: CompanyRole; joined: number }[]
  invites: { id: string; email: string; role: CompanyRole; expires: number; by: string }[]
}
export type Invitation = { id: string; role: 'editor' | 'viewer'; expires: number }
export type Listing = { id: string; name: string; updated: number; role: Role; count: number }
