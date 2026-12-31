import { entry, Problem } from '@rally/shared'
import {
  mendParts,
  repairTools,
  reviseTools,
  rewriteTools,
  type BuildPlan,
  type Stage,
} from '../build-plan.ts'
import { drawsItself, withoutStrictMode } from '../heuristics.ts'
import type { Task } from './task.ts'
import { again, type Next, type Turn } from './turn.ts'

// Steps that leave a failing draft unchanged before Rally takes a fresh look at the error, and before
// it stops because that did not help either.
const circling = 3
const stuckSteps = 7

// Decide what the next call is for. Planned files and repairs are small calls of their own, which never
// carry the conversation. Everything else is an ordinary step with every tool.
export async function chooseCall(task: Task, turn: Turn): Promise<Next> {
  const { o, checks, repairs, help, reading } = task
  checks.countStuck()
  // More steps would only cost more. The reply says what was seen and what the cause may be.
  if (task.mustEdit && !repairs.mends && !task.draft.changes.length)
    return {
      kind: 'blocked',
      stopReason: 'Rally did not find a fix for what it saw in the running app.',
      reply:
        '**No files changed.** Rally did not find a fix for what it saw in the running app.' +
        (repairs.guess ? ' Its best guess: ' + repairs.guess.slice(0, 400) : ''),
    }
  if (checks.failing && !o.plan) {
    if (checks.stuck >= stuckSteps)
      return await task.outcome.proposal(
        'Rally kept looking at the same error without changing the draft.',
      )
    if (
      help.looked !== task.draft.version &&
      (checks.survived.length || checks.stuck >= circling || reading.stalled)
    )
      await help.freshLook()
  }
  const share = [task.build?.stage ? 0.7 : 0.5, 0.28, 0.14][task.calls.overflows] ?? 0.14
  turn.target = Math.max(1, Math.floor(task.replyTokens * share))
  turn.stage = stageFor(task, turn)
  if (turn.stage) o.activity(describe(task, turn.stage))
  if (turn.stage?.type === 'files') task.draft.know(turn.stage.paths)
}

function stageFor(task: Task, turn: Turn): Stage | undefined {
  const { checks, repairs, revisions } = task
  if (task.build?.stage) return task.build.stage
  if (turn.final) return
  if (repairs.mends && (checks.failing || (task.mustEdit && !task.draft.changes.length)))
    return { type: 'mend', paths: repairs.mendPaths() }
  if (revisions.waiting.length) return { type: 'revise', paths: revisions.next() }
  const rewrite = repairs.rewritable()
  if (rewrite.length) return { type: 'rewrite', paths: rewrite }
  if (repairs.repairable()) return { type: 'repair', paths: checks.errorPaths().slice(0, 40) }
}

function describe({ checks, build }: Task, stage: Stage) {
  const errors = `${checks.errors.length} ${checks.errors.length === 1 ? 'error' : 'errors'}`
  if (stage.type === 'outline') return 'Planning file groups'
  const paths = stage.paths.join(', ')
  if (stage.type === 'repair') return 'Repairing ' + errors
  if (stage.type === 'mend') return 'Looking for the cause in ' + (paths || 'the project')
  if (stage.type === 'rewrite') return `Rewriting ${paths} · ${errors} left`
  if (stage.type === 'revise') return 'Changing ' + paths
  return `Building group ${build!.index + 1} of ${build!.outline!.groups.length} · ${paths}`
}

// Turn the reply to such a call into an ordinary step, so that its edits run like any others.
export async function readStage(task: Task, turn: Turn): Promise<Next> {
  const { stage } = turn
  if (!stage) return
  try {
    if (stage.type === 'outline' && task.build) return await acceptOutline(task, task.build, turn)
    if (stage.type === 'mend' && !acceptCause(task, turn, stage.paths)) return again
    const tools = toolsOf(task, turn, stage)
    turn.response = {
      kind: finishes(task, stage) ? 'finish' : 'continue',
      tools,
      message: '',
      suggestion: '',
    }
  } catch (e) {
    if (!(e instanceof Problem)) throw e
    return await unusable(task, turn, stage, e)
  }
}

