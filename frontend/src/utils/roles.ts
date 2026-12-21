import type { CompanyRole } from '@rally/shared'

// The company roles a manager can assign, with what each may do.
export const roles: { value: CompanyRole; label: string; detail: string }[] = [
  { value: 'admin', label: 'Admin', detail: 'Edits every project and manages people' },
  { value: 'member', label: 'Member', detail: 'Edits every project' },
  { value: 'viewer', label: 'Viewer', detail: 'Views every project' },
]
export const label = (role: CompanyRole) =>
  role === 'owner' ? 'Owner' : roles.find((r) => r.value === role)!.label
