import type { z } from 'zod'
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
import { autofix, culprit, missingHint } from './autofix.ts'
import {
  callHints,
  libraryFacts,
  lookupCommand,
  readLookup,
  typeHints,
  wanted,
  type Declared,
} from './declarations.ts'
import { brokenReply } from './replies.ts'
import { Draft, Skipped, stepSchema, type Tool } from './tools.ts'
import { fingerprint, type Check } from './compile.ts'
import { BadReply, BudgetLimit, OutputLimit, estimateTokens, logFault, trimResults } from './budget.ts'
import { Deprecated, packageNotes, type Resolved } from './packages.ts'
import { focusPaths, type TaskContext } from './memory.ts'
import { errorText, failures as parseErrors, listErrors } from './test-output.ts'
import { installed, isBareInstall, isCheck, isServer } from './commands.ts'
import { errorView, joined, lockfile, outlined, typesIn, viewOf, type Range, type View } from './view.ts'
import {
  BuildPlan,
  appRequest,
  freshApp,
  mendParts,
  repairTools,
  reviewSchema,
  reviseTools,
  rewriteTools,
  stageSchema,
  type CallStage,
  type Stage,
} from './build-plan.ts'
import type { AskHelper, HelperAnswer } from './helper.ts'
import type { Finding, Investigation } from './investigate.ts'
import {
  announcesEdits,
  blankCanvas,
  declaredGlobals,
  drawsItself,
  errorGroups,
  firstError,
  importedFiles,
  syntaxError,
  importHint,
  nestedHooks,
  promisesMore,
  readsForQuestion,
  reportsProblem,
  requestsFileRead,
  severalParts,
  unconnected,
  withoutStrictMode,
} from './heuristics.ts'

const readTools = new Set<string>(['read_file', 'list_files', 'search_files', 'get_diff', 'read_logs'])

type CommandOutput = {
  exitCode: number | null
  timedOut: boolean
  output: string
  install?: { command: string; exitCode: number | null; output: string }
  files: { path: string; text: string }[]
  deletes: string[]
  seconds: number
}
type CommandObservation = Partial<
  Pick<CommandOutput, 'exitCode' | 'timedOut' | 'output' | 'install'>
