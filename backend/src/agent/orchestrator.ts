import {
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
import { BudgetLimit, OutputLimit, estimateTokens, trimResults } from './budget.ts'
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
import {
  announcesWork,
  firstError,
  promisesMore,
  readsForQuestion,
  requestsFileRead,
} from './heuristics.ts'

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
type Options = {
  plan: boolean
  base: Source[]
  scope: string[]
  context: TaskContext
  calls: number
  tools: number
  repairs: number
  call: (
    input: string,
    writeOnly: boolean,
    prepare: boolean,
    batch?: boolean,
    stage?: CallStage,
  ) => Promise<unknown>
  outputTokens?: number
  check: Check
  // False for workspace projects, whose servers cannot be checked by bundling.
  verify?: boolean
  // Answer in one call without tools.
  chat?: boolean
  // Input tokens allowed per model call. Project files may use half of it.
  contextTokens?: number
  // Low-TPM deployments keep room for draft files, tool output and instructions in each call.
  compactContext?: boolean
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
  if (o.contextTokens) {
    let budget = Math.floor(o.contextTokens * (o.compactContext ? 0.3 : 0.5))
    const files = draft.sources.filter((f) => !f.folder && !lockfile.test(f.path))
    files.sort(
      (a, b) =>
        Number(focus.includes(b.path)) - Number(focus.includes(a.path)) || a.text.length - b.text.length,
    )
    for (const f of files) {
      const size = estimateTokens(f.text) + 16
      if (size > budget) continue
      budget -= size
      projectFiles.push({ path: f.path, text: f.text })
    }
    projectFiles.sort((a, b) => a.path.localeCompare(b.path))
    draft.know(projectFiles.map((f) => f.path))
  }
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
      false,
      false,
      false,
      { type: 'chat' },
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
  let results: { tool: string; path?: string; [key: string]: unknown }[] = []
  // Keep a quarter of the input budget for tool results, with a 26 KB floor on larger models.
  const resultBytes = Math.max(
    o.compactContext ? 0 : 26_000,
    Math.floor((o.contextTokens ?? 0) * 0.25) * 3,
  )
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
  let suggestion: string | undefined
  let builds = 0
  let recoveredRead = false
  let retryTurn: number | undefined
  let emptyFinish = false
  // Set when a finish staged only package changes. The next request asks for the code once.
  let packagesOnlyTurn: number | undefined
  let unchangedPackagesTurn: number | undefined
  // Steps whose tools only re-read what is already in context. Two of them end exploration.
  let idle = 0
  // The latest review of the draft against the request, and the items it found not done.
  let reviews = 0,
    reviewed = -1,
    reviewTurn: number | undefined
  let verdict: { item: string; status: string; note: string }[] | undefined
  let gaps: { item: string; note: string }[] = []
  // Set when a finish said work remains. The next request asks for the rest, at most three times.
  let unfinishedTurn: number | undefined
  let unfinished = 0
  let outputRetry = false
  let progressNote = ''
  // The model's note on a finish with edits: what changed and what it left out.
  let finishNote = ''
  // Only stop consecutive unproductive turns. A repeated read can be needed
  // after earlier results have been trimmed, and can accompany a useful edit.
  let stalled = false
  let repeatedCommand = false
  // Pacing keeps requests within the minute quota, so repeated reads can otherwise alternate
  // with new observations until the daily allowance runs out. Reset only after a draft edit.
  let repeatedReads = 0
  const seen = new Set<string>()
  function remember(value: (typeof results)[number]) {
    // Refresh a repeated observation without paying to send two copies.
    const item = JSON.stringify(value)
    const fullRead =
      value.tool === 'read_file' &&
      (value.start === 0 || value.start === 1) &&
      value.end === 0 &&
      item.length <= 12000 &&
      typeof value.result === 'object' &&
      value.result !== null &&
      'truncated' in value.result &&
      value.result.truncated === false
    if (
      value.tool === 'read_file' ||
      value.tool === 'search_files' ||
      value.tool === 'list_files' ||
      value.tool === 'get_diff' ||
      value.tool === 'read_logs' ||
      value.tool === 'compile'
    ) {
      results = results.filter(
        (r) =>
          r.tool !== value.tool ||
          r.path !== value.path ||
          (!fullRead && (r.start !== value.start || r.end !== value.end || r.query !== value.query)),
      )
    } else if (value.tool === 'run_command') {
      results = results.filter((r) => r.tool !== value.tool || r.command !== value.command)
    }
    results.push(
      item.length > 12000
        ? {
            tool: value.tool,
            path: value.path,
            start: value.start,
            end: value.end,
            query: value.query,
            command: value.command,
            excerpt: item.slice(0, 11500),
            truncated: true,
          }
        : value,
    )
    while (results.length > 1 && bytes(JSON.stringify(results)) > resultBytes)
      trimResults(results, focus)
    log(value)
  }
  // The working log: what each step said, called, saw and checked. Writes keep only their path,
  // because the files themselves are in context; long results are cut.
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
          ...(value.error ? { error: value.error } : { staged: true }),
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
  // A different command can change the private environment even if no tracked files change.
  // Keep only the last completed check and bind it to the exact draft it inspected.
  let lastCommand: { draft: Draft; version: number; result: CommandObservation } | undefined
  let commands = 0
  async function command(text: string): Promise<CommandObservation> {
    ensure(
      o.runCommand,
      'This instant project has no workspace for commands. Suggest starting a React + Vite project.',
    )
    ensure(++commands <= 8, 'Command limit reached for this task. Finish with the current draft.')
    o.guard()
    lastCommand = undefined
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
    const result = {
      command: text,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      output: r.output.slice(-6000),
      install: r.install && { ...r.install, output: r.install.output.slice(-1500) },
      changed,
      rejected: rejected.length ? rejected : undefined,
    }
    if (!r.timedOut && r.exitCode !== null && !r.files.length && !r.deletes.length)
      lastCommand = { draft, version: draft.version, result }
    return result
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
    if (command) lastCommand = undefined
    errors = (await o.check(draft.sources, changed)).slice(0, 5)
    o.guard()
    checked = draft.version
    lastCheck = command
    record({
      check:
        (command ?? 'compile') +
        (errors.length ? ' failed: ' + errors[0].message.slice(-1500) : ' passed'),
    })
    if (!errors.length) o.activity(command ? 'Checks passed' : 'Private bundle compiled successfully')
    else {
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
  async function stopAfterRepeatedReads(): Promise<Result> {
    const reason = 'Rally repeatedly inspected the same files without advancing the draft.'
    if (draft.changes.length) return await proposal(reason)
    return {
      kind: 'blocked',
      stopReason: reason,
      reply:
        'Rally inspected the project but got stuck revisiting the same files. The requested change is still open.',
    }
  }
  // The latest review as a Markdown list, when it describes the current draft.
  function checklist() {
    if (!verdict || reviewed !== draft.version) return ''
    return (
      '\n\n**Checked against your request**\n' +
      verdict
        .map((i) => '- ' + (marks[i.status] ?? '•') + ' ' + i.item + (i.note ? ' — ' + i.note : ''))
        .join('\n')
    )
  }
  // The reviewer sees the request and the actual changes, never the model's own account of them.
  async function review() {
    reviews++
    o.activity('Reviewing the draft against the request')
    let room = o.compactContext ? Math.floor((o.contextTokens ?? 0) * 1.5) : 40_000
    const changes = draft.changes.flatMap(({ before, after }): Record<string, unknown>[] => {
      const file = (after ?? before)!
      if (file.folder || lockfile.test(file.path) || room <= 0) return []
      const cut = (text: string, n: number) => {
        const part = text.slice(0, Math.min(n, room))
        room -= part.length
        return part
      }
      if (!before) return [{ path: file.path, created: cut(after!.text, 8000) }]
      if (!after) return [{ path: file.path, deleted: true }]
      const { removed, added } = lineChanges(before.text, after.text)
      // The full new text shows where changes sit, such as a list under an unchanged heading.
      return [
        {
          path: file.path,
          removed: cut(removed.map((l) => '-' + l).join('\n'), 3000),
          added: cut(added.map((l) => '+' + l).join('\n'), 6000),
          now: cut(after.text, 8000),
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
        false,
        false,
        false,
        { type: 'review' },
      )
      o.guard()
      const parsed = reviewSchema.safeParse(response)
      return parsed.success && parsed.data.items.length ? parsed.data.items : undefined
    } catch (e) {
      // A review is a safeguard; running out of budget for it never fails the task.
      if (e instanceof BudgetLimit || e instanceof OutputLimit) return undefined
      throw e
    }
  }
  const marks: Record<string, string> = {
    done: '✓',
    partly: '◐',
    missing: '✗',
    'not possible': '⊘',
  }
  // A stopped task keeps its draft for Continue. It is not offered for review: it may not work yet.
  function stopped(reason: string): Result {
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
  // Read through the draft so permissions, tool limits and cache invalidation
  // work the same way as for model-requested reads.
  function inspect(path: string) {
    o.guard()
    remaining--
    const tool = { tool: 'read_file', path, start: 0, end: 0 } as const
    remember({ ...tool, result: draft.run(tool) })
    seen.add(JSON.stringify([draft.version, tool]))
    o.activity('Read ' + path)
  }
  function fullyRead(path: string) {
    return results.some((r) => {
      if (r.tool !== 'read_file' || r.path !== path || r.end !== 0 || r.error || r.truncated)
        return false
      const result = r.result as { start: number; truncated: boolean }
      return result.start === 1 && !result.truncated
    })
  }
  // Without project files in context, read the files the request names before the first call.
  let preload = projectFiles.length ? 0 : 8000
  for (const path of projectFiles.length ? [] : focus) {
    if (remaining <= 1) break
    const size = bytes(o.base.find((f) => f.path === path)!.text)
    if (size > preload) continue
    preload -= size
    inspect(path)
  }
  // A component's default appearance can come from an unchecked stylesheet.
  // Include matching selectors with the first read and keep CSS read-only
  // unless it was already in scope.
  if (!o.plan && focus.length && preload > 0) {
    const classes = new Set<string>()
    for (const f of o.base) {
      if (!focus.includes(f.path) || !fullyRead(f.path)) continue
      for (const match of f.text.matchAll(/\bclassName=["']([^"']+)["']/g))
        for (const name of match[1].split(/\s+/)) if (name) classes.add(name)
    }
    for (const f of o.base) {
      if (!classes.size || remaining <= 2) break
      if (!f.path.endsWith('.css') || fullyRead(f.path) || bytes(f.text) > preload) continue
      if (![...f.text.matchAll(/\.([\w-]+)/g)].some((m) => classes.has(m[1]))) continue
      preload -= bytes(f.text)
      inspect(f.path)
      break
    }
  }
  const small =
    !o.plan && draft.paths.length <= 10 && o.base.reduce((size, f) => size + bytes(f.text), 0) <= 8000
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
      // When a small edit expands beyond the initial file, collect the remaining
      // source together instead of spending a model request on each dependency.
      if (
        small &&
        !projectFiles.length &&
        n === (retryEdit || largeBuild ? 0 : 1) &&
        (largeBuild || focus.length) &&
        !recoveredRead &&
        draft.version === 0 &&
        (largeBuild || results.some((r) => r.tool === 'read_file' && !r.error))
      ) {
        const missing = draft.paths.filter((path) => !fullyRead(path))
        if (missing.length <= remaining / 2) for (const path of missing) inspect(path)
      }
      const callsLeft = o.calls - n
      const completeContext = small && draft.paths.every(fullyRead)
      const finishInspection = repeatedReads >= 2
      const finishPlan = o.plan && (stalled || callsLeft === 1)
      // On repeated failures give the edit a concrete, visible checklist first.
      // This consumes a normal step, leaving room for the edit and a repair.
      const prepare = retryEdit && !largeBuild && completeContext && n === 0 && callsLeft >= 3
      // Source coverage ends exploration, not implementation. Intermediate
      // batches still need continue, including after an output-limit retry.
      const writeOnly =
        finishPlan ||
        (!o.plan &&
          (callsLeft === 1 ||
            finishInspection ||
            (!repeatedCommand &&
              (completeContext ||
                emptyFinish ||
                idle >= 2 ||
                ((callsLeft === 2 || stalled) &&
                  (draft.changes.length > 0 ||
                    results.some((r) => r.tool === 'read_file' && !r.error && !r.truncated)))))))
      const batch = !o.plan && writeOnly && !prepare && callsLeft > 2
      const target = Math.max(1, Math.floor((o.outputTokens ?? 6000) * (outputRetry ? 0.28 : 0.5)))
      const diagnostics =
        checked === draft.version
          ? errors.map((error) => {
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
      const changes = draft.changes
      let draftFiles = changes.flatMap(({ after }) =>
        after && !after.folder && !lockfile.test(after.path)
          ? [{ path: after.path, text: after.text }]
          : [],
      )
      if (o.compactContext) {
        let budget = Math.floor((o.contextTokens ?? 0) * 0.3)
        draftFiles.sort(
          (a, b) =>
            Number(focus.includes(b.path)) - Number(focus.includes(a.path)) ||
            a.text.length - b.text.length,
        )
        const selected: typeof draftFiles = []
        for (const file of draftFiles) {
          const size = estimateTokens(JSON.stringify(file))
          if (size > budget) continue
          budget -= size
          selected.push(file)
        }
        draftFiles = selected
      }
      const input = JSON.stringify(
        stage?.type === 'repair'
          ? { paths: draft.paths, diagnostics, correction: groupError }
          : stage
            ? {
                request: brief,
                projectGuidance: o.context.projectGuidance,
                ...(stage.type === 'outline'
                  ? {
                      results: results.length ? results : undefined,
                      projectFiles: results.length ? undefined : inContext(projectFiles),
                      modules: build!.modules,
                    }
                  : build!.context(draft.sources)),
                batchTargetTokens: target,
                correction: groupError,
                callsLeft,
              }
            : {
                // The conversation only grows at its end, so it leads the request and stays a
                // cacheable prefix between steps and tasks.
                earlier: o.context.earlier,
                recent: o.context.recent,
                projectFiles: inContext(projectFiles),
                ...o.context,
                paths: draft.paths,
                readOnlyPaths: o.plan ? undefined : draft.readOnlyPaths,
                focus: focus.length ? focus : undefined,
                ...(recoveredRead && !writeOnly
                  ? {
                      guidance:
                        'Use file results directly. Request further reads via continue. Ask only for unresolved user decisions.',
                    }
                  : {}),
                correction:
                  n === reviewTurn
                    ? 'A review of your draft against the request found these items not done: ' +
                      gaps.map((g) => g.item + (g.note ? ' (' + g.note + ')' : '')).join('; ') +
                      '. Implement them now. If one cannot be done here, say why in message and finish.'
                    : n === unfinishedTurn
                      ? 'Your last finish said work remains: "' +
                        finishNote.slice(0, 300) +
                        '". Its edits are staged. Do the remaining parts of the request now. Use finish only when every requested part is done, and name in message any part you will not do and why.'
                      : emptyFinish && !draft.changes.length
                        ? 'Your finish had no edits. The project has not changed. Return finish with actual mutations now. Use answer only if no edit is needed and explain why.'
                        : n === packagesOnlyTurn
                          ? 'Your finish only changed package.json or the lockfile. If the request also needs code that uses these packages, return finish with those edits now. If no code is needed, finish again without tools and explain why in message.'
                          : n === retryTurn
                            ? o.plan
                              ? 'The last continue step contained no tools. Request a read or search if needed, or return the completed plan, answer or question now.'
                              : 'The last continue step contained no tools. Use the current results and draft. Send the next tool batch now, using finish for final edits. Do not repeat the plan or announce future work.'
                            : undefined,
                ...(stalled || finishInspection
                  ? {
                      nextStep: finishInspection
                        ? n === unchangedPackagesTurn
                          ? 'The requested dependencies are already up to date. Use the existing dependencies and stage the source file edits now. If you cannot make an edit, explain the specific blocker.'
                          : 'Use the source already in context. Stage a concrete edit for the request now. If you cannot make the edit, explain the specific blocker.'
                        : repeatedCommand
                          ? 'Use the command result already in results. Make a concrete fix, try a different diagnostic that answers a specific question, or return answer with what you confirmed and what is still unresolved.'
                          : o.plan
                            ? 'You repeated prior observations. Use them to deliver the plan or ask a necessary question.'
                            : 'You repeated prior observations. Use the results now. Submit the actual edits with finish or request only new information.',
                    }
                  : {}),
                plan,
                ...(progressNote && progressNote !== plan ? { lastProgress: progressNote } : {}),
                ...(batch || outputRetry || largeBuild ? { batchTargetTokens: target } : {}),
                ...(outputRetry
                  ? {
                      outputCorrection:
                        'A previous response exceeded the output limit. Its tools did not run. Use smaller batches of complete files and concise code. Only staged files have been accepted.',
                    }
                  : {}),
                staged: changes.map((c) => (c.after ?? c.before)!.path),
                draftFiles: inContext(draftFiles),
                ...(completeContext
                  ? { sourceStatus: 'All current files are in results. No further inspection needed.' }
                  : o.compactContext && !writeOnly && changes.length
                    ? {
                        sourceStatus:
                          'Use read_file for the current text of staged files missing from draftFiles.',
                      }
                    : {}),
                results,
                diagnostics,
                callsLeft,
                toolsLeft: remaining,
              },
      )
      let response: unknown
      try {
        response = await o.call(input, writeOnly, prepare, batch, stage)
      } catch (error) {
        if (error instanceof OutputLimit && !o.plan && !prepare) {
          o.guard()
          if (!outputRetry && callsLeft > 1 && remaining > 0) {
            outputRetry = true
            groupError = 'The output was cut off. Write significantly shorter code for this group.'
            o.activity('Model output limit reached. Retrying with a smaller batch.')
            continue
          }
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
      const parsed = (prepare ? stepSchema(true, true, true) : schema).safeParse(response)
      if (finishPlan && (!parsed.success || parsed.data.kind === 'continue' || parsed.data.tools.length))
        return {
          kind: 'blocked',
          stopReason: 'The model did not return a final planning step.',
          reply: 'Rally stopped after inspecting the project. The plan is still pending.',
        }
      ensure(parsed.success, 'Invalid model action for this mode. No changes applied.')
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
      if (prepare && kind === 'plan') {
        ensure(!tools.length && message.trim() && !brokenReply(message), 'Invalid retry plan.')
        plan = message.trim().slice(0, 1200)
        o.activity('Plan · ' + plan)
        continue
      }
      if (kind === 'ask' && !tools.length && requestsFileRead(message, draft.paths)) {
        if (!recoveredRead && draft.paths.length && n + 1 < o.calls && remaining > 0) {
          recoveredRead = true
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
      if (kind === 'answer' || kind === 'ask' || kind === 'plan') {
        ensure(!tools.length && message.trim() && !brokenReply(message), 'Invalid assistant answer.')
        ensure(kind === 'ask' || !draft.changes.length, 'Incomplete draft. No changes applied.')
        if (draft.changes.length) {
          await compile()
          if (!errors.length) {
            const partial = await proposal('A question remains.')
            return { ...partial, reply: message + '\n\n' + partial.reply }
          }
          o.activity('Uncompilable draft discarded pending clarification')
        }
        return { kind, reply: message, suggestion }
      }
      if (kind === 'continue' && message.trim() && !brokenReply(message)) {
        progressNote = message.trim().slice(0, 600)
        o.activity((plan ? 'Progress · ' : 'Plan · ') + progressNote)
        if (!plan) plan = progressNote
      }
      // Some models announce the plan in a separate turn. Keep the current
      // draft and observations, and allow one correction within the normal limits.
      if (kind === 'continue' && !tools.length) {
        if (finishInspection) return await stopAfterRepeatedReads()
        if (callsLeft === 1) return await proposal('Agent call limit reached.')
        // A second empty step: check the draft instead of stopping blind, so it is offered as a
        // partial draft when it passes, or stopped with its real errors when it fails.
        if (retryTurn !== undefined) {
          if (draft.changes.length) return await proposal('The model stopped sending actions.')
          ensure(false, 'The model returned another empty step after a retry.')
        }
        ensure(remaining > 0, 'Tool limit reached.')
        retryTurn = n + 1
        o.activity('The model returned no actions. Retrying once.')
        continue
      }
      // A step that edits or runs something resets the empty-step allowance; reads do not, so a
      // model cannot alternate empty steps and reads forever.
      if (
        tools.some(
          (t) => !['read_file', 'list_files', 'search_files', 'get_diff', 'read_logs'].includes(t.tool),
        )
      )
        retryTurn = undefined
      // A bad lookup does not invalidate other observations. Any batch that
      // can change the draft still rolls back in full if an operation fails.
      const inspection = tools.every((t) =>
        ['read_file', 'list_files', 'search_files', 'get_diff', 'read_logs'].includes(t.tool),
      )
      if (tools.length > remaining) return await proposal('Tool limit reached.')
      const checkpoint = draft.fork()
      const observations = results.slice()
      const progress = new Set<string>()
      let failed = false
      let failureKey: string | undefined
      // Whether this step did more than re-read files, searches or diffs already in context.
      let fresh = false
      let reusedCommand = false
      let unchangedPackages = 0
      // Set when an edit in this batch was skipped; a finish then waits for the resent edit.
      let skippedEdit = false
      for (const t of tools) {
        o.guard()
        remaining--
        const current = t.tool === 'read_file' ? draft.sources.find((f) => f.path === t.path) : undefined
        const draftInContext =
          current && !stage && draftFiles.some((f) => f.path === current.path && f.text === current.text)
        const projectInContext =
          current && projectFiles.some((f) => f.path === current.path && f.text === current.text)
        const priorCommand =
          t.tool === 'run_command' &&
          lastCommand?.draft === draft &&
          lastCommand.version === draft.version &&
          lastCommand.result.command === t.command
            ? lastCommand.result
            : undefined
        if (
          !draftInContext &&
          !projectInContext &&
          !priorCommand &&
          !['search_files', 'list_files', 'get_diff'].includes(t.tool)
        )
          fresh = true
        const key = JSON.stringify([draft.version, t])
        progress.add(key)
        if (t.tool === 'compile') {
          await compile()
          // The diagnostics field already carries errors for the checked draft.
          remember({ tool: t.tool, success: errors.length === 0 })
          continue
        }
        if (t.tool === 'read_file') {
          // Use the inline copy only when it still matches the current draft.
          if (draftInContext) {
            draft.know([t.path])
            remember({
              tool: t.tool,
              path: t.path,
              result: { unchanged: true, note: 'The current text is in draftFiles.' },
            })
            o.activity('Reused ' + t.path)
            continue
          }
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
          // Writes invalidate observations for their path below. Reuse only
          // successful reads still in context, and refresh their eviction order.
          const cached = results.findIndex(
            (r) =>
              r.tool === 'read_file' &&
              r.path === t.path &&
              r.start === t.start &&
              r.end === t.end &&
              !r.error &&
              !r.truncated,
          )
          if (cached >= 0) {
            results = [...results.slice(0, cached), ...results.slice(cached + 1), results[cached]]
            o.activity('Reused ' + t.path)
            continue
          }
        }
        try {
          const version = draft.version
          const existed = 'path' in t && draft.sources.some((f) => f.path === t.path && !f.folder)
          let touched: string[] = 'path' in t ? [t.path] : []
          let result: unknown
          let skipped = false
          if (t.tool === 'add_package') {
            try {
              const dependency = draft.addPackage(t.name, await resolvePackage(t.name))
              result = dependency
              touched = ['package.json']
              if (dependency.unchanged) {
                unchangedPackages++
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
            if (priorCommand) {
              result = priorCommand
              reusedCommand = true
              o.activity('Reused command result · ' + commandLabel(t.command))
            } else {
              const output = await command(t.command)
              result = output
              touched = output.changed
            }
          } else if (t.tool === 'read_logs') {
            ensure(o.readLogs, 'This instant project has no running app. Use the errors field instead.')
            result = await o.readLogs()
          } else result = draft.run(t)
          if (draft.version !== version && touched.length) {
            results = results.filter(
              (r) =>
                !touched.includes(r.path!) &&
                !['get_diff', 'compile', 'search_files', 'list_files'].includes(r.tool),
            )
          }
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
            o.activity(shown + ('path' in t ? ' ' + t.path : 'name' in t ? ' ' + t.name : ''))
          remember({
            tool: t.tool,
            path: 'path' in t ? t.path : undefined,
            command: 'command' in t ? t.command : undefined,
            query: 'query' in t ? t.query : undefined,
            ...(t.tool === 'read_file' ? { start: t.start, end: t.end } : {}),
            ...(priorCommand ? { note: 'Reused the previous result from this draft.' } : {}),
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
                'Only this edit was skipped; the rest of the batch was kept. Resend just this edit, matching the current text in draftFiles or projectFiles exactly.',
            })
            skippedEdit = true
            continue
          }
          failureKey = key
          draft = checkpoint
          results = observations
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
      if (
        kind === 'finish' &&
        (skippedEdit || (reusedCommand && !fresh && !draft.changes.length && !message.trim()))
      )
        kind = 'continue'
      if (draft.version !== checkpoint.version) repeatedReads = 0
      else if (
        finishInspection &&
        !failed &&
        !skippedEdit &&
        (kind !== 'finish' || !draft.changes.length)
      ) {
        // Confirming an existing dependency can unblock the source edit without changing the draft.
        if (
          unchangedPackages > 0 &&
          unchangedPackages === tools.length &&
          unchangedPackagesTurn === undefined &&
          callsLeft > 1 &&
          remaining
        ) {
          unchangedPackagesTurn = n + 1
          // The next prompt reports the dependency outcome. Keep the source it needs to edit.
          results = observations
          continue
        }
        return await stopAfterRepeatedReads()
      }
      if (tools.length && !fresh && !reusedCommand && !o.plan && ++idle === 2)
        o.activity('Every file Rally asked for is already in its context. Asking for edits only.')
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
        if (
          o.compactContext &&
          !o.plan &&
          repeated &&
          inspection &&
          tools.some((t) => t.tool === 'read_file')
        ) {
          repeatedReads++
          if (stalled || callsLeft === 1 || !remaining) return await stopAfterRepeatedReads()
        }
        const commandLoop = tools.some((t) => t.tool === 'run_command') && (repeated || reusedCommand)
        const first = tools[0]
        const detail = 'path' in first ? first.tool + ' ' + first.path.slice(0, 180) : first.tool
        if (
          commandLoop &&
          !draft.changes.length &&
          ran.length &&
          ((stalled && repeated) || callsLeft === 1 || !remaining)
        )
          return {
            kind: 'blocked',
            stopReason: 'Repeated terminal diagnostics on the same draft.',
            reply:
              'Rally stopped after repeating a terminal diagnostic. The issue is still unresolved.\n\n' +
              'Recent results from the private workspace\n\n' +
              ran
                .slice(-4)
                .map((entry) => '- ' + entry)
                .join('\n'),
          }
        if (stalled && repeated)
          return await proposal(
            'The agent repeated prior steps without progress. Last batch began with ' + detail + '.',
          )
        if (repeated)
          o.activity('Repeated request · ' + detail + ' · Asking the model to use existing results')
        stalled = repeated || (commandLoop && !fresh)
        repeatedCommand = stalled && commandLoop
        for (const key of retained) seen.add(key)
        if (remaining === 0) return await proposal('Tool limit reached.')
        continue
      }
      // A finish without edits that only announces the work is not an answer. Ask once for edits.
      if (
        !draft.changes.length &&
        !tools.length &&
        !emptyFinish &&
        callsLeft > 1 &&
        remaining &&
        announcesWork(message)
      ) {
        emptyFinish = true
        o.activity('No edits received. Requesting a concrete change once.')
        continue
      }
      // Commands or inspection can show that nothing needs to change. Report what was checked
      // instead of failing the task.
      if (!draft.changes.length && (message.trim() || (ran.length && emptyFinish)))
        return {
          kind: 'answer',
          reply:
            (message.trim() || 'No file changes were needed.') +
            (ran.length ? '\n\nCommands run in a private copy: ' + ran.join(', ') + '.' : ''),
        }
      if (
        !draft.changes.length &&
        !tools.length &&
        !emptyFinish &&
        !results.at(-1)?.error &&
        callsLeft > 1 &&
        remaining &&
        results.some((r) => r.tool === 'read_file' && !r.error)
      ) {
        emptyFinish = true
        o.activity('No edits received. Requesting a concrete change once.')
        continue
      }
      ensure(draft.changes.length, 'The agent proposed no changes.')
      // Installing a package is rarely the whole task. Ask once for the code that uses it.
      const packagesOnly = draft.changes.every((c) =>
        /^package(-lock)?\.json$/.test((c.after ?? c.before)!.path),
      )
      if (packagesOnly && packagesOnlyTurn === undefined && callsLeft > 1 && remaining) {
        packagesOnlyTurn = n + 1
        o.activity('Only package.json changed. Asking once for the code that uses the packages.')
        continue
      }
      // A finish whose note says more work follows is an intermediate batch. Keep its edits and ask
      // for the rest before checking the draft.
      if (unfinished < 3 && callsLeft > 1 && remaining && promisesMore(finishNote)) {
        unfinished++
        unfinishedTurn = n + 1
        o.activity('The model said work remains. Asking it to finish the request.')
        continue
      }
      await compile()
      if (errors.length) continue
      // Check the passing draft against the request. Items it does not implement go back to the
      // model once, and the final verdict replaces the model's own account in the reply.
      if (o.review && reviews < 2 && reviewed !== draft.version && callsLeft > 1) {
        const items = await review()
        if (items) {
          verdict = items
          reviewed = draft.version
          gaps = items.filter((i) => i.status === 'missing' || i.status === 'partly')
          if (gaps.length && reviews < 2 && callsLeft > 2 && remaining) {
            reviewTurn = n + 1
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
    // Keep the draft when the task stops on a limit, a failed repair or its deadline, so the user
    // can continue from it. A cancellation or a read-only task keeps nothing.
    const timedOut = !!o.timedOut?.()
    if (!o.plan && draft.changes.length && (e instanceof Problem || timedOut))
      return stopped(timedOut ? 'The task reached its time limit.' : (e as Error).message)
    throw e
  }
}
