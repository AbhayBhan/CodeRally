import type { Member, User } from '@rally/shared'
import { color } from '../../utils/colors'

// A person's initials in their color.
export function Avatar({ user }: { user: User | Member }) {
  return (
    <span className="avatar" style={color('color' in user ? user.color : 0)}>
      {user.name
        .split(/\s+/)
        .slice(0, 2)
        .map((s) => s[0])
        .join('')
        .toUpperCase()}
    </span>
  )
}
