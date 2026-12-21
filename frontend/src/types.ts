import type { CompanyRole, User } from '@rally/shared'

// The signed-in person, as GET /api/me returns it.
export type Session = {
  user: User
  email?: string
  company?: { id: string; name: string; role: CompanyRole } | null
  shell: string
  local?: boolean
  workspaces?: boolean
}
