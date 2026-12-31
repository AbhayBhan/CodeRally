import { ensure, Problem, type Change } from '@rally/shared'
import type { z } from 'zod'
import { logFault } from '../budget.ts'
import type { reviewSchema } from '../build-plan.ts'
import { fingerprint } from '../compile.ts'
import { firstError } from '../heuristics.ts'
import { brokenReply } from '../replies.ts'
import { errorText } from '../test-output.ts'
import type { Draft } from '../tools.ts'
import type { Task } from './task.ts'
import type { Result } from './types.ts'

const marks: Record<string, string> = {
  done: '✓',
  partly: '◐',
  missing: '✗',
  'not possible': '⊘',
}

// What the task ends with, and what the reply to the team says about it.
export class Outcome {
  suggestion: string | undefined
  progressNote = ''
  // The model's note on a finish with edits: what changed and what it left out.
  finishNote = ''
  // How often a finish said that work remains.
  unfinished = 0
  // The draft when the model last called it done and it passed its checks. If work after that ends
  // without passing them, this one is offered instead.
  passed: Draft | undefined
  // The latest review of the draft against the request, and the version it looked at.
  verdict: z.infer<typeof reviewSchema>['items'] | undefined
  reviewed = -1
  // Items worked on after the review, which looked at the draft before that.
  redone = new Set<string>()
  constructor(private readonly task: Task) {}
  // Keep what the model says about its finished work, unless it is unreadable.
  noteFinish(message: string) {
    if (message.trim() && !brokenReply(message)) this.finishNote = message.trim().slice(0, 600)
  }
  // Check the draft and offer it. reason is set when the task ended before it was finished.
  async proposal(reason?: string): Promise<Result> {
    const { task } = this
    task.o.guard()
    ensure(task.draft.changes.length, reason ?? 'The agent proposed no changes.')
    if (reason) task.o.activity(reason + ' Checking the unfinished draft.')
    await task.checks.compile()
    if (reason && task.checks.errors.length) return this.stopped(reason)
    ensure(!task.checks.errors.length, 'Unfinished draft failed compilation. No changes applied.')
    // Read them after the check, which can rename files and fix imports.
    return this.offer(task.draft.changes, reason)
  }
  // A draft that passed its checks.
  private offer(changes: Change[], reason?: string): Result {
    const { o, draft, checks, revisions } = this.task
    const paths = changes.map((c) => '`' + (c.after ?? c.before)!.path + '`').join(', ')
    const unchanged = revisions.unchangedFiles()
    return {
      kind: reason ? 'partial' : 'finish',
      changes,
      suggestion: this.suggestion,
      compiled: fingerprint(draft.sources),
      reply:
        (reason
          ? 'Partial draft for ' +
            paths +
            '. The task may be incomplete: review and apply this part, or press Continue to finish it.'
          : 'Prepared changes to ' + paths + '.') +
        // A review replaces the model's own account, which can overstate the work.
        (this.verdict ? '' : this.finishNote ? ' ' + this.finishNote : '') +
        (unchanged.length
          ? ` **Not changed, although the request names them:** ${unchanged
              .map((path) => '`' + path + '`')
              .join(', ')}.`
          : '') +
        (o.verify === false
          ? ' Not compiled or run. Press Run to check the result.'
          : o.verifyCommand
            ? checks.lastCheck
              ? ' `' + checks.lastCheck + '` passed in a private copy.'
              : ' Not checked: the project has no typecheck, test or build script.'
            : ' The draft compiled successfully. Browser behavior and TypeScript types were not checked.') +
        this.checklist(),
    }
  }
  // The review as a Markdown list. Work done after it is said to be unreviewed, never ticked.
  private checklist() {
    if (!this.verdict) return ''
    return (
      '\n\n**Checked against your request** (from the code only)\n' +
      this.verdict
        .map((i) => {
          if (this.redone.has(i.item) && this.task.draft.version !== this.reviewed)
            return `- ↻ ${i.item} — worked on after the review, not reviewed again`
          // Code cannot show that something looks or feels right, so it gets no tick.
          if (i.status === 'done' && i.visual) return `- ○ ${i.item} — in the code, not tried out`
          return '- ' + (marks[i.status] ?? '•') + ' ' + i.item + (i.note ? ' — ' + i.note : '')
        })
        .join('\n')
    )
  }
  // A stopped task keeps its draft for Continue. It is not offered for review: it may not work yet.
  private stopped(reason: string): Result {
    const { task } = this
    const { checks } = task
    if (this.passed) {
      const dropped = this.passed.version !== task.draft.version
      task.draft = this.passed
      checks.errors = []
      checks.checked = task.draft.version
      return {
        ...this.offer(task.draft.changes, reason),
        stopReason:
          reason +
          (dropped
            ? ' Kept the last version that passed its checks and left out the unfinished edits after it.'
            : ''),
      }
    }
    const { changes } = task.draft
    const paths = changes.map((c) => '`' + (c.after ?? c.before)!.path + '`')
    const current = checks.checked === task.draft.version
    const failure = current && checks.errors.length ? checks.errors[0] : undefined
    const remainingErrors = failure ? firstError(failure) : undefined
    return {
      kind: 'stopped',
      changes,
      suggestion: this.suggestion,
      stopReason: reason,
      remainingErrors,
      checkOutput: failure && errorText(checks.errors),
      reply:
        'Stopped before finishing: ' +
        reason.replace(/[.\s]+$/, '') +
        '. The unfinished draft changes ' +
        paths.join(', ') +
        (remainingErrors
          ? ' and does not pass checks yet: ' +
            remainingErrors +
            (checks.errors.length > 1 ? ` (and ${checks.errors.length - 1} more)` : '') +
            '.'
          : current
            ? ' and passes checks, but the task is incomplete.'
            : ' and was not checked.') +
        (this.progressNote ? ' Last progress: ' + this.progressNote.slice(0, 300) : '') +
        ' Press Continue or say "continue" to pick up from this draft.',
    }
  }
  // Keep the draft whenever a task stops early, so the user can continue from it. A cancellation
  // or a read-only task keeps nothing.
  rescue(e: unknown): Result {
    const { o, draft } = this.task
    const timedOut = !!o.timedOut?.()
    if (o.plan || !draft.changes.length || o.cancelled?.()) throw e
    if (!timedOut && !(e instanceof Problem)) logFault(e)
    return this.stopped(
      timedOut
        ? 'The task reached its time limit.'
        : e instanceof Problem
          ? e.message
          : 'Rally hit an unexpected error.',
    )
  }
}
