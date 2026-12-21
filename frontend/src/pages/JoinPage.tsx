import type { ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import type { User } from '@rally/shared'
import { api } from '../services/api'
import { Brand } from '../components/ui/Brand'

// Accepts a single-use project invitation link (/join/<key>).
export default function JoinPage({
  invite,
  user,
  toggle,
  fail,
}: {
  invite: string
  user: User
  toggle: ReactNode
  fail: (message: string) => void
}) {
  return (
    <main className="center">
      <section className="welcome island">
        <Brand />
        <h1>Join your team</h1>
        <p>Accept a single-use project invitation.</p>
        <button
          className="primary"
          onClick={() =>
            api<{ id: string }>('join', { key: invite })
              .then(({ id }) => location.replace('/p/' + id))
              .catch((e) => fail(e.message))
          }
        >
          Join as {user.name}
          <ArrowRight />
        </button>
      </section>
      {toggle}
    </main>
  )
}
