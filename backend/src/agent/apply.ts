import {
  ensure,
  isWorkspaceProject,
  Problem,
  reconcile,
  type Reply,
  type Post,
  type Resolution,
  type User,
} from '@rally/shared'
import type { Room } from '../services/room.ts'
import { fingerprint, type Check } from './compile.ts'
import { firstError } from './heuristics.ts'
import { materialize } from './tree.ts'

// Called OUTSIDE the room queue. Re-read the proposal, roles and revision after every await
// outside the queue. A concurrent rejection must win over an in-flight compiler result.
export async function applyChecked(
  r: Room,
  load: () => Promise<Post>,
  check: Check,
  reviewer?: User,
  resolution?: Resolution,
): Promise<Reply> {
  let verified: string | undefined
  for (let i = 0; i < 3; i++) {
    const step = await r.run(async () => {
      const post = await load()
      ensure(!post.partial || reviewer, 'Partial drafts require manual review.')
      if (reviewer) r.check(reviewer, 'editor')
      r.check(post.actor, 'editor')
      ensure(post.changes?.length, 'No changes to apply.')
      const revision = r.data.revision
      if (resolution)
        ensure(resolution.revision === revision, 'Files changed again. Review the latest versions.', 409)
      const current = r.sources()
      const { ready, conflicts } = reconcile(current, post.changes, resolution)
      if (conflicts.length) {
        await r.put({ ...post, status: 'conflict', reviewer: undefined })
        return { reply: { conflicts, revision } }
      }
      const candidate = [...materialize(current, [...ready]).values()]
      const hash = fingerprint(candidate)
      if (ready.length && post.compiled !== hash && verified !== hash) {
        if (i < 2)
          return {
            candidate,
            hash,
            changed: ready.flatMap((c) => (c.after && !c.after.folder ? [c.after.path] : [])),
          }
        if (reviewer) ensure(false, 'Project still changing. Review again.', 409)
        await r.put({
          ...post,
          status: 'review',
          activity: [...post.activity, 'Project changed during validation. Review before applying.'],
        })
        return { reply: {} }
      }
      const applied: Post = {
        ...post,
        status: 'applied',
        reviewer,
        activity:
          verified && !isWorkspaceProject(candidate)
            ? [...post.activity, 'Merged project compiled successfully']
            : post.activity,
      }
      if (ready.length)
        await r.commit(
          ready,
          { actor: post.actor, reviewer, thread: post.thread, label: post.prompt.slice(0, 90) },
          applied,
        )
      else await r.put(applied)
      return { reply: {} }
    })
    if (step.reply) return step.reply
    const errors = await check(step.candidate!, step.changed)
    if (errors.length)
      throw new Problem(
        (isWorkspaceProject(step.candidate!)
          ? 'The project changed since this was checked, and together they fail: ' +
            firstError(errors[0])
          : 'Merged project failed compilation.') + ' Request a revision before applying.',
        409,
      )
    verified = step.hash
  }
  throw Error('Validation interrupted')
}