> & {
  command: string
  changed?: string[]
  rejected?: string[]
  // Why the command was answered without running it.
  note?: string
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
// What one model call cost, as Bedrock counted it.
export type Spent = { input: number; output: number }
// One step of a task's working log, kept for later turns of the conversation. It stays on the server.
export type Step = {
  note?: string
  // The kind of call, when it was not an ordinary step.
  stage?: string
  tools?: string[]
  saw?: unknown[]
  check?: string
  tokens?: Spent
}
// A task's log stays under this many characters; the oldest steps go first.
const stepLogChars = 150_000
// One tool result sent to the model, in characters of JSON. Longer results are cut.
const resultChars = 24_000
// Tokens of project text one request may hold: files the task is about, files the model opened to plan
// or chat, and the code around errors in a repair.
const stepFiles = 11_000
const neededFiles = 20_000
const readingFiles = 26_000
const repairFiles = 14_000
// The whole files a search for a cause may read.
const mendFiles = 16_000
const app = 'src/App.tsx'
// Steps that a file stays in view after it was opened or last changed.
const inView = 4
// A draft with fewer changed lines than this is reviewed only when the request has several parts.
const smallEdit = 120
// Longer files are changed by edits. Writing one again would fill the reply.
const longestRewrite = 600
// A longer request than this has many parts, however it is written.
const longRequest = 1500
// With fewer tokens left than this, the task is told to finish with what matters most.
const nearlySpent = 45_000
// Steps that leave a failing draft unchanged before Rally takes a fresh look at the error, and before
// it stops because that did not help either.
const circling = 3
const stuckSteps = 7
// Steps that only read before the investigator, when it is on, looks for the cause instead.
const searching = 3
type Options = {
  plan: boolean
  base: Source[]
  scope: string[]
  context: TaskContext
  calls: number
  tools: number
  repairs: number
  // Send input, the whole state of the task as JSON, and return the step. final marks a step that must
  // end the task. A stage is a call with its own response format. used receives what the call cost.
  call: (
    input: string,
    options: {
      final: boolean
      stage?: CallStage
      act?: boolean
      used: (spent: Spent) => void
    },
  ) => Promise<unknown>
  // Tokens this task may still use.
  tokensLeft?: () => number
  // Ask a small, fast model to make one decision. Everything works without an answer.
  ask?: AskHelper
  // Have a second agent find something out in the code. Undefined when it found nothing.
  investigate?: (
    input: Pick<Investigation, 'question' | 'request' | 'errors' | 'sources'>,
  ) => Promise<Finding | undefined>
  outputTokens?: number
  check: Check
  // False for workspace projects, whose servers cannot be checked by bundling.
  verify?: boolean
  // Answer in one call without tools.
  chat?: boolean
  // Input tokens allowed per model call. Project files may use half of it.
  contextTokens: number
  // Workspace projects only: the current published version of an npm package, and its types package.
  resolvePackage?: (name: string) => Promise<Resolved>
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
  // A repair of an app that was seen broken has to change something, too.
  const mustEdit = !!o.context.suspects?.length
  const retryEdit = !!o.context.retry?.editGoal || mustEdit
  const schema = stepSchema(o.plan, false, retryEdit)
  const focus = focusPaths(o.context, draft.paths)
  const brief = o.context.resume?.goal ?? o.context.retry?.editGoal ?? o.context.request
  // Room for project text in one request. Small context windows give it at most half.
  const fileRoom = (tokens: number) => Math.min(tokens, Math.floor(o.contextTokens / 2))
  // Files and line ranges in view, the latest first, and the step that opened each.
  let opened = new Map<string, { lines: Range[] | true; at: number }>()
  let stepNumber = 0
  // The files the current message shows whole.
  let shownWhole = new Set<string>()
  // Files the request names stay in view until this task rewrites them.
  const rewritten = new Set<string>()
  if (o.resume?.length && !o.plan && !o.chat) {
    const skipped = draft.restore(o.resume)
    o.activity(
      'Continuing from the unfinished draft · ' +
        (o.resume.length - skipped.length) +
        ' changed files' +
        (skipped.length ? ' · skipped read-only ' + skipped.join(', ') : ''),
    )
  }
  // The working log: what each step said, called, saw and checked. Writes keep only their path and
  // whether they changed anything; long results are cut.
  let step: Step | undefined
  let logged = 0
  // Chat is a normal conversation: one model call with no tools, no draft and no checks.
  if (o.chat) {
    o.guard()
    const response = await o.call(
      JSON.stringify({
        ...viewOf(draft.sources, {
          open: new Map(),
          focus,
          request: o.context.request,
          budget: fileRoom(readingFiles),
        }),
        earlier: o.context.earlier,
        recent: o.context.recent,
        ...o.context,
        paths: draft.paths,
      }),
      { final: false, stage: { type: 'chat' }, used: (tokens) => record({ stage: 'chat', tokens }) },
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
  // Everything this task did, one line per step. It replaces the earlier messages, which are never sent
  // again, so it has to say what changed, what each command returned and what the checks found.
  const journal: string[] = o.context.resume?.log?.slice(-12) ?? []
  const jot = (line: string) => {
    journal.push(line.replace(/\s+/g, ' ').slice(0, 360))
    if (journal.length > 40) journal.splice(1, 1)
  }
  // What the last step's tools returned. The next message sends it once.
  let results: { tool: string; path?: string; [key: string]: unknown }[] = []
  let omitted = 0
  // What the investigator found. It stays in every message, because nobody looks it up again.
  let finding: Finding | undefined
  let investigated = false
  const resultBytes = 36_000
  let plan = '',
    remaining = o.tools,
    attempts = 0,
    checked = -1,
    errors: Diagnostic[] = []
  // Failed checks so far, and how many errors the last one found. Only repairs that do not help count
  // toward the limit.
  let failed = 0
  // The fewest errors any check of this draft left. Falling below it is progress.
  let fewest = Infinity
  // What the installed packages declare for the names in the last errors.
  let declared: Declared[] = []
  let lastCount = Infinity
  let hadSyntax = false
  // Whether the model called the draft complete. Once its errors are fixed, it goes on to review.
  let claimed = false
  // The draft whose repair did not work out. A normal step, with every tool, takes over.
  let repairMissed = -1
  // The draft before the repair being checked, to go back to when the repair made things worse.
  let undo: { draft: Draft; errors: Diagnostic[]; rewrote?: string[] } | undefined
  // Files whose last repair was undone or missed, and how often each file was rewritten.
  const stubborn = new Set<string>()
  const rewrites = new Map<string, number>()
  // A continued draft starts with the errors it stopped on, so the first step can fix them.
  if (o.resume?.length && o.resumeErrors && draft.changes.length) {
    errors = parseErrors(o.resumeErrors, draft.paths)
    checked = draft.version
    lastCount = errors.length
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
  let asked = 0
  // The opinion on the draft last looked at.
  let advice: HelperAnswer<'unstick'> | undefined
  let suggestion: string | undefined
  let builds = 0
  // What the model should do differently in its next step. Sent until a step comes back.
  let correction: string | undefined
  let recoveredRead = false
  // Set after a step without tools, until one edits or runs something.
  // Steps without any tool since the last edit.
  let empties = 0
  // Files it tried to change without permission, one entry for each try.
  const refused: string[] = []
  // Every file it asked for in this task, the latest last.
  const visited = new Set<string>()
  // Set when a finish changed nothing. Asked once per task.
  let askedForEdits = false
  // Whether a step tried to edit files, even if the text came out identical.
  let attempted = false
  // Set when a finish staged only package changes. Asked once per task.
  let askedForCode = false
  let askedToConnect = false
  let askedForCanvas = false
  let askedForStart = false
  let settled = false
  // Steps left that look for a cause in whole files: at once when the running app is broken, and one
  // time when small repairs do not get a draft past its checks.
  let mends = mustEdit ? 3 : 0
  let mended = mustEdit
  // The cause it named last.
  let guess = ''
  // Files it asked to see.
  let toShow: string[] = []
  // Consecutive steps whose tools only re-read what is already in context.
  let idle = 0
  // The last step only asked for files that its message already showed in full.
  let reread = false
  // The latest review of the draft against the request, and the items it found not done.
  let reviews = 0
  let verdict: z.infer<typeof reviewSchema>['items'] | undefined
  // Items worked on after the review, which looked at the draft before that.
  let redone = new Set<string>()
  let reviewed = -1
  // The last reply was cut off, and what it finished was kept.
  let cutShort = false
  // Files the request names that are still to be written again, a group of them in each call. Models
  // change a few of many files, say that they changed them all and then go in circles. Given the files
  // one group at a time they do the work.
  let revising: string[] = []
  // Files the request names that are too long to write again in one reply. They are changed by edits.
  let tooLong: string[] = []
  let revised = false
  let revisionMisses = 0
  // What a review found missing in them.
  let missing: string | undefined
  // How many files the request names were still unchanged when the model last said it was finished.
  let leftBefore = Infinity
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
    const shown = commandLabel(text)
    // Some commands never help here. Answer them without running anything.
    if (isServer(text)) {
      o.activity('Skipped ' + shown + ' · servers cannot run here')
      return {
        command: text,
        note: 'Not run: it starts a server that never ends. The team runs the app with Run after your changes are applied. Checks run when you finish.',
      }
    }
    if (isBareInstall(text) && draft.changes.some((c) => c.after?.path === 'package.json')) {
      o.activity('Skipped ' + shown + ' · dependencies install with the checks')
      return {
        command: text,
        note: 'Not needed: the checks and the next Run install everything in package.json.',
      }
    }
    // The project's own checks report type errors that a build alone hides, and need no command.
    if (o.verifyCommand?.(draft.sources) && draft.changes.length && isCheck(text)) {
      await compile(false)
      return {
        command: text,
        note: errors.length
          ? 'The project checks failed. errors lists everything they found.'
          : 'typecheck, test and build all pass on the current draft. Finish if nothing is left to do.',
      }
    }
    ensure(++commands <= 8, 'Command limit reached for this task. Finish with the current draft.')
    o.guard()
    o.activity('Running ' + shown)
    const r = await o.runCommand(
      draft.sources.filter((f) => !f.folder).map(({ path, text }) => ({ path, text })),
      text,
    )
    o.guard()
    const { changed, rejected } = draft.applyCommand(r.files, r.deletes)
    if (r.exitCode === 0)
      for (const name of installed(text))
        await addTypes(name, await resolvePackage(name).catch(() => {}))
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
  // A package without its own types fails every type check until its types are there too.
  async function addTypes(name: string, found: Resolved | void) {
    o.guard()
    const manifest = draft.sources.find((f) => f.path === 'package.json')?.text ?? ''
    if (
      !found?.types ||
      !manifest.includes('"typescript"') ||
      manifest.includes(`"${found.types.name}"`)
    )
      return
    try {
      draft.addPackage(found.types.name, found.types.version, true)
      o.activity('Added package ' + found.types.name + ' · types for ' + name)
      return found.types.name
    } catch (e) {
      if (!(e instanceof Problem)) throw e
    }
  }
  // Pin a package at its current version, with its types.
  async function addPackage(name: string) {
    const found = await resolvePackage(name)
    const result = draft.addPackage(name, found.version, name.startsWith('@types/'))
    return { ...result, types: await addTypes(name, found) }
  }
  function resolvePackage(name: string) {
    ensure(
      o.resolvePackage,
      'This instant project cannot install npm packages. Suggest starting a React + Vite project, or use CSS instead.',
    )
    o.guard()
    return o.resolvePackage(name)
  }
  // counts is false for a check the model asked for while still working, which is not a repair.
  async function compile(counts = true) {
    if (checked === draft.version) return
    ensure(draft.changes.length, 'There are no draft changes to compile.')
    for (const { from, to } of draft.renameJsx()) {
      o.activity(`Renamed ${from} to ${to} · it contains JSX`)
      jot(`The server renamed ${from} to ${to}, because it contains JSX`)
    }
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
    ensure(builds <= o.repairs * 4 + 6, 'Private compilation limit reached.')
    o.guard()
    o.activity(command ? 'Checking a private copy · ' + command : 'Compiling private draft')
    const changed = draft.changes.flatMap((c) => (c.after && !c.after.folder ? [c.after.path] : []))
    const inspectDraft = async () => [
      ...(await o.check(draft.sources, changed)),
      ...draft.sources
        .filter((f) => changed.includes(f.path))
        .flatMap((f) => [...nestedHooks(f), ...declaredGlobals(f, draft.sources)]),
    ]
    errors = await inspectDraft()
    o.guard()
    // Fix what follows from the errors alone, then check again. Both are free.
    for (let round = 0; errors.length && round < 4; round++) {
      const fixes = autofix(draft.sources, errors, new Set(changed))
      if (!fixes.length) break
      for (const { path, text } of fixes) draft.amend(path, text)
      const notes = fixes.flatMap((f) => f.notes.map((note) => `${f.path}: ${note}`))
      o.activity(`Fixed without the model · ${notes.slice(0, 6).join(' · ')}`)
      jot('The server fixed ' + notes.join('; '))
      errors = await inspectDraft()
      o.guard()
    }
    checked = draft.version
    lastCheck = command
    record({
      check:
        (command ?? 'compile') + (errors.length ? ' failed: ' + listErrors(errors, 1500) : ' passed'),
    })
    const files = [...new Set(errors.flatMap((e) => e.path ?? []))]
    jot(
      errors.length
        ? `Checks failed with ${errors.length} ${errors.length === 1 ? 'error' : 'errors'}` +
            (files.length ? ' in ' + files.slice(0, 6).join(', ') : '')
        : 'Checks passed.',
    )
    const found = errorGroups(errors)
    // Fewer errors of a kind is progress, not a circle.
    survived = [...found].flatMap(([key, { count, text }]) =>
      count >= (lastErrors.get(key)?.count ?? Infinity) ? [text] : [],
    )
    lastErrors = found
    stuck = -1
    if (!errors.length) {
      undo = undefined
      o.activity(command ? 'Checks passed' : 'Private bundle compiled successfully')
    } else {
      failures = [...new Set([...failures, ...[...found.values()].map((e) => e.text)])].slice(-12)
      const first = errors[0]
      o.activity(
        [
          command ? 'Checks failed' : 'Compilation failed',
          errors.length > 1 && errors.length + ' errors',
          first.path,
          first.line,
          first.message.slice(0, 300),
        ]
          .filter(Boolean)
          .join(' · '),
      )
      // Fewer errors, or only new ones, means the last repair worked. TypeScript reports no type errors
      // until the syntax is right, so meeting them for the first time is progress whatever their number.
      const syntax = errors.some((e) => syntaxError.test(e.message))
      const before = undo
      undo = undefined
      // New declarations in a rewritten file can add errors to its callers, which come next. What
      // matters then is whether the file itself got better.
      const own = (list: Diagnostic[]) =>
        list.filter((e) => before!.rewrote!.includes(e.path ?? '')).length
      const better = before?.rewrote && own(errors) < own(before.errors)
      if (
        before &&
        (syntax
          ? !hadSyntax
          : !hadSyntax && !better && errors.length > lastCount + (before.rewrote ? 0 : 2))
      ) {
        o.activity('That repair made it worse. Undoing it.')
        jot(
          `That repair caused ${errors.length} errors, such as ${first.message.slice(0, 100)}, so it was undone`,
        )
        for (const path of new Set(before.errors.flatMap((e) => e.path ?? []))) stubborn.add(path)
        const version = draft.version + 1
        draft = before.draft
        draft.version = checked = version
        errors = before.errors
        lastErrors = errorGroups(errors)
        survived = [...lastErrors.values()].map((e) => e.text)
        failed++
        attempts++
        limitRepairs()
        return
      }
      if (hadSyntax && !syntax) {
        attempts = failed = 0
        fewest = Infinity
      } else if (counts) {
        failed++
        // Only repairs in a row that do not help count toward the limit.
        if (errors.length < fewest) attempts = 0
        else if (!better && errors.length >= lastCount && survived.length) attempts++
      }
      if (!syntax) fewest = Math.min(fewest, errors.length)
      hadSyntax = syntax
      lastCount = errors.length
      if (counts) limitRepairs()
      await lookUp()
    }
  }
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
        // A review replaces the model's own account, which can overstate the work.
        (verdict ? '' : finishNote ? ' ' + finishNote : '') +
        (unchangedFiles().length
          ? ` **Not changed, although the request names them:** ${unchangedFiles()
              .map((path) => '`' + path + '`')
              .join(', ')}.`
          : '') +
        (o.verify === false
          ? ' Not compiled or run. Press Run to check the result.'
          : o.verifyCommand
            ? lastCheck
              ? ' `' + lastCheck + '` passed in a private copy.'
              : ' Not checked: the project has no typecheck, test or build script.'
            : ' The draft compiled successfully. Browser behavior and TypeScript types were not checked.') +
        checklist(),
    }
  }
  // The review as a Markdown list. Work done after it is said to be unreviewed, never ticked.
  function checklist() {
    if (!verdict) return ''
    return (
      '\n\n**Checked against your request** (from the code only)\n' +
      verdict
        .map((i) => {
          if (redone.has(i.item) && draft.version !== reviewed)
            return `- ↻ ${i.item} — worked on after the review, not reviewed again`
          // Code cannot show that something looks or feels right, so it gets no tick.
          if (i.status === 'done' && i.visual) return `- ○ ${i.item} — in the code, not tried out`
          return '- ' + (marks[i.status] ?? '•') + ' ' + i.item + (i.note ? ' — ' + i.note : '')
        })
        .join('\n')
    )
  }
  // Files the request names one by one that the draft leaves alone, when that is most of them. One or
  // two may be there for reference.
  function unchangedFiles(few = false) {
    if (build) return []
    // A name with a line number, as in a stack trace, says where something happened.
    const named = draft.paths.filter((path) => {
      const name = path
        .split('/')
        .at(-1)!
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return (
        !lockfile.test(path) && new RegExp(`(?<![\\w.-])${name}(?![\\w-]|\\.\\w|:\\d)`, 'i').test(brief)
      )
    })
    const changed = new Set(draft.changes.flatMap(({ before, after }) => [before?.path, after?.path]))
    const left = named.filter((path) => !changed.has(path))
    return left.length >= 2 && (few || left.length > named.length / 2) ? left : []
  }
  const textOf = (path: string) => draft.sources.find((f) => f.path === path && !f.folder)?.text
  // Whether a model can return this file whole, with room for changes, JSON escapes and its reasoning.
  function fitsReply(text = '') {
    return (
      !!text && text.split('\n').length <= longestRewrite && estimateTokens(text) * 1.5 <= replyTokens
    )
  }
  // Hand out the files that are left, once in a task. False when they are not suited for it.
  function distribute(left: string[], least = 2) {
    if (revised || o.plan || left.length < least) return false
    const fixed = new Set(draft.readOnlyPaths)
    const suited = left.filter(
      (path) => textOf(path) && !fixed.has(path) && /\.(?:[cm]?[jt]sx?|css|html|vue|svelte)$/.test(path),
    )
    const fit = suited.filter((path) => fitsReply(textOf(path)))
    if (suited.length < least || fit.length < 2) return false
    revised = true
    tooLong = suited.filter((path) => !fit.includes(path))
    revising = fit
    leftBefore = left.length
    o.activity(`Still to change: ${fit.join(', ')}. Taking them a group at a time.`)
    return true
  }
  // The next files to revise, as many as fit a reply. A file comes after the ones it uses.
  function nextRevision() {
    const waiting = [...revising]
    const group: string[] = []
    let room = Math.min(replyTokens * 0.6, 9000) / (overflows + 1)
    while (waiting.length) {
      const next = waiting.findIndex(
        (path) =>
          !importedFiles(draft.sources, path).some((used) => used !== path && waiting.includes(used)),
      )
      const [path] = waiting.splice(Math.max(0, next), 1)
      room -= estimateTokens(draft.sources.find((f) => f.path === path)?.text ?? '') * 1.3 + 200
      if (group.length && room < 0) break
      group.push(path)
    }
    return group
  }
  function reviseMessage(paths: string[]) {
    const files = draft.sources
      .filter((f) => paths.includes(f.path))
      .map(({ path, text }) => ({ path, text }))
    const near = new Set([
      ...revising,
      ...draft.changes.flatMap((c) => c.after?.path ?? []),
      ...paths.flatMap((path) => importedFiles(draft.sources, path)),
      ...draft.sources.flatMap((f) =>
        importedFiles(draft.sources, f.path).some((path) => paths.includes(path)) ? [f.path] : [],
      ),
    ])
    const outline = draft.sources
      .filter((f) => near.has(f.path) && !paths.includes(f.path))
      .flatMap((f) => outlined(f))
    know({ files, outline })
    return {
      files,
      outline,
      projectGuidance: o.context.projectGuidance,
      request: brief,
      packageNotes: notes(),
      done: draft.changes.map((c) => (c.after ?? c.before)!.path),
      later: revising.filter((path) => !paths.includes(path)),
      currentGroup: paths,
      missing,
      correction: groupError ?? replyProblem,
    }
  }
  const changedLines = () =>
    draft.changes.reduce((n, { before, after }) => {
      if (lockfile.test((after ?? before)!.path)) return n
      const { removed, added } = lineChanges(before?.text ?? '', after?.text ?? '')
      return n + Math.max(removed.length, added.length)
    }, 0)
  // The reviewer sees the request and the actual changes, never the model's own account of them. A new
  // file is sent once, an edited one only as its changed lines, without indentation.
  async function review() {
    reviews++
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
          request: brief,
          notShown: notShown.size ? [...notShown] : undefined,
          checks: lastCheck ? lastCheck + ' passed' : checked === draft.version ? 'passed' : 'not run',
        }),
        {
          final: false,
          stage: { type: 'review' },
          used: (tokens) => record({ stage: 'review', tokens }),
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
    const hints = errors.flatMap((e) => importHint(e, draft.sources) ?? [])
    // An opinion costs about as much as a repair. A hint worked out from the project is more reliable.
    if (!o.ask || asked >= 2 || hints.length) return
    asked++
    const error = listErrors(errors, 2000, draft.sources)
    const sources = draft.sources.filter((f) => !f.folder && !lockfile.test(f.path))
    // The code around the errors and the outlines of what it imports, as in a repair.
    const open = errorView(sources, errors, new Set())
    // Some tools name the file only in their output.
    if (!open.size) for (const f of sources) if (error.includes(f.path)) open.set(f.path, true)
    const { files } = viewOf(sources, {
      open,
      focus: [],
      request: '',
      budget: 3500,
      only: true,
    })
    const opinion = await o.ask('unstick', {
      error,
      files,
      paths: draft.paths.slice(0, 400),
      failedBefore: failures.filter(
        (text) => !error.includes(text.slice(text.indexOf(': ') + 2).replace(/^TS\d+: /, '')),
      ),
      tried: [
        ...journal.slice(-10),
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
      'What you believed about this error is wrong, so change your approach: stop inspecting, trust the text of the error and any hint, and make a different edit now.' +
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
      checkOutput: failure && errorText(errors),
      reply:
        'Stopped before finishing: ' +
        reason.replace(/[.\s]+$/, '') +
        '. The unfinished draft changes ' +
        paths.join(', ') +
        (remainingErrors
          ? ' and does not pass checks yet: ' +
            remainingErrors +
            (errors.length > 1 ? ` (and ${errors.length - 1} more)` : '') +
            '.'
          : current
            ? ' and passes checks, but the task is incomplete.'
            : ' and was not checked.') +
        (progressNote ? ' Last progress: ' + progressNote.slice(0, 300) : '') +
        ' Press Continue or say "continue" to pick up from this draft.',
    }
  }
  const inspect = (path: string, lines: Range[] | true) => {
    const before = opened.get(path)
    opened.delete(path)
    const kept =
      lines === true || before?.lines === true
        ? true
        : joined([...(before?.lines ?? []), ...lines], Number.MAX_SAFE_INTEGER)
    // Newest first, so it is the last to lose its place when there is not enough room.
    opened = new Map([[path, { lines: kept, at: stepNumber }], ...opened])
  }
  // Move the line ranges in view along with an edit, or drop a file from view once it was rewritten:
  // its outline is enough, and the model just wrote the rest.
  function follow(path: string, before: string | undefined, after: string | undefined) {
    const view = opened.get(path)
    if (after === undefined || before === undefined) return void opened.delete(path)
    const old = before.split('\n'),
      now = after.split('\n')
    const { removed } = lineChanges(before, after)
    if (removed.length > old.length * 0.5) {
      rewritten.add(path)
      return void opened.delete(path)
    }
    if (!view) return
    view.at = stepNumber
    if (view.lines === true) return
    let same = 0
    while (same < old.length && old[same] === now[same]) same++
    const moved = now.length - old.length
    view.lines = view.lines.map(([start, end]) => [
      start > same + 1 ? Math.max(1, start + moved) : start,
      end > same ? Math.max(1, end + moved) : end,
    ])
  }
  // The project text this step needs. What it shows stays in view for the next few steps.
  function look(): View {
    const expired = o.plan ? Infinity : inView
    for (const [path, view] of opened) if (stepNumber - view.at > expired) opened.delete(path)
    if (failing())
      for (const [path, lines] of errorView(
        draft.sources,
        errors,
        new Set(survived.length ? errorPaths() : []),
      ))
        inspect(path, lines === true ? true : lines)
    const view = viewOf(draft.sources, {
      open: new Map([...opened].map(([path, { lines }]) => [path, lines])),
      focus: focus.filter((path) => !rewritten.has(path)),
      // After a review the missing items say which files matter.
      request: correction ?? o.context.resume?.message ?? brief,
      budget: fileRoom(o.plan ? readingFiles : stepFiles),
      most: fileRoom(o.plan ? readingFiles : neededFiles),
    })
    for (const { path, lines } of view.files.toReversed()) {
      if (opened.has(path)) continue
      const range = /^(\d+)-(\d+)/.exec(lines ?? '')
      inspect(path, range ? [[Number(range[1]), Number(range[2])]] : true)
    }
    know(view)
    return view
  }
  function know(view: View) {
    shownWhole = new Set(view.files.flatMap((f) => (f.lines ? [] : [f.path])))
    draft.know(
      [...shownWhole],
      [...view.files, ...view.outline].map((f) => f.path),
    )
  }
  // The files to change: those with errors, or the file that lacks what the error asks for.
  const blamed = (e: Diagnostic) => culprit(e, draft.sources) ?? e.path
  const errorPaths = () => [...new Set(errors.flatMap((e) => blamed(e) ?? []))]
  // The first request also carries the logs of the running app. read_logs returns them again.
  function context() {
    const { app, resume, suspects, ...rest } = o.context
    return {
      ...(stepNumber <= 1 ? { app } : {}),
      ...rest,
      // Its log is part of this task's own.
      resume: resume && { ...resume, log: undefined },
    }
  }
  // The whole message for a step: the project text it needs, the request and where the task stands.
  function stepMessage(callsLeft: number, target: number) {
    const hints = failing() ? hintsFor(errors) : []
    const nearly = !o.plan && (o.tokensLeft?.() ?? Infinity) < nearlySpent
    return {
      ...look(),
      paths: draft.paths,
      earlier: o.context.earlier,
      recent: o.context.recent,
      ...context(),
      readOnlyPaths: o.plan || !draft.readOnlyPaths.length ? undefined : draft.readOnlyPaths,
      focus: focus.length ? focus : undefined,
      log: journal.length ? journal : undefined,
      staged: o.plan ? undefined : draft.changes.map((c) => (c.after ?? c.before)!.path),
      results: results.length ? results : undefined,
      omitted: omitted
        ? omitted + ' results did not fit in this message. Request fewer files at once.'
        : undefined,
      diagnostics: failing() ? listErrors(errors, 6000, draft.sources) : undefined,
      hints: hints.length ? [...new Set(hints)] : undefined,
      finding,
      secondOpinion: freshOpinion(),
      correction,
      nextStep:
        circle() ??
        (nearly
          ? 'This task is almost out of tokens. Return finish now with the edits that matter most, and name in message what is left out.'
          : stalled
            ? o.plan
              ? 'You repeated earlier steps. Use what they returned to deliver the plan or ask a necessary question.'
              : 'You repeated earlier steps. Use what they returned. Submit the actual edits with finish or request only new information.'
            : idle >= 2 || reread
              ? 'Every file you asked for is already in this message. ' +
                (o.plan ? 'Deliver the plan now.' : 'Make the edits now.')
              : looks >= 3 && !o.plan
                ? 'Your last ' +
                  looks +
                  ' steps only read or searched. If you have what you need, act now: make the edit, answer the question, or return finish if the staged work is complete.'
                : undefined),
      packageNotes: o.plan ? undefined : notes(),
      batchTargetTokens: overflows || largeBuild ? target : undefined,
      outputCorrection: overflows
        ? 'Your last response exceeded the output limit and was discarded. None of its tools ran. Send fewer files in this step and the rest in later steps.'
        : cutShort
          ? 'Your last response was cut off. Its complete actions ran, as log says, and the one being written was lost. Send that one and the rest now, in smaller steps.'
          : undefined,
      replyProblem,
      callsLeft,
      toolsLeft: remaining,
    }
  }
  // Whether a small request with only the errors and the code around them can fix the draft. Without a
  // place in the code, or when a file is missing, the model needs the whole picture.
  function repairable() {
    if (o.plan || !failing() || repairMissed === draft.version) return false
    const paths = new Set(draft.paths)
    const fixed = new Set(draft.readOnlyPaths)
    return errors.every(
      (e) =>
        e.path &&
        paths.has(e.path) &&
        !fixed.has(e.path) &&
        (!/Cannot find module '\.|Could not resolve|Cannot import/.test(e.message) ||
          !!importHint(e, draft.sources)),
    )
  }
  // Files to write again as a whole. The model is good at writing a file and poor at patching one in many
  // places, so this is for files with several errors, or whose small repair did not work. Only files this
  // task wrote qualify: anyone else's code is changed by edits alone.
  function rewritable() {
    if (o.plan || !failing()) return []
    const mine = new Map(
      draft.changes.flatMap(({ before, after }) =>
        after && !after.folder && (!before || rewritten.has(after.path))
          ? [[after.path, after.text] as const]
          : [],
      ),
    )
    const heavy = errorPaths().filter((path) => {
      const text = mine.get(path)
      if (!fitsReply(text) || (rewrites.get(path) ?? 0) >= 2) return false
      const own = errors.filter((e) => blamed(e) === path)
      return (
        own.length >= 4 ||
        stubborn.has(path) ||
        (repairMissed === draft.version && own.length > 0) ||
        (survived.length > 0 && own.some((e) => syntaxError.test(e.message)))
      )
    })
    // A file comes after those it imports, whose declarations may still change.
    const first = heavy.filter(
      (path) =>
        !importedFiles(draft.sources, path).some((used) => used !== path && heavy.includes(used)),
    )
    let room = Math.min(replyTokens * 0.7, 8000) / (overflows + 1)
    return (first.length ? first : heavy).filter((path, i) => {
      room -= estimateTokens(mine.get(path)!) * 1.2
      return !i || room > 0
    })
  }
  const hintsFor = (list: Diagnostic[]) => [
    ...new Set([
      ...list.flatMap((e) =>
        [importHint(e, draft.sources) ?? [], missingHint(e, draft.sources) ?? []].flat(),
      ),
      ...callHints(list, draft.sources).map((c) => c.hint),
      ...typeHints(list, draft.sources),
      ...libraryFacts(list, declared),
    ]),
  ]
  // Look up what the packages really declare for the names in the errors, so the model need not guess.
  async function lookUp() {
    const want = wanted(errors, draft.sources)
    if (!o.runCommand || !want.packages.length || !(want.types.length || want.calls.length)) return
    try {
      const { output } = await o.runCommand(draft.sources, lookupCommand(want))
      declared = readLookup(output)
    } catch (e) {
      // It only adds facts. The repair goes on without them.
      if (!(e instanceof Problem)) logFault(e)
    }
    o.guard()
  }
  const notes = () => packageNotes(draft.sources.find((f) => f.path === 'package.json')?.text)
  function rewriteMessage(paths: string[]) {
    const files = draft.sources
      .filter((f) => paths.includes(f.path))
      .map(({ path, text }) => ({ path, text }))
    const used = new Set(paths.flatMap((path) => importedFiles(draft.sources, path)))
    const outline = draft.sources
      .filter((f) => used.has(f.path) && !paths.includes(f.path))
      .flatMap((f) => outlined(f))
    know({ files, outline })
    // Errors in the files that use these say what those expect from them.
    const callers = errors.filter(
      (e) =>
        e.path &&
        !paths.includes(blamed(e)!) &&
        importedFiles(draft.sources, e.path).some((path) => paths.includes(path)),
    )
    const own = errors.filter((e) => paths.includes(blamed(e)!))
    const hints = hintsFor(own)
    return {
      files,
      outline,
      contract: build?.outline?.contract,
      plan: build?.outline?.files
        .filter((f) => paths.includes(f.path))
        .map(({ path, purpose, exports }) => ({ path, purpose, exports })),
      errors: listErrors(own, 6000, draft.sources),
      errorsInCallers: callers.length ? listErrors(callers, 2500, draft.sources) : undefined,
      hints: hints.length ? hints : undefined,
      packageNotes: notes(),
      currentGroup: paths,
      correction: groupError ?? replyProblem,
    }
  }
  // The errors, the code around them and the outlines of the files that code uses. Nothing else.
  function repairMessage() {
    const open = errorView(draft.sources, errors, new Set(survived.length ? errorPaths() : []))
    for (const path of errorPaths()) if (!open.has(path)) open.set(path, true)
    // A call that does not match its function may be wrong at either end, so show both.
    for (const { path, line } of callHints(errors, draft.sources))
      if (open.get(path) !== true)
        open.set(path, [...((open.get(path) as Range[] | undefined) ?? []), [line - 1, line + 5]])
    const view = viewOf(draft.sources, {
      open,
      focus: [],
      request: '',
      budget: fileRoom(repairFiles),
      only: true,
    })
    const { files } = view
    const shown = new Set(files.map((f) => f.path))
    const used = new Set([...shown].flatMap((path) => importedFiles(draft.sources, path)))
    for (const f of draft.sources)
      if (importedFiles(draft.sources, f.path).some((path) => shown.has(path))) used.add(f.path)
    const outline = draft.sources
      .filter((f) => used.has(f.path) && !files.some((s) => s.path === f.path && !s.lines))
      .flatMap((f) => outlined(f))
    know({ files, outline: [...view.outline, ...outline] })
    const visible = errors.filter((e) => shown.has(e.path!))
    const hints = hintsFor(errors)
    return {
      files,
      outline,
      errors: listErrors(visible, 6000, draft.sources),
      later:
        visible.length < errors.length
          ? errors.length - visible.length + ' errors in other files come after these.'
          : undefined,
      hints: hints.length ? hints : undefined,
      packageNotes: notes(),
      failedBefore: survived.length
        ? {
            survived: survived.slice(0, 5),
            tried: journal.filter((l) => l.startsWith('Repair')).slice(-3),
          }
        : undefined,
      secondOpinion: freshOpinion(),
      correction: groupError ?? replyProblem,
    }
  }
  // Whole files, so that the cause can be followed from one to the next. The likeliest come first.
  function mendPaths() {
    const likely =
      mustEdit && !draft.changes.length
        ? (o.context.suspects ?? [])
        : [
            ...errorPaths(),
            ...typesIn(errors, draft.sources).map((t) => t.path),
            ...callHints(errors, draft.sources).map((c) => c.path),
          ]
    let room = fileRoom(mendFiles)
    return [...new Set([...toShow, ...likely])].filter((path) => {
      const text = draft.sources.find((f) => f.path === path && !f.folder)?.text
      const cost = text ? estimateTokens(text) : Infinity
      if (cost > room) return false
      room -= cost
      return true
    })
  }
  function mendMessage(paths: string[]) {
    const files = paths.map((path) => ({
      path,
      text: draft.sources.find((f) => f.path === path && !f.folder)!.text,
    }))
    const outline = draft.sources
      .filter((f) => /\.(?:[cm]?[jt]sx?|html)$/.test(f.path) && !f.folder && !paths.includes(f.path))
      .slice(0, 40)
      .flatMap((f) => outlined(f))
    know({ files, outline })
    const hints = hintsFor(errors)
    return {
      files,
      outline,
      projectGuidance: o.context.projectGuidance,
      request: mustEdit ? brief : 'The project does not pass its checks. Small repairs did not help.',
      facts: mustEdit ? o.context.errors : undefined,
      errors: errors.length ? listErrors(errors, 6000, draft.sources) : undefined,
      hints: hints.length ? hints : undefined,
      packageNotes: notes(),
      failedBefore: failing() ? journal.filter((l) => l.startsWith('Repair')).slice(-3) : undefined,
      correction: groupError ?? replyProblem,
    }
  }
  // The page said that the app started twice. That needs no model.
  function startsTwice() {
    if (!mustEdit || askedForStart || !/holds \d+ large canvases/.test(o.context.errors ?? '')) return
    askedForStart = true
    const start = draft.sources.find((f) => f.path === entry)?.text
    const text = start && !draft.readOnlyPaths.includes(entry) && withoutStrictMode(start)
    if (!text) return
    draft.know([entry])
    return {
      cause: `StrictMode in ${entry} started the app twice, and the canvas of the first start covered the second.`,
      see: [],
      edits: [{ path: entry, match: '', text }],
    }
  }
  // Ends the task after too many repairs, but only once whole files did not help either.
  function limitRepairs() {
    if (attempts < o.repairs && failed <= o.repairs * 4) return
    ensure(
      !mended && !o.plan && errors.some((e) => e.path),
      'Compilation failed after the allowed repairs.',
    )
    mended = true
    mends = 2
    attempts = o.repairs - 1
    failed = Math.min(failed, o.repairs * 4 - 2)
    o.activity('Small repairs did not help. Reading the whole files once.')
  }
  function missed(stage: Stage) {
    repairMissed = draft.version
    if (stage.type === 'rewrite') for (const path of stage.paths) rewrites.set(path, 2)
  }
  // Ask again after a reply that could not be used, at most twice in a row. Nothing in it ran, so
  // the draft and the results it was answering stay as they were.
  function askAgain(detail: string, callsLeft: number) {
    record({ note: 'Unusable reply: ' + detail, tokens: spent })
    if (unusable >= 2 || callsLeft === 1) return false
    unusable++
    replyProblem = `Your last reply could not be used: ${detail}. Nothing in it ran. Send one valid step now.`
    o.activity('The reply could not be used. Asking again.')
    return true
  }
  // Ask once for edits to the files that were too long to write again. False when none is left.
  function editTooLong() {
    const changed = new Set(draft.changes.flatMap((c) => c.after?.path ?? []))
    const left = tooLong.filter((path) => !changed.has(path))
    tooLong = []
    if (!left.length) return false
    correction =
      'These files are too long to return whole, so nothing has changed in them yet: ' +
      left.join(', ') +
      '. Do what the request asks in them with edit_file: several short edits, each with a match that occurs once. If one needs no change, say so in message and finish.'
    for (const path of left.slice(0, 6).toReversed()) inspect(path, true)
    return true
  }
  // Rally opened file after file without finding what to change. A second agent then follows the
  // behavior through the code in a conversation of its own, once per task.
  async function lookInto() {
    if (!o.investigate || investigated || o.plan || build || mustEdit || draft.changes.length)
      return false
    investigated = true
    o.activity('Not found yet. A second agent is following it through the code.')
    finding = await o.investigate({
      question:
        'Which code causes what the team describes, or decides it, and which lines have to change?' +
        (visited.size
          ? ' The coding agent opened ' + [...visited].slice(-12).join(', ') + ' and is not sure yet.'
          : '') +
        (progressNote ? ' Its last note, which may be wrong: ' + progressNote.slice(0, 400) : ''),
      request: brief,
      sources: draft.sources,
    })
    o.guard()
    if (!finding) return false
    looks = 0
    for (const { path, line } of finding.places.toReversed()) {
      const { length } = draft.sources.find((f) => f.path === path)!.text.split('\n')
      inspect(path, length <= 150 || [[Math.max(1, line - 25), Math.min(length, line + 25)]])
    }
    jot('A second agent looked for the cause: ' + finding.cause)
    correction =
      'A second agent followed this through the code. finding says what it found, and its places are in this message. Check it against the code, then make the edits now.'
    return true
  }
  // Ask once for the edits after a step that ended the task without changing any file.
  function askForEdits() {
    askedForEdits = true
    correction =
      'That step ended the task, but no file has changed: staged is empty, and edits from earlier requests are already part of the files. Return finish with the actual edits now. Use answer only if no edit is needed, and explain why.'
    o.activity('No file changed. Asking for a concrete change once.')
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
  const largeBuild = !o.plan && appRequest(brief)
  const replyTokens = o.outputTokens ?? 6000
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
      ? new BuildPlan(!!o.resolvePackage, Math.floor(replyTokens * 0.6))
      : undefined
  const problem = !o.plan && !build && reportsProblem(brief)
  let groupError: string | undefined
  // What the last call cost, until it is recorded with its step.
  let spent: Spent | undefined
  try {
    for (let n = 0; n < o.calls; n++) {
      o.guard()
      const callsLeft = o.calls - n
      stepNumber = n + 1
      // Plan mode must answer once it starts repeating itself. An edit keeps its tools until the
      // last step, which has to end the task.
      const final = callsLeft === 1 || (o.plan && stalled)
      if (stuckOn !== draft.version) {
        stuckOn = draft.version
        stuck = 0
      } else if (answered) stuck++
      answered = false
      // More steps would only cost more. The reply says what was seen and what the cause may be.
      if (mustEdit && !mends && !draft.changes.length)
        return {
          kind: 'blocked',
          stopReason: 'Rally did not find a fix for what it saw in the running app.',
          reply:
            '**No files changed.** Rally did not find a fix for what it saw in the running app.' +
            (guess ? ' Its best guess: ' + guess.slice(0, 400) : ''),
        }
      if (failing() && !o.plan) {
        if (stuck >= stuckSteps)
          return await proposal('Rally kept looking at the same error without changing the draft.')
        if (looked !== draft.version && (survived.length || stuck >= circling || stalled))
          await freshLook()
      }
      const target = Math.max(
        1,
        Math.floor(replyTokens * ([build?.stage ? 0.7 : 0.5, 0.28, 0.14][overflows] ?? 0.14)),
      )
      // Planned files and repairs are small calls of their own. They never carry the conversation.
      let stage: Stage | undefined =
        build?.stage ??
        (final
          ? undefined
          : mends && (failing() || (mustEdit && !draft.changes.length))
            ? { type: 'mend', paths: mendPaths() }
            : revising.length
              ? { type: 'revise', paths: nextRevision() }
              : rewritable().length
                ? { type: 'rewrite', paths: rewritable() }
                : repairable()
                  ? { type: 'repair', paths: errorPaths().slice(0, 40) }
                  : undefined)
      const fixing = stage?.type === 'repair' || stage?.type === 'rewrite'
      if (stage)
        o.activity(
          stage.type === 'repair'
            ? `Repairing ${errors.length} ${errors.length === 1 ? 'error' : 'errors'}`
            : stage.type === 'mend'
              ? 'Looking for the cause in ' + (stage.paths.join(', ') || 'the project')
              : stage.type === 'rewrite'
                ? `Rewriting ${stage.paths.join(', ')} · ${errors.length} ${errors.length === 1 ? 'error' : 'errors'} left`
                : stage.type === 'revise'
                  ? `Changing ${stage.paths.join(', ')}`
                  : stage.type === 'outline'
                    ? 'Planning file groups'
                    : 'Building group ' +
                      (build!.index + 1) +
                      ' of ' +
                      build!.outline!.groups.length +
                      ' · ' +
                      stage.paths.join(', '),
        )
      if (stage?.type === 'files') draft.know(stage.paths)
      const input = JSON.stringify(
        stage?.type === 'repair'
          ? repairMessage()
          : stage?.type === 'mend'
            ? mendMessage(stage.paths)
            : stage?.type === 'rewrite'
              ? rewriteMessage(stage.paths)
              : stage?.type === 'revise'
                ? reviseMessage(stage.paths)
                : stage
                  ? {
                      ...(stage.type === 'files'
                        ? { ...build!.context(draft.sources), packageNotes: notes() }
                        : {}),
                      projectGuidance: o.context.projectGuidance,
                      request: brief,
                      batchTargetTokens: stage.type === 'files' ? target : undefined,
                      correction: groupError ?? replyProblem,
                    }
                  : stepMessage(callsLeft, target),
      )
      spent = undefined
      let response: unknown
      try {
        response =
          startsTwice() ??
          (await o.call(input, {
            final,
            stage,
            // It asked again for files that it was already shown, or has only looked for a long time.
            act: !o.plan && (reread || stalled || looks >= 5),
            used: (tokens) => (spent = tokens),
          }))
        overflows = 0
        cutShort = false
      } catch (error) {
        const kept =
          (error instanceof OutputLimit || error instanceof BadReply) && !o.plan
            ? usable(error.kept, stage)
            : undefined
        if (kept) {
          o.guard()
          overflows = 0
          response = kept.response
          if (stage?.type === 'files') build!.split(kept.paths)
          if (stage && kept.paths) stage = { type: stage.type, paths: kept.paths } as Stage
          cutShort = !stage && (response as { kind?: string }).kind === 'continue'
          o.activity('The reply was cut off. Keeping the ' + kept.what + ' it finished.')
        } else if (error instanceof OutputLimit && !o.plan) {
          o.guard()
          record({ stage: stage?.type, note: 'Reply cut off at the output limit', tokens: spent })
          if (stage?.type === 'files' && callsLeft > 1 && build!.split()) {
            o.activity('Model output limit reached. Splitting this file group in two.')
            continue
          }
          // Asking for the same file or fix again gets the same reply. Edits need far less of it.
          const alone = !!stage && 'paths' in stage && stage.paths.length === 1
          if (callsLeft > 1 && stage && (fixing || stage.type === 'revise') && (alone || overflows)) {
            overflows = 0
            groupError = undefined
            if (stage.type === 'revise') {
              const { paths } = stage
              revising = revising.filter((path) => !paths.includes(path))
              tooLong.push(...paths)
              // After a review the files are changed already, and what it found missing still counts.
              if (!revising.length && !editTooLong() && missing) {
                correction = missing
                for (const path of paths) inspect(path, true)
              }
            } else missed(stage)
            o.activity('Too long for one reply. Changing it with edits instead.')
            continue
          }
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
        if (!kept) throw error
      }
      o.guard()
      if (stage) {
        try {
          if (stage.type === 'outline' && build) {
            const names = build.acceptPlan(response)
            record({ stage: 'outline', tokens: spent })
            for (const name of names)
              try {
                const result = await addPackage(name)
                build.packages.push(result.dependency)
                o.activity('Added package ' + result.dependency)
              } catch (e) {
                if (!(e instanceof Problem)) throw e
                o.activity('Skipped package ' + name + ' · ' + e.message)
              }
            // Nobody but the server changes the entry of a planned app.
            const start = draft.sources.find((f) => f.path === entry)?.text
            const single = start && withoutStrictMode(start)
            if (single && build.packages.some((name) => drawsItself.test(name))) {
              draft.amend(entry, single)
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
            jot(
              'Planned ' +
                files.map((f) => f.path).join(', ') +
                (build.packages.length ? ' with ' + build.packages.join(', ') : ''),
            )
            groupError = undefined
            unusable = 0
            replyProblem = undefined
            continue
          }
          if (stage.type === 'mend') {
            mends--
            const { cause, see, edits } = mendParts(response)
            if (cause.trim()) o.activity('Cause · ' + cause.trim().slice(0, 300))
            unusable = 0
            replyProblem = undefined
            if (!edits.length) {
              record({ stage: 'mend', tokens: spent, note: cause.slice(0, 600) })
              const known = stage.paths
              toShow = see
                .filter((path) => draft.paths.includes(path) && !known.includes(path))
                .slice(0, 4)
              groupError = toShow.length
                ? undefined
                : 'Your last reply named a cause but held no edits. Return the edits that fix it: ' +
                  cause.slice(0, 300)
              guess = cause.trim() || guess
              continue
            }
            guess = cause.trim() || guess
            if (mustEdit) finishNote = guess.slice(0, 600)
            groupError = undefined
          }
          const tools =
            stage.type === 'repair'
              ? repairTools(response)
              : stage.type === 'mend'
                ? repairTools({ edits: mendParts(response).edits })
                : stage.type === 'rewrite'
                  ? rewriteTools(response, stage.paths)
                  : stage.type === 'revise'
                    ? reviseTools(response, stage.paths, draft.sources)
                    : build!.tools(response, draft.sources)
          response = {
            kind:
              // A repair ends the task only when the model had already called the draft complete.
              fixing || stage.type === 'mend'
                ? claimed || mustEdit
                  ? 'finish'
                  : 'continue'
                : stage.type === 'revise'
                  ? revising.every((path) => stage!.type === 'revise' && stage!.paths.includes(path))
                    ? 'finish'
                    : 'continue'
                  : build!.index + 1 === build!.outline!.groups.length
                    ? 'finish'
                    : 'continue',
            tools,
            message: '',
            suggestion: '',
          }
        } catch (e) {
          if (!(e instanceof Problem)) throw e
          record({ stage: stage.type, note: 'Unusable: ' + e.message, tokens: spent })
          // A repair that cannot be used gives way to a rewrite, or to a normal step with every tool.
          if (fixing) {
            missed(stage)
            o.activity('The repair could not be used. Trying another way.')
            continue
          }
          if (stage.type === 'revise') {
            if (++revisionMisses >= 2) revising = []
            groupError = e.message
            continue
          }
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
      // What the model says is left to do. Undefined when it did not say.
      const next = (response as { next?: unknown } | null)?.next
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
      const { data } = parsed
      if (
        ['ask', 'answer', 'plan'].includes(data.kind) &&
        !data.tools.length &&
        (!data.message.trim() || brokenReply(data.message))
      ) {
        if (askAgain('its message was empty or unreadable', callsLeft)) continue
        if (draft.changes.length) return await proposal('The model did not finish its answer.')
        throw new BadReply('its message was empty or unreadable')
      }
      unusable = 0
      answered = true
      replyProblem = undefined
      results = []
      omitted = 0
      correction = undefined
      const { suggestion: note } = parsed.data
      let { kind, tools, message } = parsed.data
      record(
        (step = {
          stage: stage?.type,
          tokens: spent,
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
      // A question or an answer that comes with tools is not the end of the work: do those first.
      if (tools.length && (kind === 'ask' || kind === 'answer' || kind === 'plan')) {
        const edits = tools.some((t) => !readTools.has(t.tool))
        if (edits && (kind === 'answer' || callsLeft === 1)) kind = 'finish'
        else if (callsLeft > 1) kind = 'continue'
        else tools = []
      }
      if (kind === 'ask' && !tools.length && requestsFileRead(message, draft.paths)) {
        if (!recoveredRead && draft.paths.length && n + 1 < o.calls && remaining > 0) {
          recoveredRead = true
          correction =
            'You can read project files yourself. The files you asked for are in this message. Ask the user only for decisions.'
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
      // A long request says what it wants. The details it leaves open are Rally's to settle, so a question
      // must be asked twice to reach the team.
      if (
        kind === 'ask' &&
        !o.plan &&
        !tools.length &&
        !settled &&
        (brief.length >= longRequest || problem) &&
        callsLeft > 1 &&
        remaining
      ) {
        settled = true
        if (problem && !draft.changes.length) {
          if (!(await lookInto())) {
            for (const path of [...visited].slice(-6)) if (textOf(path)) inspect(path, true)
            correction =
              'The team reports a problem and cannot tell you more than what they see. Do not ask them what the code can tell you: start where it shows, follow the values through every function and helper they pass, and open those files now. Then fix the cause. Ask again only for something that only the team knows.'
          }
        } else if (!distribute(unchangedFiles(true), 3))
          correction =
            'The request is detailed, so do not ask about it. Where it leaves something open, keep what the project does now or choose what fits best, and say in message what you chose. Start with the edits now. Ask again only for something that you cannot do without the team, such as a secret or an account.'
        o.activity(
          problem
            ? 'Looking for the cause in the code instead of asking'
            : 'Settling the details itself instead of asking',
        )
        continue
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
          if (!distribute(unchangedFiles(true), 3)) {
            askForEdits()
            if (problem) await lookInto()
          }
          continue
        }
      }
      if (kind === 'answer' || kind === 'ask' || kind === 'plan') {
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
      }
      // Some models announce the plan in a separate turn. Keep the current
      // draft and observations, and allow one correction within the normal limits.
      if (kind === 'continue' && !tools.length && !stage) {
        if (callsLeft === 1) return await proposal('Agent call limit reached.')
        // A second empty step: check the draft instead of stopping blind, so it is offered as a
        // partial draft when it passes, or stopped with its real errors when it fails.
        if (empties && draft.changes.length) return await proposal('The model stopped sending actions.')
        if (empties >= 2)
          return {
            kind: 'blocked',
            stopReason: 'The model stopped sending actions.',
            reply:
              (o.plan
                ? 'Rally stopped before the plan was finished.'
                : '**No files changed.** Rally stopped without making an edit, so your request is still open.') +
              (progressNote ? '\n\nIts last note, not verified: ' + progressNote : ''),
          }
        ensure(remaining > 0, 'Tool limit reached.')
        empties++
        jot(
          'sent no tools, so nothing changed' +
            (message.trim() ? '. Its plan: ' + message.trim().slice(0, 160) : ''),
        )
        correction = o.plan
          ? 'The last continue step contained no tools. Request a read or search if needed, or return the completed plan, answer or question now.'
          : 'The last continue step contained no tools, so nothing happened. Send the next tool batch now, using finish for final edits. Do not repeat the plan or announce future work.'
        o.activity('The model returned no actions. Asking again.')
        // It may be missing what it read some steps ago.
        if (empties > 1) for (const path of [...visited].slice(-6)) if (textOf(path)) inspect(path, true)
        await lookInto()
        continue
      }
      // A step that edits or runs something resets the empty-step allowance; reads do not, so a
      // model cannot alternate empty steps and reads forever.
      if (tools.some((t) => !readTools.has(t.tool))) empties = 0
      // A bad lookup does not invalidate other observations. Any batch that
      // can change the draft still rolls back in full if an operation fails.
      const inspection = tools.every((t) => readTools.has(t.tool))
      const seenWhole = new Set(shownWhole)
      if (tools.length > remaining) return await proposal('Tool limit reached.')
      const checkpoint = draft.fork()
      const progress = new Set<string>()
      let discarded = false
      let failureKey: string | undefined
      // Whether this step did more than re-read files, searches or diffs already in context.
      let fresh = false
      // Set when an edit in this batch was skipped; a finish then waits for the resent edit.
      let skippedEdit = false
      // What this step did, for the log.
      let did: string[] = []
      let wrote = false
      for (const t of tools) {
        o.guard()
        remaining--
        const inContext = t.tool === 'read_file' && shownWhole.has(t.path)
        if (t.tool === 'read_file') {
          visited.delete(t.path)
          visited.add(t.path)
        }
        if (!inContext && !['search_files', 'list_files', 'get_diff'].includes(t.tool)) fresh = true
        if ('path' in t && !readTools.has(t.tool)) attempted = true
        const key = JSON.stringify([draft.version, t])
        progress.add(key)
        if (t.tool === 'compile') {
          await compile(false)
          did.push('ran the checks')
          // The diagnostics field already carries errors for the checked draft.
          remember({ tool: t.tool, success: errors.length === 0 })
          continue
        }
        // A file that this message showed whole stays in view, so the next one shows it again.
        if (inContext) {
          inspect(t.path, true)
          remember({
            tool: t.tool,
            path: t.path,
            result: { unchanged: true, note: 'Its whole current text is already in this message.' },
          })
          o.activity('Reused ' + t.path)
          did.push(`asked for ${t.path}, which was already shown`)
          continue
        }
        try {
          const before =
            'path' in t ? draft.sources.find((f) => f.path === t.path && !f.folder)?.text : undefined
          const existed = before !== undefined
          let result: unknown
          let skipped = false
          if (t.tool === 'add_package') {
            try {
              const dependency = await addPackage(t.name)
              result = dependency
              did.push('added package ' + dependency.dependency)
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
            const ran = await command(t.command)
            result = ran
            did.push(
              ran.note
                ? commandLabel(t.command) + ': ' + ran.note
                : `ran ${commandLabel(t.command)}, exit ${ran.timedOut ? 'after a timeout' : ran.exitCode}` +
                    (ran.changed?.length ? ', changed ' + ran.changed.slice(0, 5).join(', ') : ''),
            )
          } else if (t.tool === 'read_file') {
            // The next message shows the lines from the draft itself, so they are always current and are
            // sent once. A short file is shown whole, and a range gets some lines around it.
            const { start, totalLines } = draft.run(t) as { start: number; totalLines: number }
            const end = Math.min(t.end || totalLines, totalLines)
            const all = (start <= 1 && end >= totalLines) || totalLines <= 150
            inspect(t.path, all ? true : [[Math.max(1, start - 8), Math.min(totalLines, end + 8)]])
            result = { shown: all ? 'the whole file' : `lines ${start}-${end} of ${totalLines}` }
            did.push(`opened ${t.path}` + (all ? '' : ` ${start}-${end}`))
          } else if (t.tool === 'read_logs') {
            ensure(o.readLogs, 'This instant project has no running app. Use the errors field instead.')
            result = await o.readLogs()
          } else result = draft.run(t)
          // Writing the text a file already has is not an edit. Say so to the team and the model.
          const unchanged = 'path' in t && !!(result as { unchanged?: boolean })?.unchanged
          if ('path' in t && t.tool !== 'read_file' && !unchanged) {
            wrote = true
            const after = draft.sources.find((f) => f.path === t.path && !f.folder)?.text
            follow(t.path, before, after)
            const lines = lineChanges(before ?? '', after ?? '')
            did.push(
              after === undefined
                ? 'deleted ' + t.path
                : before === undefined
                  ? `created ${t.path} (${after.split('\n').length} lines)`
                  : `edited ${t.path} (+${lines.added.length} -${lines.removed.length})`,
            )
          } else if (t.tool === 'search_files')
            did.push(`searched ${JSON.stringify(t.query)}, ${(result as unknown[]).length} matches`)
          else if (t.tool === 'read_logs') did.push('read the app logs')
          else if (t.tool === 'get_diff') did.push('looked at the staged changes')
          else if (unchanged && 'path' in t) did.push(`sent ${t.path} without any change`)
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
          // An operation that could not be done on its own changes nothing, so the rest of the batch
          // stays. Only that one is sent again, with the file in view, and a finish waits for it.
          if (e instanceof Skipped && 'path' in t) {
            o.activity('Skipped ' + label + ' · ' + e.message)
            remember({
              tool: t.tool,
              path: t.path,
              error: e.message,
              retry:
                'Only this operation was skipped; the rest of the batch was kept. The file is in this message. Send just this change again, matching its current text exactly.',
            })
            did.push(`could not change ${t.path}: ${e.message}`)
            inspect(t.path, true)
            skippedEdit = true
            continue
          }
          failureKey = key
          draft = checkpoint
          results = []
          if (!fixing && checked !== draft.version) {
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
          did = ['nothing was changed, because ' + label + ' failed: ' + e.message]
          discarded = true
          if ('path' in t && e.message.startsWith('Read-only file')) refused.push(t.path)
          break
        }
      }
      // Only the team can allow it, so more tries would only cost more.
      if (refused.length > 1 && !draft.changes.length)
        return {
          kind: 'ask',
          reply:
            '**No files changed.** The change belongs in ' +
            [...new Set(refused)].map((path) => '`' + path + '`').join(', ') +
            ', which Rally may not edit for this request. Tick it under **Files Rally may edit** and send the request again.' +
            (finding ? '\n\nLikely cause: ' + finding.cause : ''),
        }
      const noted = message.trim() && !brokenReply(message) ? ' — ' + message.trim().slice(0, 160) : ''
      // A note may claim edits that were never sent, and later steps believe the log.
      if (did.length)
        jot(
          (stage?.type === 'repair' ? 'Repair: ' : stage?.type === 'rewrite' ? 'Rewrite: ' : '') +
            did.join('; ') +
            (noted && !wrote ? ' (no file changed)' : '') +
            noted,
        )
      else if (kind === 'finish' && !draft.changes.length)
        jot('returned finish without any edit, so nothing changed')
      if (kind === 'finish' && skippedEdit) kind = 'continue'
      // It asked to see more files, so it is not done with them.
      if (kind === 'finish' && !stage && inspection && fresh && callsLeft > 1 && remaining)
        kind = 'continue'
      // The edits are in and the model says nothing is left. Check them now instead of paying for a
      // step that only says it is finished.
      if (
        kind === 'continue' &&
        wrote &&
        !stage &&
        !discarded &&
        !skippedEdit &&
        next === '' &&
        !promisesMore(message)
      ) {
        kind = 'finish'
        if (noted) finishNote = message.trim().slice(0, 600)
      }
      if (stage?.type === 'mend' && (discarded || !wrote))
        groupError =
          'Those edits changed nothing: ' + String(results.at(-1)?.error ?? 'the text stayed the same.')
      if (stage?.type === 'repair' || stage?.type === 'rewrite' || stage?.type === 'mend') {
        if (discarded || !wrote) {
          if (stage.type !== 'mend') missed(stage)
        } else {
          if (stage.type === 'mend') mends = 0
          if (stage.type === 'rewrite')
            for (const path of stage.paths) {
              rewrites.set(path, (rewrites.get(path) ?? 0) + 1)
              stubborn.delete(path)
            }
          // A first fix of the running app starts from code that passes its checks, so any slip in it looks
          // worse than no fix. Its errors are repaired instead.
          undo =
            stage.type === 'mend' && !errors.length
              ? undefined
              : {
                  draft: checkpoint,
                  errors: [...errors],
                  rewrote: stage.type === 'rewrite' ? stage.paths : undefined,
                }
          // Checking is cheap, so find out at once whether the repair worked.
          if (kind === 'continue' || skippedEdit) await compile()
        }
      }
      reread = tools.length > 0 && tools.every((t) => t.tool === 'read_file' && seenWhole.has(t.path))
      if (fresh) idle = 0
      else if (tools.length) idle++
      looks = inspection ? looks + 1 : 0
      if (stage?.type === 'revise') {
        const done = stage.paths
        if (!discarded) {
          revising = revising.filter((path) => !done.includes(path))
          groupError = undefined
        } else {
          groupError = String(results.at(-1)?.error)
          if (++revisionMisses >= 2) revising = []
        }
      }
      if (build && stage?.type === 'files') {
        if (!discarded) {
          build.index++
          groupError = undefined
        } else groupError = String(results.at(-1)?.error)
      }
      if (kind !== 'finish' || discarded) {
        if (stage) continue
        // It changed some of the files the request names and has more to do, or only looks at them.
        if ((wrote || looks >= 2) && !discarded && distribute(unchangedFiles(true), wrote ? 2 : 3))
          continue
        // A rolled-back batch contributes only its error, never discarded reads.
        const retained = failureKey ? [failureKey] : [...progress]
        const repeated = draft.version === checkpoint.version && retained.every((key) => seen.has(key))
        const first = tools[0]
        const detail = 'path' in first ? first.tool + ' ' + first.path.slice(0, 180) : first.tool
        // Going nowhere is when a second agent helps, and what it found is a reason to go on.
        if ((looks >= searching || repeated) && callsLeft > 1 && remaining && (await lookInto())) {
          stalled = false
          for (const key of retained) seen.add(key)
          continue
        }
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
      claimed = true
      // A finish that changed nothing is not done, whatever its message says. Ask once for the edits,
      // then report plainly that no file changed.
      if (!draft.changes.length) {
        if (!askedForEdits && callsLeft > 1 && remaining) {
          if (!distribute(unchangedFiles(true), 3)) {
            askForEdits()
            if (problem) await lookInto()
          }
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
      // The files changed say more than the message about them. Ask for the rest as long as that helps.
      const left = unchangedFiles()
      if (callsLeft > 1 && remaining && distribute(left)) continue
      if (left.length && left.length < leftBefore && callsLeft > 1 && remaining) {
        leftBefore = left.length
        correction =
          'The request names these files, but your work so far does not change them, whatever your message says: ' +
          left.join(', ') +
          '. Only the files in staged have changed. Make their edits now. If one needs no change, say so in message and finish.'
        for (const path of left.slice(0, 6).toReversed()) inspect(path, true)
        o.activity(`Not changed yet: ${left.join(', ')}. Asking Rally to finish them.`)
        continue
      }
      if (callsLeft > 1 && remaining && editTooLong()) continue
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
        // Every file of a build was planned for a purpose.
        (build || loose.length === created.length) &&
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
        if (build) {
          revising = [app]
          missing = correction
        }
        o.activity('The page does not use the new files yet. Asking Rally to connect them.')
        continue
      }
      const blank = o.verify === false || askedForCanvas ? undefined : blankCanvas(draft.sources)
      if (blank && callsLeft > 1 && remaining && draft.paths.includes(blank.path)) {
        askedForCanvas = true
        correction = `The screen would stay empty: ${blank.path} ${blank.problem}`
        inspect(blank.path, true)
        if (build) {
          revising = [blank.path]
          missing = correction
        }
        o.activity('The scene would not show. Asking Rally to draw it.')
        continue
      }
      // Check a larger draft against the request, once. Items it does not implement go back to the model,
      // and the verdict replaces the model's own account in the reply.
      if (
        o.review &&
        // Looking at the app again says more about this repair than its code.
        !mustEdit &&
        !reviews &&
        callsLeft > 1 &&
        (build || changedLines() >= smallEdit || brief.length >= longRequest || severalParts(brief))
      ) {
        verdict = await review()
        const gaps = verdict?.filter((i) => i.status === 'missing' || i.status === 'partly') ?? []
        if (gaps.length && callsLeft > 2 && remaining) {
          redone = new Set(gaps.map((g) => g.item))
          reviewed = draft.version
          correction =
            'A review of your draft against the request found these items not done: ' +
            gaps.map((g) => g.item + (g.note ? ' (' + g.note + ')' : '')).join('; ') +
            '. Implement them now with small edits. If one is already done or cannot be done here, say so in message and finish.'
          opened.clear()
          // The files it names are the ones to change, so asking for them would only cost a step.
          const about = gaps.map((g) => g.item + ' ' + g.note).join('\n')
          const affected = focusPaths({ request: about }, draft.paths).slice(0, 4)
          for (const path of affected.toReversed()) inspect(path, true)
          // Files this task wrote are written again with what is missing. Others are changed by edits.
          const wrote = draft.changes.flatMap((c) =>
            c.after && (!c.before || rewritten.has(c.after.path)) && fitsReply(c.after.text)
              ? [c.after.path]
              : [],
          )
          if (affected.length && affected.every((path) => wrote.includes(path))) {
            revising = affected
            missing = correction
          }
          o.activity(
            'Review against the request · ' +
              gaps.length +
              (gaps.length === 1 ? ' item' : ' items') +
              ' not done yet. Asking Rally to finish them.',
          )
          continue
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
