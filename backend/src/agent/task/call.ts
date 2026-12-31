import { BadReply, BudgetLimit, OutputLimit } from '../budget.ts'
import type { Stage } from '../build-plan.ts'
import { messageFor } from './messages.ts'
import type { Task } from './task.ts'
import { again, type Next, type Turn } from './turn.ts'
import type { Spent } from './types.ts'

// How the last calls to the model went, for the ones that follow.
export class Calls {
  // What the last call cost, until it is recorded with its step.
  spent: Spent | undefined
  // Consecutive responses cut off at the output limit. Each retry asks for a smaller batch.
  overflows = 0
  // Set when only the first part of the last reply could be used: what was wrong with the rest.
  cutShort: 'was cut off' | 'was not valid JSON to its end' | undefined
  // What went wrong with the last call of a stage, such as a file group.
  groupError: string | undefined
  // What was wrong with the last reply, which could not be used.
  replyProblem: string | undefined
  // Consecutive replies like that.
  private unusable = 0
  constructor(private readonly task: Task) {}
  // Ask again after a reply that could not be used, at most twice in a row. Nothing in it ran, so
  // the draft and the results it was answering stay as they were.
  askAgain(detail: string, callsLeft: number) {
    this.task.log.record({ note: 'Unusable reply: ' + detail, tokens: this.spent })
    if (this.unusable >= 2 || callsLeft === 1) return false
    this.unusable++
    this.cutShort = undefined
    this.replyProblem = `Your last reply could not be used: ${detail}. Nothing in it ran. Send one valid step now.`
    this.task.o.activity('The reply could not be used. Asking again.')
    return true
  }
  // The last reply could be used.
  usable() {
    this.unusable = 0
    this.replyProblem = undefined
  }
}

// Send the step to the model. A reply that was cut off or unreadable is used as far as it goes.
export async function send(task: Task, turn: Turn): Promise<Next> {
  const { o, calls, reading } = task
  const input = JSON.stringify(messageFor(task, turn))
  calls.spent = undefined
  try {
    turn.response =
      task.repairs.startsTwice() ??
      (await o.call(input, {
        final: turn.final,
        stage: turn.stage,
        // It asked again for files that it was already shown, or has only looked for a long time.
        act: !o.plan && (reading.reread || reading.stalled || reading.looks >= 5),
        used: (tokens) => (calls.spent = tokens),
      }))
    calls.overflows = 0
    calls.cutShort = undefined
  } catch (error) {
    const next = await recover(task, turn, error)
    if (next) return next
  }
  o.guard()
}

// Go on after a call that failed, or throw its error again when nothing helps.
async function recover(task: Task, turn: Turn, error: unknown): Promise<Next> {
  const { o, calls, outcome } = task
  const kept =
    (error instanceof OutputLimit || error instanceof BadReply) && !o.plan
      ? usable(error.kept, turn.stage)
      : undefined
  if (kept) {
    const { stage } = turn
    o.guard()
    calls.overflows = 0
    turn.response = kept.response
    if (stage?.type === 'files') task.build!.split(kept.paths)
    if (stage && kept.paths) turn.stage = { type: stage.type, paths: kept.paths } as Stage
    const cutOff = error instanceof OutputLimit
    const goesOn = !stage && (kept.response as { kind?: string }).kind === 'continue'
    calls.cutShort = !goesOn ? undefined : cutOff ? 'was cut off' : 'was not valid JSON to its end'
    o.activity(
      (cutOff ? 'The reply was cut off.' : 'Part of the reply was unreadable.') +
        ` Keeping the ${kept.what} it finished.`,
    )
    return
  }
  if (error instanceof OutputLimit && !o.plan) {
    o.guard()
    if (askForLess(task, turn)) return again
    if (task.draft.changes.length) return await outcome.proposal(error.message)
  }
  if (error instanceof BadReply) {
    o.guard()
    if (calls.askAgain(error.detail, turn.callsLeft)) return again
    if (task.draft.changes.length) return await outcome.proposal(error.message)
  }
  if (error instanceof BudgetLimit && task.draft.changes.length)
    return await outcome.proposal(error.message)
  throw error
}

// The reply did not fit. Ask for a smaller part of the work, or for edits instead of whole files.
function askForLess(task: Task, turn: Turn) {
  const { o, calls, repairs, revisions } = task
  const { stage, callsLeft } = turn
  task.log.record({ stage: stage?.type, note: 'Reply cut off at the output limit', tokens: calls.spent })
  if (stage?.type === 'files' && callsLeft > 1 && task.build!.split()) {
    o.activity('Model output limit reached. Splitting this file group in two.')
    return true
  }
  // Asking for the same file or fix again gets the same reply. Edits need far less of it.
  const alone = !!stage && 'paths' in stage && stage.paths.length === 1
  if (callsLeft > 1 && stage && (turn.fixing || stage.type === 'revise') && (alone || calls.overflows)) {
    calls.overflows = 0
    calls.groupError = undefined
    if (stage.type === 'revise') {
      const { paths } = stage
      revisions.done(paths)
      revisions.tooLong.push(...paths)
      // After a review the files are changed already, and what it found missing still counts.
      if (!revisions.waiting.length && !revisions.editTooLong() && revisions.missing) {
        task.correction = revisions.missing
        for (const path of paths) task.files.inspect(path, true)
      }
    } else repairs.missed(stage)
    o.activity('Too long for one reply. Changing it with edits instead.')
    return true
  }
  if (calls.overflows < 2 && turn.more) {
    calls.overflows++
    calls.groupError = 'The output was cut off. Write significantly shorter code for this group.'
    o.activity('Model output limit reached. Retrying with a smaller batch.')
    return true
  }
  return false
}

// What can still be used of a reply that was cut off: whole files of a group or rewrite, whole edits
// of a repair, or whole tools of a step.
function usable(parts: Record<string, unknown> | undefined, stage?: Stage) {
  if (!parts || stage?.type === 'outline') return
  if (stage?.type === 'files' || stage?.type === 'rewrite' || stage?.type === 'revise') {
    const files = (parts.files ?? {}) as Record<string, unknown>
    const paths = stage.paths.filter((p) => typeof files[p] === 'string' && files[p].trim())
    if (!paths.length) return
    return {
      paths,
      response: { files: Object.fromEntries(paths.map((p) => [p, files[p]])) },
      what: paths.length === 1 ? 'file' : paths.length + ' files',
    }
  }
  const list = stage ? parts.edits : parts.tools
  if (!Array.isArray(list) || !list.length) return
  const what = (n: number, one: string) => (n === 1 ? one : `${n} ${one}s`)
  if (stage)
    return {
      response:
        stage.type === 'mend'
          ? { cause: String(parts.cause ?? ''), see: [], edits: list }
          : { edits: list },
      what: what(list.length, 'edit'),
    }
  if (!['continue', 'finish'].includes(String(parts.kind))) return
  return { response: parts, what: what(list.length, 'action') }
}
