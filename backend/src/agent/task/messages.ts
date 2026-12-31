import { callHints } from '../declarations.ts'
import { importedFiles } from '../heuristics.ts'
import { packageNotes } from '../packages.ts'
import { listErrors } from '../test-output.ts'
import { errorView, outlined, viewOf, type Range } from '../view.ts'
import type { Task } from './task.ts'
import type { Turn } from './turn.ts'

// Tokens of code around the errors that a repair may hold.
const repairFiles = 14_000
// With fewer tokens left than this, the task is told to finish with what matters most.
const nearlySpent = 45_000

const notes = (task: Task) => packageNotes(task.textOf('package.json'))
const some = <T>(list: T[]) => (list.length ? list : undefined)
const textsOf = (task: Task, paths: string[]) =>
  task.draft.sources.filter((f) => paths.includes(f.path)).map(({ path, text }) => ({ path, text }))
// What was wrong with the last reply to this kind of call.
const problemOf = ({ calls }: Task) => calls.groupError ?? calls.replyProblem

// Everything the model gets to see in this step. Nothing is carried over from earlier messages.
export function messageFor(task: Task, turn: Turn) {
  const { stage } = turn
  if (!stage) return stepMessage(task, turn)
  if (stage.type === 'repair') return repairMessage(task)
  if (stage.type === 'mend') return mendMessage(task, stage.paths)
  if (stage.type === 'rewrite') return rewriteMessage(task, stage.paths)
  if (stage.type === 'revise') return reviseMessage(task, stage.paths)
  const files = stage.type === 'files'
  return {
    ...(files ? { ...task.build!.context(task.draft.sources), packageNotes: notes(task) } : {}),
    projectGuidance: task.o.context.projectGuidance,
    request: task.brief,
    batchTargetTokens: files ? turn.target : undefined,
    correction: problemOf(task),
  }
}

// The message for a step: the project text it needs, the request and where the task stands.
function stepMessage(task: Task, turn: Turn) {
  const { o, draft, checks, log, calls } = task
  const hints = checks.failing ? checks.hintsFor(checks.errors) : []
  return {
    ...task.files.look(),
    paths: draft.paths,
    earlier: o.context.earlier,
    recent: o.context.recent,
    ...contextOf(task),
    readOnlyPaths: o.plan ? undefined : some(draft.readOnlyPaths),
    focus: some(task.focus),
    log: some(log.journal),
    staged: o.plan ? undefined : draft.changes.map((c) => (c.after ?? c.before)!.path),
    results: some(log.results),
    omitted: log.omitted
      ? log.omitted + ' results did not fit in this message. Request fewer files at once.'
      : undefined,
    diagnostics: checks.failing ? listErrors(checks.errors, 6000, draft.sources) : undefined,
    hints: some(hints),
    finding: task.help.finding,
    secondOpinion: task.help.opinion,
    correction: task.correction,
    nextStep: nextStep(task),
    packageNotes: o.plan ? undefined : notes(task),
    batchTargetTokens: calls.overflows || task.largeBuild ? turn.target : undefined,
    outputCorrection: calls.overflows
      ? 'Your last response exceeded the output limit and was discarded. None of its tools ran. Send fewer files in this step and the rest in later steps.'
      : calls.cutShort
        ? `Your last response ${calls.cutShort}. Its complete actions ran, as log says, and the one being written was lost. Send that one and the rest now, in smaller steps.`
        : undefined,
    replyProblem: calls.replyProblem,
    callsLeft: turn.callsLeft,
    toolsLeft: task.remaining,
  }
}
// The first request also carries the logs of the running app. read_logs returns them again.
function contextOf({ o, stepNumber }: Task) {
  const { app, resume, suspects, ...rest } = o.context
  return {
    ...(stepNumber <= 1 ? { app } : {}),
    ...rest,
    // Its log is part of this task's own.
    resume: resume && { ...resume, log: undefined },
  }
}
// A push in the right direction when the last steps led nowhere.
function nextStep({ o, reading, help }: Task) {
  const circle = help.circle()
  if (circle) return circle
  if (!o.plan && (o.tokensLeft?.() ?? Infinity) < nearlySpent)
    return 'This task is almost out of tokens. Return finish now with the edits that matter most, and name in message what is left out.'
  if (reading.stalled)
    return o.plan
      ? 'You repeated earlier steps. Use what they returned to deliver the plan or ask a necessary question.'
      : 'You repeated earlier steps. Use what they returned. Submit the actual edits with finish or request only new information.'
  if (reading.idle >= 2 || reading.reread)
    return (
      'Every file you asked for is already in this message. ' +
      (o.plan ? 'Deliver the plan now.' : 'Make the edits now.')
    )
  if (reading.looks >= 3 && !o.plan)
    return (
      'Your last ' +
      reading.looks +
      ' steps only read or searched. If you have what you need, act now: make the edit, answer the question, or return finish if the staged work is complete.'
    )
}