function toolsOf(task: Task, { response }: Turn, stage: Stage) {
  const { sources } = task.draft
  if (stage.type === 'repair') return repairTools(response)
  if (stage.type === 'mend') return repairTools({ edits: mendParts(response).edits })
  if (stage.type === 'rewrite') return rewriteTools(response, stage.paths)
  if (stage.type === 'revise') return reviseTools(response, stage.paths, sources)
  return task.build!.tools(response, sources)
}

// Whether the work is done after this stage.
function finishes(task: Task, stage: Stage) {
  // A repair ends the task only when the model had already called the draft complete.
  if (stage.type === 'repair' || stage.type === 'rewrite' || stage.type === 'mend')
    return task.claimed || task.mustEdit
  if (stage.type === 'revise') return task.revisions.waiting.every((path) => stage.paths.includes(path))
  return task.build!.index + 1 === task.build!.outline!.groups.length
}

// The plan of a large build: its files in groups, and the packages they need.
async function acceptOutline(task: Task, build: BuildPlan, turn: Turn): Promise<Next> {
  const { o, calls, log } = task
  const names = build.acceptPlan(turn.response)
  log.record({ stage: 'outline', tokens: calls.spent })
  for (const name of names)
    try {
      const { dependency } = await task.workspace.addPackage(name)
      build.packages.push(dependency)
      o.activity('Added package ' + dependency)
    } catch (e) {
      if (!(e instanceof Problem)) throw e
      o.activity('Skipped package ' + name + ' · ' + e.message)
    }
  // Nobody but the server changes the entry of a planned app.
  const start = task.textOf(entry)
  const single = start && withoutStrictMode(start)
  if (single && build.packages.some((name) => drawsItself.test(name))) {
    task.draft.amend(entry, single)
    o.activity('Removed StrictMode from ' + entry + ', so the scene starts once')
  }
  const { files, groups } = build.outline!
  o.activity(
    `Plan · ${files.length} files in ${groups.length} ${groups.length === 1 ? 'group' : 'groups'} · ` +
      files
        .map((f) => f.path.replace('src/', ''))
        .join(', ')
        .slice(0, 500),
  )
  log.jot(
    'Planned ' +
      files.map((f) => f.path).join(', ') +
      (build.packages.length ? ' with ' + build.packages.join(', ') : ''),
  )
  calls.groupError = undefined
  calls.usable()
  return again
}

// The cause of a failure, and the edits for it. False when it named a cause without any edit.
function acceptCause(task: Task, turn: Turn, shown: string[]) {
  const { o, calls, repairs } = task
  repairs.mends--
  const { cause, see, edits } = mendParts(turn.response)
  if (cause.trim()) o.activity('Cause · ' + cause.trim().slice(0, 300))
  calls.usable()
  repairs.guess = cause.trim() || repairs.guess
  if (!edits.length) {
    task.log.record({ stage: 'mend', tokens: calls.spent, note: cause.slice(0, 600) })
    repairs.toShow = see
      .filter((path) => task.draft.paths.includes(path) && !shown.includes(path))
      .slice(0, 4)
    calls.groupError = repairs.toShow.length
      ? undefined
      : 'Your last reply named a cause but held no edits. Return the edits that fix it: ' +
        cause.slice(0, 300)
    return false
  }
  if (task.mustEdit) task.outcome.finishNote = repairs.guess.slice(0, 600)
  calls.groupError = undefined
  return true
}

async function unusable(task: Task, turn: Turn, stage: Stage, e: Problem): Promise<Next> {
  const { o, calls } = task
  task.log.record({ stage: stage.type, note: 'Unusable: ' + e.message, tokens: calls.spent })
  // A repair that cannot be used gives way to a rewrite, or to a normal step with every tool.
  if (turn.fixing) {
    task.repairs.missed(stage)
    o.activity('The repair could not be used. Trying another way.')
    return again
  }
  if (stage.type === 'revise') {
    task.revisions.miss()
    calls.groupError = e.message
    return again
  }
  if (calls.groupError || turn.callsLeft === 1) {
    if (task.draft.changes.length) return await task.outcome.proposal(e.message)
    throw e
  }
  calls.groupError = e.message
  o.activity('Retrying file group · ' + calls.groupError)
  return again
}
