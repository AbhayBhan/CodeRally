import { GridFSBucket } from 'mongodb'
import type { CompanyRole, User, Project, History, Post, Invitation } from '@rally/shared'
import { db } from './client.ts'

type Key = { _id: string }
type Scoped = { project: string }

// Email accounts belong to one company. Their _id is hash('email:' + email).
export type Account = User & {
  email?: string
  password?: string
  company?: string
  companyRole?: CompanyRole
  joined?: number
  // Operator-managed. Exempt accounts still count toward shared usage.
  aiAllowanceExempt?: boolean
}
export type Company = { name: string; owner: string; created: number }
// Single-use company invitations, bound to an email address. Only the hash of the link is kept.
export type CompanyInvite = {
  id: string
  company: string
  email: string
  role: CompanyRole
  by: string
  created: number
  expires: Date
}

export const projects = db.collection<Key & { data: Project; seq: number }>('projects')
export const accounts = db.collection<Key & Account>('accounts')
export const companies = db.collection<Key & Company>('companies')
export const companyInvites = db.collection<Key & CompanyInvite>('companyInvites')
export const sessions = db.collection<Key & { user: string; expires: Date }>('sessions')
export const invites = db.collection<Key & Scoped & { data: Invitation; expires: Date }>('invites')
export const documents = db.collection<Key & Scoped & { snapshot: string; patches: string[] }>(
  'documents',
)
export const posts = db.collection<Key & Scoped & { data: Post }>('posts')
export const history = db.collection<Key & Scoped & { data: History }>('history')
// One encrypted document per project for the Secrets panel. See services/secrets.ts.
export const secrets = db.collection<
  Key & Scoped & { iv: string; tag: string; data: string; updated: number; by: string }
>('secrets')
export const usage = db.collection<Key & { requests: number; tokens: number }>('usage')
// Compiled preview bundles for instant projects.
export const bucket = new GridFSBucket(db)
export const artifacts = db.collection('fs.files')
