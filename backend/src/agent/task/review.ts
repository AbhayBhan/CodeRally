import { lineChanges } from '@rally/shared'
import { BadReply, BudgetLimit, OutputLimit } from '../budget.ts'
import { reviewSchema } from '../build-plan.ts'
import { lockfile } from '../view.ts'
import type { Task } from './task.ts'

// How many lines the draft changes, without lockfiles.
export function changedLines(task: Task) {
  return task.draft.changes.reduce((n, { before, after }) => {
    if (lockfile.test((after ?? before)!.path)) return n
    const { removed, added } = lineChanges(before?.text ?? '', after?.text ?? '')
    return n + Math.max(removed.length, added.length)
  }, 0)
}

// The reviewer sees the request and the actual changes, never the model's own account of them. A new
// file is sent once, an edited one only as its changed lines, without indentation.
export async function review(task: Task) {
  const { o, draft, checks, log } = task
  o.activity('Reviewing the draft against the request')
  let room = 44_000
  // Files the reviewer sees only in part or not at all, so it does not call their content missing.
  const notShown = new Set<string>()
  const files = draft.changes.flatMap(({ before, after }) => {
    const file = (after ?? before)!
    if (file.folder || lockfile.test(file.path)) return []
    if (room <= 0) {
      notShown.add(file.path)
      return []
    }
    const cut = (lines: string[], n: number, sign = '') => {
      const whole = lines
        .filter((l) => l.trim())
        .map((l) => sign + l.trim())
        .join('\n')
      const text = whole.slice(0, Math.min(n, room))
      if (text.length < whole.length && sign !== '-') notShown.add(file.path)
      room -= text.length
      return text
    }
    if (!before) return [{ path: file.path, lines: 'new', text: cut(after!.text.split('\n'), 12_000) }]
    if (!after) return [{ path: file.path, lines: 'deleted', text: '' }]
    const { removed, added } = lineChanges(before.text, after.text)
    const text = cut(removed, 1500, '-') + '\n' + cut(added, 9000, '+')
    return [{ path: file.path, lines: 'changed', text }]
  })
  try {
    const response = await o.call(
      JSON.stringify({
        files,
        request: task.brief,
        notShown: notShown.size ? [...notShown] : undefined,
        checks: checks.lastCheck
          ? checks.lastCheck + ' passed'
          : checks.checked === draft.version
            ? 'passed'
            : 'not run',
      }),
      {
        final: false,
        stage: { type: 'review' },
        used: (tokens) => log.record({ stage: 'review', tokens }),
      },
    )
    o.guard()
    const parsed = reviewSchema.safeParse(response)
    return parsed.success && parsed.data.items.length ? parsed.data.items : undefined
  } catch (e) {
    // A review is a safeguard; running out of budget for it never fails the task.
    if (e instanceof BudgetLimit || e instanceof OutputLimit || e instanceof BadReply) return undefined
    throw e
  }
}
