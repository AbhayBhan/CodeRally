import { promisesMore } from '../heuristics.ts'
import { brokenReply } from '../replies.ts'
import { searching } from './reading.ts'
import type { Task } from './task.ts'
import { again, type Batch, type Next, type Turn } from './turn.ts'

// Take stock after the tools: write the log, settle the stage and stop a task that goes nowhere. Goes on
// to finishing only when the model called the work done and nothing was discarded.
export async function takeStock(task: Task, turn: Turn): Promise<Next> {
  const batch = turn.batch!
  noteStep(task, turn, batch)
  decideKind(task, turn, batch)
  await settleStage(task, turn, batch)
  const { reading } = task
  const { tools } = turn
  reading.reread =
    tools.length > 0 && tools.every((t) => t.tool === 'read_file' && batch.seenWhole.has(t.path))
  if (batch.fresh) reading.idle = 0
  else if (tools.length) reading.idle++
  reading.looks = batch.inspection ? reading.looks + 1 : 0
  settleFiles(task, turn, batch)
  if (turn.kind === 'finish' && !batch.discarded) return
  return turn.stage ? again : await keepGoing(task, turn, batch)
}

const readable = (message: string) => !!message.trim() && !brokenReply(message)

// A note may claim edits that were never sent, and later steps believe the log.
function noteStep({ draft, log }: Task, { kind, message, stage }: Turn, { did, wrote }: Batch) {
  const noted = readable(message) ? ' — ' + message.trim().slice(0, 160) : ''
  if (did.length)
    log.jot(
      (stage?.type === 'repair' ? 'Repair: ' : stage?.type === 'rewrite' ? 'Rewrite: ' : '') +
        did.join('; ') +
        (noted && !wrote ? ' (no file changed)' : '') +
        noted,
    )
  else if (kind === 'finish' && !draft.changes.length)
    log.jot('returned finish without any edit, so nothing changed')
}

function decideKind(task: Task, turn: Turn, batch: Batch) {
  const { stage, message } = turn
  if (turn.kind === 'finish' && batch.skippedEdit) turn.kind = 'continue'
  // It asked to see more files, so it is not done with them.
  if (turn.kind === 'finish' && !stage && batch.inspection && batch.fresh && turn.more)
    turn.kind = 'continue'
  // The edits are in and the model says nothing is left. Check them now instead of paying for a
  // step that only says it is finished.
  if (
    turn.kind === 'continue' &&
    batch.wrote &&
    !stage &&
    !batch.discarded &&
    !batch.skippedEdit &&
    turn.next === '' &&
    !promisesMore(message)
  ) {
    turn.kind = 'finish'
    task.outcome.noteFinish(message)
  }
}

// What a repair, a rewrite or a search for the cause means for the next one.
async function settleStage(task: Task, turn: Turn, batch: Batch) {
  const { repairs, checks, calls } = task
  const { stage } = turn
  if (stage?.type !== 'repair' && stage?.type !== 'rewrite' && stage?.type !== 'mend') return
  if (batch.discarded || !batch.wrote) {
    if (stage.type !== 'mend') repairs.missed(stage)
    else
      calls.groupError =
        'Those edits changed nothing: ' +
        String(task.log.results.at(-1)?.error ?? 'the text stayed the same.')
    return
  }
  if (stage.type === 'mend') repairs.mends = 0
  if (stage.type === 'rewrite')
    for (const path of stage.paths) {
      repairs.rewrites.set(path, (repairs.rewrites.get(path) ?? 0) + 1)
      repairs.stubborn.delete(path)
    }
  // A first fix of the running app starts from code that passes its checks, so any slip in it looks
  // worse than no fix. Its errors are repaired instead.
  repairs.undo =
    stage.type === 'mend' && !checks.errors.length
      ? undefined
      : {
          draft: batch.checkpoint,
          errors: [...checks.errors],
          rewrote: stage.type === 'rewrite' ? stage.paths : undefined,
        }
  // Checking is cheap, so find out at once whether the repair worked.
  if (turn.kind === 'continue' || batch.skippedEdit) await checks.compile()
}

// A group of files counts as done unless its edits were discarded.
function settleFiles({ calls, revisions, build, log }: Task, { stage }: Turn, { discarded }: Batch) {
  if (stage?.type !== 'revise' && stage?.type !== 'files') return
  calls.groupError = discarded ? String(log.results.at(-1)?.error) : undefined
  if (stage.type === 'files') {
    if (!discarded) build!.index++
  } else if (discarded) revisions.miss()
  else revisions.done(stage.paths)
}

// The step was one of several. Get help or end the task when they repeat themselves.
async function keepGoing(task: Task, turn: Turn, batch: Batch): Promise<Next> {
  const { o, reading, revisions, outcome } = task
  // It changed some of the files the request names and has more to do, or only looks at them.
  if (
    (batch.wrote || reading.looks >= 2) &&
    !batch.discarded &&
    revisions.distribute(revisions.unchangedFiles(true), batch.wrote ? 2 : 3)
  )
    return again
  // A rolled-back batch contributes only its error, never discarded reads.
  const retained = batch.failureKey ? [batch.failureKey] : [...batch.progress]
  const repeated =
    task.draft.version === batch.checkpoint.version && retained.every((key) => reading.seen.has(key))
  const [first] = turn.tools
  const detail = 'path' in first ? first.tool + ' ' + first.path.slice(0, 180) : first.tool
  const { stalled } = reading
  // Going nowhere is when a second agent helps, and what it found is a reason to go on.
  const helped = (reading.looks >= searching || repeated) && turn.more && (await task.help.lookInto())
  if (!helped && stalled && repeated)
    return await outcome.proposal(
      'The agent repeated prior steps without progress. Last batch began with ' + detail + '.',
    )
  if (!helped && repeated)
    o.activity('Repeated request · ' + detail + ' · Asking the model to use existing results')
  reading.stalled = !helped && repeated
  for (const key of retained) reading.seen.add(key)
  if (!helped && task.remaining === 0) return await outcome.proposal('Tool limit reached.')
  return again
}
