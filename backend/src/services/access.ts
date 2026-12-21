import type { CompanyRole, Member, Role, User } from '@rally/shared'

// What a company role means inside each company project.
export function projectRole(role: CompanyRole): Role {
  return role === 'owner' || role === 'admin' ? 'owner' : role === 'member' ? 'editor' : 'viewer'
}
const rank: Record<Role, number> = { viewer: 0, editor: 1, owner: 2 }

// The project's members once this person's company role is applied, or undefined when nothing
// changes. A higher explicit project role, such as the creator's, is kept.
export function admit(members: Member[], user: User, role: CompanyRole | null): Member[] | undefined {
  const current = members.find((m) => m.id === user.id)
  if (role === null) return current ? members.filter((m) => m.id !== user.id) : undefined
  const derived = projectRole(role)
  if (!current) {
    const used = new Set(members.map((m) => m.color))
    let color = 0
    while (used.has(color)) color++
    return [...members, { ...user, role: derived, color, via: 'company' }]
  }
  if (current.via === 'company' ? current.role === derived : rank[current.role] >= rank[derived])
    return undefined
  return members.map((m) => (m.id === user.id ? { ...m, role: derived, via: 'company' } : m))
}
