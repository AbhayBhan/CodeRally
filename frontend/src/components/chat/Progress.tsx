import { useEffect, useState } from 'react'
import type { Post } from '@rally/shared'
import { duration } from '../../utils/format'

// What a running task is doing right now. Between model calls the last activity line tells.
function doing({ progress, reply, activity }: Post) {
  if (progress?.phase === 'writing') return 'Writing ' + progress.path
  if (progress?.phase === 'starting') return 'Starting the app'
  if (progress?.phase === 'looking') return 'Looking at the running app'
  if (progress) return reply ? 'Replying' : 'Thinking'
  const last = activity.at(-1) ?? ''
  if (/^(Checking|Compiling)/.test(last)) return 'Checking the draft'
  if (last.startsWith('Running')) return 'Running a command'
  if (/^(Waiting|Pausing|Model rate limited)/.test(last)) return 'Waiting for the model'
  return 'Working'
}

// Shows that a task is alive during long steps: what it is doing and for how long.
export function Progress({ post }: { post: Post }) {
  const label = doing(post)
  return (
    <div className="progress">
      <span className="pulse" />
      <span role="status">{label}</span>
      <Timer key={label + (post.calls ?? 0) + post.activity.length} />
    </div>
  )
}

// Counts from when this step appeared here, so it does not depend on the server's clock.
function Timer() {
  const [start] = useState(Date.now)
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setSeconds(Math.round((Date.now() - start) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [start])
  return seconds >= 2 ? <small aria-hidden>{duration(seconds)}</small> : null
}
