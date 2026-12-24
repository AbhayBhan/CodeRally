import {
  entry,
  bytes,
  ensure,
  Problem,
  lineChanges,
  type Source,
  type Diagnostic,
  type Change,
} from '@rally/shared'
import { brokenReply } from './replies.ts'
import { Draft, stepSchema, type Tool } from './tools.ts'
import { fingerprint, type Check } from './compile.ts'
import {
  BadReply,
  BudgetLimit,
  OutputLimit,
  estimateTokens,
  logFault,
  trimResults,
  type Turn,
} from './budget.ts'
import { Deprecated } from './packages.ts'
import { focusPaths, type TaskContext } from './memory.ts'
import {
  BuildPlan,
  appRequest,
  freshApp,
  repairTools,
  reviewSchema,
  stageSchema,
  type CallStage,
  type Stage,
} from './build-plan.ts'
import type { AskHelper, HelperAnswer } from './helper.ts'
import {
  announcesEdits,
  errorGroups,
  firstError,
  importedFiles,
  importHint,
  promisesMore,
  readsForQuestion,
  requestsFileRead,
  unconnected,
} from './heuristics.ts'

const readTools = new Set<string>(['read_file', 'list_files', 'search_files', 'get_diff', 'read_logs'])
const lockfile = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/

type CommandOutput = {
  exitCode: number | null
  timedOut: boolean
  output: string
  install?: { command: string; exitCode: number | null; output: string }
  files: { path: string; text: string }[]
  deletes: string[]
  seconds: number
}
type CommandObservation = Pick<CommandOutput, 'exitCode' | 'timedOut' | 'output' | 'install'> & {
  command: string
  changed: string[]
  rejected?: string[]
}
type Result = {
  // stopped: the task ended on a limit or failed check with an unfinished draft to continue from.
  kind: 'answer' | 'plan' | 'ask' | 'finish' | 'partial' | 'stopped' | 'blocked'
  reply: string
  suggestion?: string
  changes?: Change[]
  compiled?: string
  stopReason?: string
  remainingErrors?: string
  // The full failing check output of a stopped draft.
  checkOutput?: string
}
// One step of a task's working log, kept for later turns of the conversation.
export type Step = { note?: string; tools?: string[]; saw?: unknown[]; check?: string }
// A task's log stays under this many characters; the oldest steps go first.
const stepLogChars = 150_000
// One tool result sent to the model, in characters of JSON. Longer results are cut.
const resultChars = 60_000
// A task's conversation above this many tokens starts over from its current draft, because every
// step sends the whole conversation again. Smaller context windows reach their own limit first.
const maxTurnTokens = 120_000
// Steps that leave a failing draft unchanged before Rally takes a fresh look at the error, and before
// it stops because that did not help either.
const circling = 3
const stuckSteps = 7
// Room for the instructions and the step schema in each request.
const promptTokens = 10_000
type Options = {
  plan: boolean
  base: Source[]
  scope: string[]
  context: TaskContext
  calls: number
  tools: number
  repairs: number
  // Send input as the next message of the conversation in turns. final marks a step that must end
  // the task. A stage is a separate call with its own response format and no earlier turns.
  call: (
    input: string,
    options: { final: boolean; stage?: CallStage; turns: Turn[] },
  ) => Promise<unknown>
  // Ask a small, fast model to make one decision. Everything works without an answer.
  ask?: AskHelper
  outputTokens?: number
  check: Check
  // False for workspace projects, whose servers cannot be checked by bundling.
  verify?: boolean
  // Answer in one call without tools.
  chat?: boolean
  // Input tokens allowed per model call. Project files may use half of it.
  contextTokens: number
  // Workspace projects only: the current published version of an npm package.
  resolvePackage?: (name: string) => Promise<string>
  // Workspace projects only: the app's current status, console output and browser errors.
  readLogs?: () => Promise<unknown>
  // Workspace projects only: run a shell command in a private copy containing these files.
  runCommand?: (files: { path: string; text: string }[], command: string) => Promise<CommandOutput>
  // Workspace projects: the command that checks a draft, such as its typecheck, test and build
  // scripts, or undefined when the draft has none. Replaces bundling.
  verifyCommand?: (sources: Source[]) => string | undefined
  guard: () => void
  activity: (text: string) => void
  // Continue a stopped task: its saved draft, already rebased onto the current files, and the
  // check output it last failed with.
  resume?: Change[]
  resumeErrors?: string
  // True when the task passed its deadline, unlike a user cancellation.
  timedOut?: () => boolean
  // True when the user stopped the task. Nothing is kept then.
  cancelled?: () => boolean
  // Filled with this task's working log: each step's note, tools, what they returned and checks.
  steps?: Step[]
  // Review a passing draft against the request before offering it, and report the verdict.
  review?: boolean
}
export async function runAgent(o: Options): Promise<Result> {
  let draft = new Draft(o.base, o.scope)
  const retryEdit = !!o.context.retry?.editGoal
  const schema = stepSchema(o.plan, false, retryEdit)
  const focus = focusPaths(o.context, draft.paths)
  // Project files go in context up front, as other coding assistants do, so the agent and chat
  // already know the code and spend no steps reading it. Lockfiles stay out. When a project is
  // too large, the files named in the request come first, then smaller files, within half the
  // request limit. Sorted by path, they form a stable prefix that providers can cache.
  const projectFiles: { path: string; text: string }[] = []
  let fileBudget = Math.floor(o.contextTokens * 0.5)
  const files = draft.sources.filter((f) => !f.folder && !lockfile.test(f.path))
  files.sort(
    (a, b) =>
      Number(focus.includes(b.path)) - Number(focus.includes(a.path)) || a.text.length - b.text.length,
  )
  for (const f of files) {
    const size = estimateTokens(f.text) + 16
    if (size > fileBudget) continue
    fileBudget -= size
    projectFiles.push({ path: f.path, text: f.text })
  }
  projectFiles.sort((a, b) => a.path.localeCompare(b.path))
  draft.know(projectFiles.map((f) => f.path))
  const inContext = (files: { path: string; text: string }[]) => (files.length ? files : undefined)
  if (o.resume?.length && !o.plan && !o.chat) {
    const skipped = draft.restore(o.resume)
    o.activity(
      'Continuing from the unfinished draft · ' +
        (o.resume.length - skipped.length) +
        ' changed files' +
        (skipped.length ? ' · skipped read-only ' + skipped.join(', ') : ''),
    )
  }
  // Chat is a normal conversation: one model call with no tools, no draft and no checks.
  if (o.chat) {
    o.guard()
    const response = await o.call(
      JSON.stringify({
        earlier: o.context.earlier,
        recent: o.context.recent,
        projectFiles: inContext(projectFiles),
        ...o.context,
        paths: draft.paths,
      }),
      { final: false, stage: { type: 'chat' }, turns: [] },
    )
    o.guard()
    const parsed = stageSchema({ type: 'chat' }).safeParse(response)
    ensure(
      parsed.success &&
        'message' in parsed.data &&
        parsed.data.message.trim() &&
        !brokenReply(parsed.data.message),
      'The model returned an empty answer. Try again.',
    )
    return {
      kind: 'answer',
      reply: parsed.data.message.trim(),
      suggestion: parsed.data.suggestion.trim() || undefined,
    }
  }
  // The task so far as a conversation: each message and the step the model answered with. The model
  // sees its own work and what every tool returned, so it builds on earlier steps.
  let turns: Turn[] = []
  // What the last step's tools returned. The next message sends it once.
  let results: { tool: string; path?: string; [key: string]: unknown }[] = []
  let omitted = 0
  const resultBytes = Math.min(150_000, Math.max(26_000, Math.floor(o.contextTokens * 0.25) * 3))
  let plan = '',
    remaining = o.tools,
    attempts = 0,
    checked = -1,
    errors: Diagnostic[] = []
  // A continued draft starts with the errors it stopped on, so the first step can fix them.
  if (o.resume?.length && o.resumeErrors && draft.changes.length) {
    errors = [{ message: o.resumeErrors }]
    checked = draft.version
  }
  // Going in circles: errors that were still there after a fix, or steps that keep looking at a failing
  // draft without changing it. Then Rally tells the model so and gets a second opinion.
  let lastErrors = errorGroups(errors)
  let failures = [...lastErrors.values()].map((e) => e.text)
  let survived: string[] = []
  let stuck = 0
  let stuckOn = -1
  let answered = false
  let looked = -1
  let opinions: HelperAnswer<'unstick'>[] = []
  // The opinion on the draft last looked at.
  let advice: HelperAnswer<'unstick'> | undefined
  let suggestion: string | undefined
  let builds = 0
  // What the model should do differently in its next step. Sent until a step comes back.
  let correction: string | undefined
  let recoveredRead = false
  // Set after a step without tools, until one edits or runs something.
  let retried = false
  // Set when a finish changed nothing. Asked once per task.
  let askedForEdits = false
  // Whether a step tried to edit files, even if the text came out identical.
  let attempted = false
  // Set when a finish staged only package changes. Asked once per task.
  let askedForCode = false
  let askedToConnect = false
  // Consecutive steps whose tools only re-read what is already in context.
  let idle = 0
  // The latest review of the draft against the request, and the items it found not done.
  let reviews = 0,
    reviewed = -1
  let verdict: { item: string; status: string; note: string }[] | undefined
  // How often a finish said work remains. The next request asks for the rest, at most three times.
  let unfinished = 0
  // Consecutive responses cut off at the output limit. Each retry asks for a smaller batch.
  let overflows = 0
  // Consecutive replies that could not be used, and what was wrong with the last one.
  let unusable = 0
  let replyProblem: string | undefined
  // Consecutive steps that only read or searched.
  let looks = 0
  let progressNote = ''
  const notes: string[] = []
  // The model's note on a finish with edits: what changed and what it left out.
  let finishNote = ''
  // The draft when the model last called it done and it passed its checks. If work after that ends
  // without passing them, this one is offered instead.
  let passed: Draft | undefined
  // Set when a step repeated earlier ones without changing the draft. A second one stops the task.
  let stalled = false
  const seen = new Set<string>()
  function remember(value: (typeof results)[number]) {
    const item = JSON.stringify(value)
    results.push(
      item.length > resultChars
        ? {
            tool: value.tool,
            path: value.path,
            start: value.start,
            end: value.end,
            query: value.query,
            command: value.command,
            excerpt: item.slice(0, resultChars - 500),
            truncated: true,
          }
        : value,
    )
    while (results.length > 1 && bytes(JSON.stringify(results)) > resultBytes) {
      trimResults(results, focus)
      omitted++
    }
    log(value)
  }
  // The working log: what each step said, called, saw and checked. Writes keep only their path and
  // whether they changed anything; long results are cut.
  let step: Step | undefined
  let logged = 0
  function record(entry: Step) {
    if (!o.steps) return
    o.steps.push(entry)
    logged += JSON.stringify(entry).length
    while (o.steps.length > 1 && logged > stepLogChars) logged -= JSON.stringify(o.steps.shift()).length
  }
  function log(value: (typeof results)[number]) {
    if (!o.steps) return
    const write = ['create_file', 'write_file', 'edit_file', 'delete_file'].includes(value.tool)
    const kept = write
      ? {
          tool: value.tool,
          path: value.path,
          ...(value.error
            ? { error: value.error }
            : (value.result as { unchanged?: boolean })?.unchanged
              ? { unchanged: true }
              : { staged: true }),
        }
      : JSON.stringify(value).length <= 6000
        ? value
        : {
            tool: value.tool,
            path: value.path,
            command: value.command,
            excerpt: JSON.stringify(value.result ?? value).slice(0, 6000),
            truncated: true,
          }
    if (!step) record((step = { note: 'Before the first step', saw: [] }))
    step.saw ??= []
    step.saw.push(kept)
    logged += JSON.stringify(kept).length
  }
  // Commands run in a private copy of the workspace that contains this draft. Files they change
  // join the draft, so Review first still decides what reaches the shared project.
  let lastCheck: string | undefined
  const ran: string[] = []
  const commandLabel = (text: string) => '`' + text.replace(/\s+/g, ' ').slice(0, 120) + '`'
  let commands = 0
  async function command(text: string): Promise<CommandObservation> {
    ensure(
      o.runCommand,
      'This instant project has no workspace for commands. Suggest starting a React + Vite project.',
    )
    ensure(
      text.trim() && text.length <= 4000,
      'Commands are limited to 4,000 characters. Change files with edit_file or write_file instead.',
    )
    ensure(++commands <= 8, 'Command limit reached for this task. Finish with the current draft.')
    o.guard()
    const shown = commandLabel(text)
    o.activity('Running ' + shown)
    const r = await o.runCommand(
      draft.sources.filter((f) => !f.folder).map(({ path, text }) => ({ path, text })),
      text,
    )
    o.guard()
    const { changed, rejected } = draft.applyCommand(r.files, r.deletes)
    ran.push(shown + (r.timedOut ? ' timed out' : ' exited ' + r.exitCode))
    o.activity(
      'Ran ' +
        shown +
        ' · ' +
        (r.timedOut ? 'timed out' : r.exitCode === null ? 'not run' : 'exit ' + r.exitCode) +
        ' · ' +
        r.seconds +
        ' s' +
        (changed.length
          ? ' · changed ' +
            changed.slice(0, 4).join(', ') +
            (changed.length > 4 ? ' +' + (changed.length - 4) : '')
          : ''),
    )
    return {
      command: text,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      output: r.output.slice(-6000),
      install: r.install && { ...r.install, output: r.install.output.slice(-1500) },
      changed,
      rejected: rejected.length ? rejected : undefined,
    }
  }
  function resolvePackage(name: string) {
    ensure(
      o.resolvePackage,
      'This instant project cannot install npm packages. Suggest starting a React + Vite project, or use CSS instead.',
    )
    o.guard()
    return o.resolvePackage(name)
  }
  async function compile() {
    if (checked === draft.version) return
    ensure(draft.changes.length, 'There are no draft changes to compile.')
    if (o.verify === false) {
      checked = draft.version
      errors = []
      o.activity('Workspace project · not compiled. Run it to check the changes.')
      return
    }
    const command = o.verifyCommand?.(draft.sources)
    if (o.verifyCommand && !command) {
      checked = draft.version
      errors = []
      lastCheck = undefined
      o.activity('Workspace project · no typecheck, test or build script to run.')
      return
    }
    builds++
    ensure(builds <= o.repairs + 2, 'Private compilation limit reached.')
    o.guard()
    o.activity(command ? 'Checking a private copy · ' + command : 'Compiling private draft')
    const changed = draft.changes.flatMap((c) => (c.after && !c.after.folder ? [c.after.path] : []))
    errors = (await o.check(draft.sources, changed)).slice(0, 5)
    o.guard()
    checked = draft.version
    lastCheck = command
    record({
      check:
        (command ?? 'compile') +
        (errors.length ? ' failed: ' + errors[0].message.slice(-1500) : ' passed'),
    })
    const found = errorGroups(errors)
    // Fewer errors of a kind is progress, not a circle.
    survived = [...found].flatMap(([key, { count, text }]) =>
      count >= (lastErrors.get(key)?.count ?? Infinity) ? [text] : [],
    )
    lastErrors = found
    stuck = -1
    if (!errors.length) o.activity(command ? 'Checks passed' : 'Private bundle compiled successfully')
    else {
      failures = [...new Set([...failures, ...[...found.values()].map((e) => e.text)])].slice(-12)
      attempts++
      const first = errors[0]
      o.activity(
        [
          command ? 'Checks failed' : 'Compilation failed',
          first.path,
          first.line,
          first.message.slice(0, 300),
        ]
          .filter(Boolean)
          .join(' · '),
      )
      ensure(attempts <= o.repairs, 'Compilation failed after the allowed repairs.')
    }
  }
  // The reply is written before review, so describe what happens once the changes are applied.
  const afterApply =
    ' Once applied, a running app updates on its own, reinstalling and restarting when dependencies change. Otherwise press Run.'
  async function proposal(reason?: string): Promise<Result> {
    o.guard()
    const changes = draft.changes
    ensure(changes.length, reason ?? 'The agent proposed no changes.')
    if (reason) o.activity(reason + ' Checking the unfinished draft.')
    await compile()
    if (reason && errors.length) return stopped(reason)
    ensure(!errors.length, 'Unfinished draft failed compilation. No changes applied.')
    return offer(changes, reason)
  }
  // A draft that passed its checks. reason is set when the task ended before it was finished.
  function offer(changes: Change[], reason?: string): Result {
    const paths = changes.map((c) => '\u0060' + (c.after ?? c.before)!.path + '\u0060').join(', ')
    return {
      kind: reason ? 'partial' : 'finish',
      changes,
      suggestion,
      compiled: fingerprint(draft.sources),
      reply:
        (reason
          ? 'Partial draft for ' +
            paths +
            '. The task may be incomplete: review and apply this part, or press Continue to finish it.'
          : 'Prepared changes to ' + paths + '.') +
        // A current review replaces the model's own account, which can overstate the work.
        (verdict && reviewed === draft.version ? '' : finishNote ? ' ' + finishNote : '') +
        (o.verify === false
          ? ' Not compiled or run. Press Run to check the result.'
          : o.verifyCommand
            ? lastCheck
              ? ' `' + lastCheck + '` passed in a private copy.' + afterApply
              : ' Not checked: the project has no typecheck, test or build script.' + afterApply
            : ' The draft compiled successfully. Browser behavior and TypeScript types were not checked.') +
        checklist(),
    }
  }
  // The latest review as a Markdown list, when it describes the current draft.
  function checklist() {
    if (!verdict || reviewed !== draft.version) return ''
    return (
      '\n\n**Checked against your request** (from the code; the app was not opened)\n' +
      verdict
        .map((i) => '- ' + (marks[i.status] ?? '•') + ' ' + i.item + (i.note ? ' — ' + i.note : ''))
        .join('\n')
    )
  }
  // The reviewer sees the request and the actual changes, never the model's own account of them.
  async function review() {
    reviews++
    o.activity('Reviewing the draft against the request')
    let room = 100_000
    const changes = draft.changes.flatMap(({ before, after }): Record<string, unknown>[] => {
      const file = (after ?? before)!
      if (file.folder || lockfile.test(file.path) || room <= 0) return []
      const cut = (text: string, n: number) => {
        const part = text.slice(0, Math.min(n, room))
        room -= part.length
        return part
      }
      if (!before) return [{ path: file.path, created: cut(after!.text, 20_000) }]
      if (!after) return [{ path: file.path, deleted: true }]
      const { removed, added } = lineChanges(before.text, after.text)
      // The full new text shows where changes sit, such as a list under an unchanged heading.
      return [
        {
          path: file.path,
          removed: cut(removed.map((l) => '-' + l).join('\n'), 3000),
          added: cut(added.map((l) => '+' + l).join('\n'), 6000),
          now: cut(after.text, 20_000),
        },
      ]
    })
    try {
      const response = await o.call(
        JSON.stringify({
          request: brief,
          changes,
          checks: lastCheck ? lastCheck + ' passed' : checked === draft.version ? 'passed' : 'not run',
        }),
        { final: false, stage: { type: 'review' }, turns: [] },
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
  // Whether the draft in hand is the one that last failed its checks.
  const failing = () => errors.length > 0 && checked === draft.version
  // Look at a stubborn error afresh. The helper sees the error, the files involved and what was
  // already tried, but not the long conversation that keeps leading to the same idea.
  async function freshLook() {
    looked = draft.version
    advice = undefined
    o.activity(
      survived.length
        ? 'The same error survived the last fix. Taking a fresh look at it.'
        : 'Going in circles on the same error. Taking a fresh look at it.',
    )
    if (!o.ask || opinions.length >= 3) return
    const error = errors
      .map((e) => (e.path ? `${e.path}${e.line ? ':' + e.line : ''}: ` : '') + e.message)
      .join('\n')
      .slice(0, 4000)
    const sources = draft.sources.filter((f) => !f.folder && !lockfile.test(f.path))
    const named = sources.filter((f) => error.includes(f.path)).map((f) => f.path)
    const involved = new Set([...named, ...named.flatMap((path) => importedFiles(draft.sources, path))])
    let room = 60_000
    const files = [...involved].flatMap((path) => {
      const text = sources.find((f) => f.path === path)?.text.slice(0, Math.min(room, 16_000)) ?? ''
      room -= text.length
      return text ? [{ path, text }] : []
    })
    const hints = errors.flatMap((e) => importHint(e, draft.sources) ?? [])
    const opinion = await o.ask('unstick', {
      error,
      hints: hints.length ? hints : undefined,
      files,
      paths: draft.paths.slice(0, 400),
      failedBefore: failures.filter((text) => !error.includes(text.slice(text.indexOf(': ') + 2))),
      tried: [
        ...notes.slice(-6),
        ...ran.slice(-8).map((command) => 'Ran ' + command),
        ...opinions.map((o) => `Replaced ${o.replace} with ${o.with} in ${o.path}`),
      ].map((text) => text.slice(0, 600)),
    })
    o.guard()
    // An edit to text that is not there, or one that changes nothing, is no help.
    const file = sources.find((f) => f.path === opinion?.path)
    if (!opinion || !file?.text.includes(opinion.replace.trim()) || opinion.replace === opinion.with)
      return
    advice = { ...opinion, cause: opinion.cause.trim().slice(0, 600) }
    opinions = [...opinions, advice]
  }
  // What the model is told once it goes in circles on the current error.
  function circle() {
    if (!failing() || looked !== draft.version) return
    return (
      (survived.length
        ? 'You are going in circles. Your last fix did not remove: ' +
          survived.slice(0, 3).join('; ') +
          '. '
        : 'You are going in circles. The check still fails and your last steps changed nothing. ') +
      'What you believed about this error is wrong, so change your approach: stop inspecting, trust the text of the error and any hint in diagnostics, and make a different edit now.' +
      (freshOpinion() ? ' secondOpinion is another look at it. Check it against the error first.' : '')
    )
  }
  const freshOpinion = () => (failing() && looked === draft.version ? advice : undefined)
  const marks: Record<string, string> = {
    done: '✓',
    partly: '◐',
    missing: '✗',
    'not possible': '⊘',
  }
  // A stopped task keeps its draft for Continue. It is not offered for review: it may not work yet.
  function stopped(reason: string): Result {
    if (passed) {
      const dropped = passed.version !== draft.version
      draft = passed
      errors = []
      checked = draft.version
      return {
        ...offer(draft.changes, reason),
        stopReason:
          reason +
          (dropped
            ? ' Kept the last version that passed its checks and left out the unfinished edits after it.'
            : ''),
      }
    }
    const paths = draft.changes.map((c) => '\u0060' + (c.after ?? c.before)!.path + '\u0060')
    const current = checked === draft.version
    const failure = current && errors.length ? errors[0] : undefined
    const remainingErrors = failure ? firstError(failure) : undefined
    return {
      kind: 'stopped',
      changes: draft.changes,
      suggestion,
      stopReason: reason,
      remainingErrors,
      checkOutput: failure && (failure.path ? failure.path + ': ' : '') + failure.message.slice(-1900),
      reply:
        'Stopped before finishing: ' +
        reason.replace(/[.\s]+$/, '') +
        '. The unfinished draft changes ' +
        paths.join(', ') +
        (remainingErrors
          ? ' and does not pass checks yet: ' + remainingErrors + '.'
          : current
            ? ' and passes checks, but the task is incomplete.'
            : ' and was not checked.') +
        (progressNote ? ' Last progress: ' + progressNote.slice(0, 300) : '') +
        ' Press Continue or say "continue" to pick up from this draft.',
    }
  }
  // The message that opens the conversation. It stays the same for the rest of the task, so each
  // later step can reuse the provider's cached copy. The team conversation only grows at its end,
  // so it comes first and stays cacheable between tasks too.
  function opening() {
    const changed = new Set(draft.changes.map((c) => (c.after ?? c.before)!.path))
    const current = projectFiles.filter((f) => !changed.has(f.path))
    // Half the space the project files leave goes to the draft, newest changes first, and the rest
    // to the steps ahead. read_file returns any staged file that does not fit.
    let room = Math.floor(
      (o.contextTokens -
        (o.outputTokens ?? 0) -
        promptTokens -
        estimateTokens(JSON.stringify(JSON.stringify(current)))) /
        2,
    )
    const draftFiles = draft.changes
      .toReversed()
      .flatMap(({ after }) => {
        if (!after || after.folder || lockfile.test(after.path)) return []
        const size = estimateTokens(JSON.stringify(JSON.stringify(after.text)))
        if (size > room) return []
        room -= size
        return [{ path: after.path, text: after.text }]
      })
      .reverse()
    return {
      earlier: o.context.earlier,
      recent: o.context.recent,
      projectFiles: inContext(current),
      ...o.context,
      paths: draft.paths,
      readOnlyPaths: o.plan ? undefined : draft.readOnlyPaths,
      focus: focus.length ? focus : undefined,
      // A continued draft, or one whose earlier steps are no longer in the conversation.
      draftFiles: inContext(draftFiles),
      soFar: notes.length ? notes.slice(-12) : undefined,
    }
  }
  // Ask again after a reply that could not be used, at most twice in a row. Nothing in it ran, so
  // the draft and the results it was answering stay as they were.
  function askAgain(detail: string, callsLeft: number) {
    record({ note: 'Unusable reply: ' + detail })
    if (unusable >= 2 || callsLeft === 1) return false
    unusable++
    replyProblem = `Your last reply could not be used: ${detail}. Nothing in it ran. Send one valid step now.`
    o.activity('The reply could not be used. Asking again.')
    return true
  }
  // Ask once for the edits after a step that ended the task without changing any file.
  function askForEdits() {
    askedForEdits = true
    correction =
      'That step ended the task, but no file has changed: staged is empty, and edits from earlier requests are already part of projectFiles. Return finish with the actual edits now. Use answer only if no edit is needed, and explain why.'
    o.activity('No file changed. Asking for a concrete change once.')
  }
  // Whether the task's steps are too long to send again, on their own or for this model's window
  // together with the opening message, the next one and the reply.
  function conversationFull(next: object) {
    // Measured as the request sends it, with each message escaped inside the body.
    const size = (value: unknown) => estimateTokens(JSON.stringify(JSON.stringify(value)))
    const total = turns.reduce(
      (sum, t) => sum + estimateTokens(JSON.stringify(t.input)) + size(t.step),
      size(next) + (o.outputTokens ?? 0) + promptTokens,
    )
    const steps = turns.reduce((sum, t, i) => sum + (i ? estimateTokens(t.input) : 0) + size(t.step), 0)
    return steps > maxTurnTokens || total > o.contextTokens
  }
  // Each later message answers the last step: what its tools returned and where the task stands.
  function update(callsLeft: number, target: number, diagnostics?: Diagnostic[]) {
    return {
      results: results.length ? results : undefined,
      omitted: omitted
        ? omitted + ' results did not fit in this message. Request fewer files at once.'
        : undefined,
      correction,
      nextStep:
        circle() ??
        (stalled
          ? o.plan
            ? 'You repeated earlier steps. Use what they returned to deliver the plan or ask a necessary question.'
            : 'You repeated earlier steps. Use what they returned. Submit the actual edits with finish or request only new information.'
          : idle >= 2
            ? 'Every file you asked for is already in this conversation. ' +
              (o.plan ? 'Deliver the plan now.' : 'Make the edits now.')
            : looks >= 5 && !o.plan
              ? 'Your last ' +
                looks +
                ' steps only read or searched. If you have what you need, act now: make the edit, answer the question, or return finish if the staged work is complete.'
              : undefined),
      secondOpinion: freshOpinion(),
      batchTargetTokens: overflows || largeBuild ? target : undefined,
      outputCorrection: overflows
        ? 'Your last response exceeded the output limit and was discarded. None of its tools ran. Send fewer files in this step and the rest in later steps.'
        : undefined,
      replyProblem,
      staged: draft.changes.map((c) => (c.after ?? c.before)!.path),
      diagnostics: diagnostics?.length ? diagnostics : undefined,
      callsLeft,
      toolsLeft: remaining,
    }
  }
  const brief = o.context.resume?.goal ?? o.context.retry?.editGoal ?? o.context.request
  const largeBuild = !o.plan && appRequest(brief)
  // A continued build keeps its staged draft instead of planning file groups again.
  const build =
    largeBuild &&
    !o.resume?.length &&
    !o.context.reference &&
    !o.context.revision &&
    !o.context.selection &&
    !o.context.errors &&
    o.calls >= 7 &&
    o.tools >= 15 &&
    freshApp(o.base, o.scope)
      ? new BuildPlan(!!o.resolvePackage)
      : undefined
  let groupError: string | undefined
  try {
    for (let n = 0; n < o.calls; n++) {
      o.guard()
      const callsLeft = o.calls - n
      // Plan mode must answer once it starts repeating itself. An edit keeps its tools until the
      // last step, which has to end the task.
      const final = callsLeft === 1 || (o.plan && stalled)
      if (stuckOn !== draft.version) {
        stuckOn = draft.version
        stuck = 0
      } else if (answered) stuck++
      answered = false
      if (failing() && !o.plan) {
        if (stuck >= stuckSteps)
          return await proposal('Rally kept looking at the same error without changing the draft.')
        if (looked !== draft.version && (survived.length || stuck >= circling || stalled))
          await freshLook()
      }
      const target = Math.max(
        1,
        Math.floor((o.outputTokens ?? 6000) * ([0.5, 0.28, 0.14][overflows] ?? 0.14)),
      )
      const diagnostics =
        checked === draft.version
          ? errors.map((found) => {
              const hint = importHint(found, draft.sources)
              const error = hint ? { ...found, hint } : found
              if (!error.path || !error.line) return error
              const file = draft.sources.find((f) => f.path === error.path)
              const line = file?.text.split('\n')[error.line - 1]
              if (!line) return error
              const start = Math.max(0, (error.column ?? 1) - 220)
              return { ...error, sourceLine: line.slice(start, start + 520) }
            })
          : undefined
      // Reserve remaining tokens for small literal fixes instead of resending
      // the entire brief and every staged file after a grouped build.
      const repairPaths = errors.flatMap((e) => (e.path ? [e.path] : []))
      const stage: Stage | undefined =
        build?.stage ??
        (build && diagnostics?.length && repairPaths.length === errors.length
          ? { type: 'repair', paths: repairPaths }
          : undefined)
      if (stage)
        o.activity(
          stage.type === 'repair'
            ? 'Repairing compiler errors'
            : stage.type === 'outline'
              ? 'Planning file groups'
              : 'Building group ' +
                (build!.index + 1) +
                ' of ' +
                build!.outline!.groups.length +
                ' · ' +
                stage.paths.join(', '),
        )
      // Stages change files outside the conversation, so the next step opens a new one.
      if (stage) turns = []
      else if (turns.length && conversationFull(update(callsLeft, target, diagnostics))) {
        turns = []
        o.activity('Condensing the earlier steps of this task')
      }
      const input = JSON.stringify(
        stage?.type === 'repair'
          ? {
              paths: draft.paths,
              diagnostics,
              secondOpinion: freshOpinion(),
              correction: groupError ?? replyProblem,
            }
          : stage
            ? {
                request: brief,
                projectGuidance: o.context.projectGuidance,
                ...(stage.type === 'outline'
                  ? {
                      projectFiles: inContext(projectFiles),
                      modules: build!.modules,
                    }
                  : build!.context(draft.sources)),
                batchTargetTokens: target,
                correction: groupError ?? replyProblem,
                callsLeft,
              }
            : { ...(turns.length ? {} : opening()), ...update(callsLeft, target, diagnostics) },
      )
      let response: unknown
      try {
        response = await o.call(input, { final, stage, turns })
        overflows = 0
      } catch (error) {
        if (error instanceof OutputLimit && !o.plan) {
          o.guard()
          if (overflows < 2 && callsLeft > 1 && remaining > 0) {
            overflows++
            groupError = 'The output was cut off. Write significantly shorter code for this group.'
            o.activity('Model output limit reached. Retrying with a smaller batch.')
            continue
          }
          if (draft.changes.length) return await proposal(error.message)
        }
        if (error instanceof BadReply) {
          o.guard()
          if (askAgain(error.detail, callsLeft)) continue
          if (draft.changes.length) return await proposal(error.message)
        }
        if (error instanceof BudgetLimit && draft.changes.length) return await proposal(error.message)
        throw error
      }
      o.guard()
      if (stage && build) {
        try {
          if (stage.type === 'outline') {
            for (const name of build.acceptPlan(response))
              try {
                const result = draft.addPackage(name, await resolvePackage(name))
                build.packages.push(result.dependency)
                o.activity('Added package ' + result.dependency)
              } catch (e) {
                if (!(e instanceof Problem)) throw e
                o.activity('Skipped package ' + name + ' · ' + e.message)
              }
            o.activity(
              'Plan · ' +
                build
                  .outline!.groups.map((g) => g.goal)
                  .join(' → ')
                  .slice(0, 650),
            )
            groupError = undefined
            unusable = 0
            replyProblem = undefined
            continue
          }
          const tools =
            stage.type === 'repair'
              ? repairTools(response, stage.paths)
              : build.tools(response, draft.sources)
          response = {
            kind:
              stage.type === 'repair' || build.index + 1 === build.outline!.groups.length
                ? 'finish'
                : 'continue',
            tools,
            message: '',
            suggestion: '',
          }
        } catch (e) {
          if (!(e instanceof Problem)) throw e
          if (groupError || callsLeft === 1) {
            if (draft.changes.length) return await proposal(e.message)
            throw e
          }
          groupError = e.message
          o.activity('Retrying file group · ' + groupError)
          continue
        }
      }
      // Some models leave out the notes when they send work. The work itself is still complete.
      const working = ['continue', 'finish'].includes((response as { kind?: string } | null)?.kind ?? '')
      const parsed = schema.safeParse(
        working ? { message: '', suggestion: '', ...(response as object) } : response,
      )
      if (
        o.plan &&
        final &&
        stalled &&
        (!parsed.success || parsed.data.kind === 'continue' || parsed.data.tools.length)
      )
        return {
          kind: 'blocked',
          stopReason: 'The model did not return a final planning step.',
          reply: 'Rally stopped after inspecting the project. The plan is still pending.',
        }
      if (!parsed.success) {
        // Name the fields, never their values.
        const [issue] = parsed.error.issues
        const problem = new BadReply(
          'it was not a valid step (' + (issue.path.join('.') || 'step') + ': ' + issue.code + ')',
        )
        if (askAgain(problem.detail, callsLeft)) continue
        if (draft.changes.length) return await proposal(problem.message)
        throw problem
      }
      unusable = 0
      answered = true
      replyProblem = undefined
      if (!stage) turns = [...turns, { input, step: response as object }]
      results = []
      omitted = 0
      correction = undefined
      const { suggestion: note } = parsed.data
      let { kind, tools, message } = parsed.data
      record(
        (step = {
          note: message.trim().slice(0, 600) || undefined,
          tools: tools.map(
            (t) =>
              t.tool +
              ('path' in t ? ' ' + t.path : '') +
              ('command' in t ? ' ' + t.command : '') +
              ('query' in t ? ' ' + JSON.stringify(t.query) : '') +
              ('name' in t ? ' ' + t.name : ''),
          ),
        }),
      )
      if (kind === 'ask' && !tools.length && requestsFileRead(message, draft.paths)) {
        if (!recoveredRead && draft.paths.length && n + 1 < o.calls && remaining > 0) {
          recoveredRead = true
          correction =
            'You can read project files yourself. The files you asked for are in results or projectFiles. Ask the user only for decisions.'
          tools = readsForQuestion(message, draft.paths).slice(0, remaining)
          kind = 'continue'
          message = ''
        } else {
          // Keep genuine product questions if the model repeats the request.
          message = message
            .split('\n')
            .filter((line) => !requestsFileRead(line, draft.paths))
            .join('\n')
            .trim()
          ensure(
            message.includes('?'),
            'Rally could not finish inspecting the project. No changes applied.',
          )
        }
      }
      if (note.trim() && note.length <= 400 && !brokenReply(note)) suggestion = note.trim()
      if (kind === 'finish' && message.trim() && !brokenReply(message))
        finishNote = message.trim().slice(0, 600)
      // An answer with edits already staged ends the task like a finish, so they are checked.
      if (kind === 'answer' && draft.changes.length && !tools.length) {
        kind = 'finish'
        if (message.trim() && !brokenReply(message)) finishNote = message.trim().slice(0, 600)
      }
      // A question that asks nothing and announces edits is a step without its tools.
      if (
        kind === 'ask' &&
        !o.plan &&
        !tools.length &&
        !message.includes('?') &&
        announcesEdits(message)
      )
        kind = 'continue'
      // An answer after edits that changed nothing may describe work that does not exist, and one
      // that only announces edits has not made them.
      if (kind === 'answer' && !askedForEdits && callsLeft > 1 && remaining) {
        // Wording varies too much for a pattern to catch every reply that stops partway.
        const unfinished =
          attempted ||
          (!o.plan &&
            (announcesEdits(message) ||
              (await o.ask?.('ending', { request: brief.slice(-4000), reply: message.slice(0, 4000) }))
                ?.outcome === 'unfinished'))
        o.guard()
        if (unfinished) {
          askForEdits()
          continue
        }
      }
      if (kind === 'answer' || kind === 'ask' || kind === 'plan') {
        ensure(!tools.length && message.trim() && !brokenReply(message), 'Invalid assistant answer.')
        if (draft.changes.length) {
          await compile()
          if (!errors.length) {
            const partial = await proposal('A question remains.')
            return { ...partial, reply: message + '\n\n' + partial.reply }
          }
          o.activity('Uncompilable draft discarded pending clarification')
        }
        return {
          kind,
          reply: (kind === 'answer' && attempted ? '**No files changed.** ' : '') + message,
          suggestion,
        }
      }
      if (kind === 'continue' && message.trim() && !brokenReply(message)) {
        progressNote = message.trim().slice(0, 600)
        o.activity((plan ? 'Progress · ' : 'Plan · ') + progressNote)
        if (!plan) plan = progressNote
        notes.push(progressNote)
      }
      // Some models announce the plan in a separate turn. Keep the current
      // draft and observations, and allow one correction within the normal limits.
      if (kind === 'continue' && !tools.length) {
        if (callsLeft === 1) return await proposal('Agent call limit reached.')
        // A second empty step: check the draft instead of stopping blind, so it is offered as a
        // partial draft when it passes, or stopped with its real errors when it fails.
        if (retried) {
          if (draft.changes.length) return await proposal('The model stopped sending actions.')
          ensure(false, 'The model returned another empty step after a retry.')
        }
        ensure(remaining > 0, 'Tool limit reached.')
        retried = true
        correction = o.plan
          ? 'The last continue step contained no tools. Request a read or search if needed, or return the completed plan, answer or question now.'
          : 'The last continue step contained no tools, so nothing happened. Send the next tool batch now, using finish for final edits. Do not repeat the plan or announce future work.'
        o.activity('The model returned no actions. Retrying once.')
        continue
      }
      // A step that edits or runs something resets the empty-step allowance; reads do not, so a
      // model cannot alternate empty steps and reads forever.
      if (tools.some((t) => !readTools.has(t.tool))) retried = false
      // A bad lookup does not invalidate other observations. Any batch that
      // can change the draft still rolls back in full if an operation fails.
      const inspection = tools.every((t) => readTools.has(t.tool))
      if (tools.length > remaining) return await proposal('Tool limit reached.')
      const checkpoint = draft.fork()
      const progress = new Set<string>()
      let failed = false
      let failureKey: string | undefined
      // Whether this step did more than re-read files, searches or diffs already in context.
      let fresh = false
      // Set when an edit in this batch was skipped; a finish then waits for the resent edit.
      let skippedEdit = false
      for (const t of tools) {
        o.guard()
        remaining--
        const current = t.tool === 'read_file' ? draft.sources.find((f) => f.path === t.path) : undefined
        const projectInContext =
          current && projectFiles.some((f) => f.path === current.path && f.text === current.text)
        if (!projectInContext && !['search_files', 'list_files', 'get_diff'].includes(t.tool))
          fresh = true
        if ('path' in t && !readTools.has(t.tool)) attempted = true
        const key = JSON.stringify([draft.version, t])
        progress.add(key)
        if (t.tool === 'compile') {
          await compile()
          // The diagnostics field already carries errors for the checked draft.
          remember({ tool: t.tool, success: errors.length === 0 })
          continue
        }
        if (t.tool === 'read_file') {
          // A whole unchanged file already in projectFiles is not sent again. A line range is: some
          // models read ranges before editing and loop when they only get a note.
          if (projectInContext && t.start <= 1 && !t.end) {
            remember({
              tool: t.tool,
              path: t.path,
              result: { unchanged: true, note: 'The full text is in projectFiles.' },
            })
            o.activity('Reused ' + t.path)
            continue
          }
        }
        try {
          const existed = 'path' in t && draft.sources.some((f) => f.path === t.path && !f.folder)
          let result: unknown
          let skipped = false
          if (t.tool === 'add_package') {
            try {
              const dependency = draft.addPackage(t.name, await resolvePackage(t.name))
              result = dependency
              if (dependency.unchanged) {
                skipped = true
                o.activity('Package already up to date · ' + t.name)
              }
            } catch (e) {
              // Type stubs are deprecated once a package ships its own types. Skip them, keep the batch.
              if (!(e instanceof Deprecated && t.name.startsWith('@types/'))) throw e
              result = { skipped: true, note: e.message }
              skipped = true
              o.activity('Skipped package ' + t.name + ' · deprecated type stubs')
            }
          } else if (t.tool === 'run_command' && /^\s*git\s+(?:diff|status)\b/.test(t.command)) {
            // The private copy has no git history. Answer from the draft instead of failing.
            result = {
              note: 'The private copy has no git history. These are your staged changes, as get_diff shows them.',
              changes: draft.run({ tool: 'get_diff' }),
            }
            o.activity('Inspected draft changes')
          } else if (t.tool === 'run_command') {
            result = await command(t.command)
          } else if (t.tool === 'read_logs') {
            ensure(o.readLogs, 'This instant project has no running app. Use the errors field instead.')
            result = await o.readLogs()
          } else result = draft.run(t)
          // Writing the text a file already has is not an edit. Say so to the team and the model.
          const unchanged = 'path' in t && !!(result as { unchanged?: boolean })?.unchanged
          const label: Record<Tool['tool'], string> = {
            list_files: 'Listed project files',
            search_files: 'Searched project files',
            read_file: 'Read',
            create_file: 'Created',
            write_file: 'Replaced',
            edit_file: 'Edited',
            delete_file: 'Deleted',
            add_package: 'Added package',
            run_command: 'Ran',
            read_logs: 'Read the app console and browser errors',
            get_diff: 'Inspected draft changes',
            compile: 'Compiled',
          }
          const shown =
            t.tool === 'write_file' || t.tool === 'create_file'
              ? existed
                ? 'Replaced'
                : 'Created'
              : label[t.tool]
          if (t.tool !== 'run_command' && !skipped)
            o.activity(
              unchanged
                ? 'No change to ' + t.path + ' · identical text'
                : shown + ('path' in t ? ' ' + t.path : 'name' in t ? ' ' + t.name : ''),
            )
          remember({
            tool: t.tool,
            path: 'path' in t ? t.path : undefined,
            command: 'command' in t ? t.command : undefined,
            query: 'query' in t ? t.query : undefined,
            ...(t.tool === 'read_file' ? { start: t.start, end: t.end } : {}),
            result,
          })
        } catch (e) {
          if (!(e instanceof Problem)) throw e
          const label = 'path' in t ? t.tool + ' ' + t.path.slice(0, 180) : t.tool
          if (inspection) {
            o.activity('Skipped ' + label + ' · ' + e.message)
            remember({
              ...t,
              error: e.message,
              retry: 'Use the exact paths listed. Other successful reads remain available.',
            })
            continue
          }
          // An edit whose text is not in the file changes nothing, so the rest of the batch stays.
          // Only that edit is resent, and a finish waits for it.
          if (t.tool === 'edit_file' && e.message.startsWith('Match missing')) {
            o.activity('Skipped ' + label + ' · ' + e.message)
            remember({
              tool: t.tool,
              path: t.path,
              error: e.message,
              retry:
                'Only this edit was skipped; the rest of the batch was kept. Resend just this edit, matching the current text of the file exactly. read_file returns it.',
            })
            skippedEdit = true
            continue
          }
          failureKey = key
          draft = checkpoint
          results = []
          if (stage?.type !== 'repair') {
            checked = -1
            errors = []
          } else groupError = e.message
          o.activity('Batch discarded · ' + label + ' · ' + e.message)
          remember({
            tool: t.tool,
            error: e.message,
            path: 'path' in t ? t.path : undefined,
            retry: 'The whole batch was discarded. Correct the error and resubmit all its operations.',
          })
          failed = true
          break
        }
      }
      if (kind === 'finish' && skippedEdit) kind = 'continue'
      if (fresh) idle = 0
      else if (tools.length) idle++
      looks = inspection ? looks + 1 : 0
      if (build && stage?.type === 'files') {
        if (!failed) {
          build.index++
          groupError = undefined
        } else groupError = String(results.at(-1)?.error)
      }
      if (kind !== 'finish' || failed) {
        // A rolled-back batch contributes only its error, never discarded reads.
        const retained = failureKey ? [failureKey] : [...progress]
        const repeated = draft.version === checkpoint.version && retained.every((key) => seen.has(key))
        const first = tools[0]
        const detail = 'path' in first ? first.tool + ' ' + first.path.slice(0, 180) : first.tool
        if (stalled && repeated)
          return await proposal(
            'The agent repeated prior steps without progress. Last batch began with ' + detail + '.',
          )
        if (repeated)
          o.activity('Repeated request · ' + detail + ' · Asking the model to use existing results')
        stalled = repeated
        for (const key of retained) seen.add(key)
        if (remaining === 0) return await proposal('Tool limit reached.')
        continue
      }
      // A finish that changed nothing is not done, whatever its message says. Ask once for the edits,
      // then report plainly that no file changed.
      if (!draft.changes.length) {
        if (!askedForEdits && callsLeft > 1 && remaining) {
          askForEdits()
          continue
        }
        const commandsRun = ran.length
          ? '\n\nCommands run in a private copy: ' + ran.join(', ') + '.'
          : ''
        // Running commands can be the whole request, such as checking for updates.
        if (ran.length && !attempted)
          return { kind: 'answer', reply: '**No files changed.** ' + message.trim() + commandsRun }
        return {
          kind: 'blocked',
          stopReason: 'Rally finished without changing any file.',
          reply:
            '**No files changed.** Rally ended this task without making an edit, so your request is still open. Try again, or name the file or behavior to change.' +
            commandsRun,
        }
      }
      // Installing a package is rarely the whole task. Ask once for the code that uses it.
      const packagesOnly = draft.changes.every((c) =>
        /^package(-lock)?\.json$/.test((c.after ?? c.before)!.path),
      )
      if (packagesOnly && !askedForCode && callsLeft > 1 && remaining) {
        askedForCode = true
        correction =
          'Your finish only changed package.json or the lockfile. If the request also needs code that uses these packages, return finish with those edits now. If no code is needed, finish again without tools and explain why in message.'
        o.activity('Only package.json changed. Asking once for the code that uses the packages.')
        continue
      }
      // A finish whose note says more work follows is an intermediate batch. Keep its edits and ask
      // for the rest before checking the draft.
      if (unfinished < 3 && callsLeft > 1 && remaining && promisesMore(finishNote)) {
        unfinished++
        correction =
          'Your last finish said work remains: "' +
          finishNote.slice(0, 300) +
          '". Its edits are staged. Do the remaining parts of the request now. Use finish only when every requested part is done, and name in message any part you will not do and why.'
        o.activity('The model said work remains. Asking it to finish the request.')
        continue
      }
      await compile()
      if (errors.length) continue
      if (o.verify !== false) passed = draft.fork()
      // New files compile on their own even when nothing uses them. When the page loads none of them,
      // the feature is not visible at all, so ask once to connect it.
      const created = draft.changes.flatMap((c) =>
        !c.before && c.after && !c.after.folder ? [c.after.path] : [],
      )
      const loose = o.verify === false ? [] : unconnected(draft.sources, created)
      if (
        loose.length &&
        loose.length === created.length &&
        !askedToConnect &&
        callsLeft > 1 &&
        remaining
      ) {
        askedToConnect = true
        correction =
          'The draft compiles, but the page never loads these new files, because no import leads to them from ' +
          entry +
          ': ' +
          loose.join(', ') +
          '. Import and render them where they belong, usually from src/App.tsx, then finish. If the request only asked for the files, finish again without tools.'
        o.activity('The page does not use the new files yet. Asking Rally to connect them.')
        continue
      }
      // Check the passing draft against the request. Items it does not implement go back to the
      // model once, and the final verdict replaces the model's own account in the reply.
      if (o.review && reviews < 2 && reviewed !== draft.version && callsLeft > 1) {
        const items = await review()
        if (items) {
          verdict = items
          reviewed = draft.version
          const gaps = items.filter((i) => i.status === 'missing' || i.status === 'partly')
          if (gaps.length && reviews < 2 && callsLeft > 2 && remaining) {
            correction =
              'A review of your draft against the request found these items not done: ' +
              gaps.map((g) => g.item + (g.note ? ' (' + g.note + ')' : '')).join('; ') +
              '. Implement them now. If one cannot be done here, say why in message and finish.'
            o.activity(
              'Review against the request · ' +
                gaps.length +
                (gaps.length === 1 ? ' item' : ' items') +
                ' not done yet. Asking Rally to finish them.',
            )
            continue
          }
        }
      }
      return await proposal()
    }
    return await proposal('Agent call limit reached.')
  } catch (e) {
    // Keep the draft whenever a task stops early, so the user can continue from it. A cancellation
    // or a read-only task keeps nothing.
    const timedOut = !!o.timedOut?.()
    if (!o.plan && draft.changes.length && !o.cancelled?.()) {
      if (!timedOut && !(e instanceof Problem)) logFault(e)
      return stopped(
        timedOut
          ? 'The task reached its time limit.'
          : e instanceof Problem
            ? e.message
            : 'Rally hit an unexpected error.',
      )
    }
    throw e
  }
}