// Files the request names, a group at a time, with outlines of what is around them.
function reviseMessage(task: Task, paths: string[]) {
  const { draft, revisions } = task
  const { sources } = draft
  const files = textsOf(task, paths)
  const near = new Set([
    ...revisions.waiting,
    ...draft.changes.flatMap((c) => c.after?.path ?? []),
    ...paths.flatMap((path) => importedFiles(sources, path)),
    ...sources.flatMap((f) =>
      importedFiles(sources, f.path).some((path) => paths.includes(path)) ? [f.path] : [],
    ),
  ])
  const outline = sources
    .filter((f) => near.has(f.path) && !paths.includes(f.path))
    .flatMap((f) => outlined(f))
  task.files.know({ files, outline })
  return {
    files,
    outline,
    projectGuidance: task.o.context.projectGuidance,
    request: task.brief,
    packageNotes: notes(task),
    done: draft.changes.map((c) => (c.after ?? c.before)!.path),
    later: revisions.waiting.filter((path) => !paths.includes(path)),
    currentGroup: paths,
    missing: revisions.missing,
    correction: problemOf(task),
  }
}

// Files to write again as a whole, with their errors and those of the files that use them.
function rewriteMessage(task: Task, paths: string[]) {
  const { draft, checks, build } = task
  const { sources } = draft
  const files = textsOf(task, paths)
  const used = new Set(paths.flatMap((path) => importedFiles(sources, path)))
  const outline = sources
    .filter((f) => used.has(f.path) && !paths.includes(f.path))
    .flatMap((f) => outlined(f))
  task.files.know({ files, outline })
  // Errors in the files that use these say what those expect from them.
  const callers = checks.errors.filter(
    (e) =>
      e.path &&
      !paths.includes(checks.blamed(e)!) &&
      importedFiles(sources, e.path).some((path) => paths.includes(path)),
  )
  const own = checks.errors.filter((e) => paths.includes(checks.blamed(e)!))
  return {
    files,
    outline,
    contract: build?.outline?.contract,
    plan: build?.outline?.files
      .filter((f) => paths.includes(f.path))
      .map(({ path, purpose, exports }) => ({ path, purpose, exports })),
    errors: listErrors(own, 6000, sources),
    errorsInCallers: callers.length ? listErrors(callers, 2500, sources) : undefined,
    hints: some(checks.hintsFor(own)),
    packageNotes: notes(task),
    currentGroup: paths,
    correction: problemOf(task),
  }
}

// The errors, the code around them and the outlines of the files that code uses. Nothing else.
function repairMessage(task: Task) {
  const { draft, checks } = task
  const { sources } = draft
  const { errors, survived } = checks
  const open = errorView(sources, errors, new Set(survived.length ? checks.errorPaths() : []))
  for (const path of checks.errorPaths()) if (!open.has(path)) open.set(path, true)
  // A call that does not match its function may be wrong at either end, so show both.
  for (const { path, line } of callHints(errors, sources))
    if (open.get(path) !== true)
      open.set(path, [...((open.get(path) as Range[] | undefined) ?? []), [line - 1, line + 5]])
  const view = viewOf(sources, {
    open,
    focus: [],
    request: '',
    budget: task.fileRoom(repairFiles),
    only: true,
  })
  const { files } = view
  const shown = new Set(files.map((f) => f.path))
  const used = new Set([...shown].flatMap((path) => importedFiles(sources, path)))
  for (const f of sources)
    if (importedFiles(sources, f.path).some((path) => shown.has(path))) used.add(f.path)
  const outline = sources
    .filter((f) => used.has(f.path) && !files.some((s) => s.path === f.path && !s.lines))
    .flatMap((f) => outlined(f))
  task.files.know({ files, outline: [...view.outline, ...outline] })
  const visible = errors.filter((e) => shown.has(e.path!))
  return {
    files,
    outline,
    errors: listErrors(visible, 6000, sources),
    later:
      visible.length < errors.length
        ? errors.length - visible.length + ' errors in other files come after these.'
        : undefined,
    hints: some(checks.hintsFor(errors)),
    packageNotes: notes(task),
    failedBefore: survived.length
      ? { survived: survived.slice(0, 5), tried: lastRepairs(task) }
      : undefined,
    secondOpinion: task.help.opinion,
    correction: problemOf(task),
  }
}

// Whole files to find a cause in, with outlines of the rest.
function mendMessage(task: Task, paths: string[]) {
  const { o, draft, checks, mustEdit } = task
  const files = paths.map((path) => ({ path, text: task.textOf(path)! }))
  const outline = draft.sources
    .filter((f) => /\.(?:[cm]?[jt]sx?|html)$/.test(f.path) && !f.folder && !paths.includes(f.path))
    .slice(0, 40)
    .flatMap((f) => outlined(f))
  task.files.know({ files, outline })
  return {
    files,
    outline,
    projectGuidance: o.context.projectGuidance,
    request: mustEdit ? task.brief : 'The project does not pass its checks. Small repairs did not help.',
    facts: mustEdit ? o.context.errors : undefined,
    errors: checks.errors.length ? listErrors(checks.errors, 6000, draft.sources) : undefined,
    hints: some(checks.hintsFor(checks.errors)),
    packageNotes: notes(task),
    failedBefore: checks.failing ? lastRepairs(task) : undefined,
    correction: problemOf(task),
  }
}
const lastRepairs = ({ log }: Task) => log.journal.filter((l) => l.startsWith('Repair')).slice(-3)
