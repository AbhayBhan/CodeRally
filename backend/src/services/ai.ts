import { randomUUID } from 'node:crypto'
import { sendChat, sendStep, stepRequest, Throttled } from '../agent/bedrock.ts'
import { finishedParts } from '../agent/step.ts'
import { catalogue } from '../agent/models.ts'
import {
  ensure,
  isWorkspaceProject,
  Problem,
  reconcile,
  type Action,
  type Change,
  type Source,
  type User,
  type Post,
  type Progress,
} from '@rally/shared'
import {
  continueOnly,
  digest,
  memoryContext,
  stepLines,
  suspects,
  workSummary,
  type TaskContext,
} from '../agent/memory.ts'
import { runAgent } from '../agent/orchestrator.ts'
import { instructions } from '../agent/instructions.ts'
import {
  BadReply,
  BudgetLimit,
  contextParts,
  estimateTokens,
  fitRequest,
  logFault,
} from '../agent/budget.ts'
import { ModelQueue } from '../agent/model-queue.ts'
import {
  investigate as lookInto,
  report as reportTool,
  type Investigation,
  type SendChat,
} from '../agent/investigate.ts'
import { chatBody } from '../agent/completions.ts'
import { stageInstructions } from '../agent/build-plan.ts'
import { applyChecked } from '../agent/apply.ts'
import { validateDraft } from '../agent/compile.ts'
import { resolvePackage } from '../agent/packages.ts'
import { render } from '../agent/view.ts'
import { enabled as runtimes, existing, workspaceFor } from '../runtime/workspace.ts'
import { runChecks, verifyCommand } from './checks.ts'
import { secretNames } from './secrets.ts'
import { cleanTitle, fallbackTitle } from '../agent/titles.ts'
import {
  addsTests,
  asksForTests,
  asksToWriteTests,
  isTestFile,
  ranNoTests,
} from '../agent/test-output.ts'
import { contextWindow, env, models } from '../config.ts'
import { history, posts } from '../repository/collections.ts'
import { reserve, TokenAllowance } from './allowance.ts'
import { askHelper } from './helper.ts'
import { lookAt, report, visible, type Seen } from './look.ts'
import type { Room } from './room.ts'

type Request = Extract<Action, { type: 'send' }>
// Waiting out throttling is cheaper than losing a task's draft. The task deadline still applies.
const maxRateLimitRetries = 8
// The longest reply each small call may give. An ordinary step and a group of files may use all the
// model has.
const replyTokens: Record<string, number> = {
  outline: 5000,
  repair: 6000,
  mend: 6000,
  rewrite: 12000,
  review: 3000,
  chat: 8000,
}
const shortReply = 5000
// The investigator's replies are short. After this many tokens it has to report what it has.
const investigatorReply = 4000
const investigatorTokens = 40_000
const queues = new Map(
  models.map((model) => [model, new ModelQueue(env.AI_REQUEST_GAP_MS, env.AI_MODEL_CONCURRENCY)]),
)
let active = 0
// Repairs Rally may make by itself after seeing the app broken, and the tokens one needs.
const maxRepairs = 2
const repairTokens = 40_000
// The most one of them may use. A fault that takes more is one for the user to describe.
const repairAllowance = 50_000
// Conversations being named now, so two quick first messages name it once.
const naming = new Set<string>()
// Name a new conversation from its first message with a small internal call counted in the person's
// usage. If the call fails, use the message's first words.
async function nameThread(r: Room, thread: string, prompt: string, user: User) {
  if (naming.has(thread)) return
  naming.add(thread)
  try {
    const named = await askHelper(user.id, 'title', { message: prompt.slice(0, 2000) }).catch(
      () => undefined,
    )
    const title = cleanTitle(named?.title ?? '') || fallbackTitle(prompt)
    await r.run(async () => {
      if (r.deleted || !r.data.threads.find((t) => t.id === thread)?.auto) return
      await r.save({ threads: r.data.threads.map((t) => (t.id === thread ? { id: t.id, title } : t)) })
    })
  } catch {
  } finally {
    naming.delete(thread)
  }
}
export async function send(
  r: Room,
  user: User,
  a: Request,
  // Set when Rally itself asks for a repair, with the files to look at first.
  repair?: { post: Post['repair']; suspects: string[] },
) {
  ensure(
    r.data.threads.some((t) => t.id === a.thread),
    'Thread unavailable',
  )
  if (!repair && r.data.threads.find((t) => t.id === a.thread)?.auto)
    void nameThread(r, a.thread, a.prompt, user)
  const base = r.sources(),
    selected = base.filter(
      (f) => a.mode !== 'plan' && a.mode !== 'chat' && a.files.includes(f.id) && !f.folder,
    )
  const id = randomUUID()
  const post: Post = {
    id,
    thread: a.thread,
    at: Date.now(),
    actor: user,
    prompt: a.prompt,
    mode: a.mode,
    projectRead: a.mode !== 'comment' && a.mode !== 'chat',
    files: selected.map((f) => f.path),
    revisionOf: a.revisionOf,
    repair: repair?.post,
    reference: a.reference,
    scope: selected.map((f) => f.id),
    selection: a.selection,
    errors: a.errors,
    status: 'comment',
    revision: r.data.revision,
    reply: '',
    activity: [],
  }
  if (a.mode === 'comment') {
    await r.put(post)
    return { id }
  }
  const model = a.model ?? models[0]
  ensure(models.includes(model), 'That model is unavailable. Refresh and choose another model.')
  post.model = model
  ensure(!env.AI_PAUSED, 'AI paused by the operator. Please try again later.', 503)
  const busy = () => {
    const own = [...r.jobs.values()].filter((j) => j.user === user.id)
    return active >= env.AI_CONCURRENCY || own.some((j) => !j.looking)
  }
  ensure(!busy(), 'AI busy. Retry when a running task finishes.', 429)
  // A new message matters more than looking at the last result.
  for (const job of r.jobs.values()) if (job.looking && job.user === user.id) job.abort.abort()
  ensure(!(a.reference && a.revisionOf), 'Choose one reference.')
  const related = a.reference ?? a.revisionOf
  const stored = related
    ? (await posts.findOne({ _id: related, project: r.id, 'data.thread': a.thread }))?.data
    : undefined
  const prior = stored && r.present(stored)
  if (a.reference)
    ensure(
      prior &&
        (prior.status === 'waiting' || (prior.status === 'done' && prior.plan && a.mode !== 'plan')),
      'Question or plan unavailable.',
    )
  if (a.revisionOf)
    ensure(
      prior?.changes && ['conflict', 'review'].includes(prior.status),
      'Proposal no longer pending.',
    )
  const revision = prior?.changes?.map((c) => {
    const file = (c.after ?? c.before)!
    return { path: file.path, text: c.after?.text ?? null }
  })
  // Continue a stopped task from its saved draft. The Continue button names the task. Otherwise it is
  // the author's latest task in this thread, not counting later ones that changed nothing, if it
  // stopped with a draft and the message is a bare "continue" or carries on from that work.
  let from: Post | undefined
  let added: string | undefined
  if (a.mode === 'review' || a.mode === 'auto') {
    let candidate: Post | undefined
    if (a.continueOf)
      candidate = (await posts.findOne({ _id: a.continueOf, project: r.id, 'data.thread': a.thread }))
        ?.data
    else if (!related && !repair) {
      const latest = await posts
        .find({ project: r.id, 'data.thread': a.thread, 'data.mode': { $ne: 'comment' } })
        .sort({ 'data.at': -1 })
        .limit(5)
        .toArray()
      candidate = latest.find(({ data }) => data.changes?.length)?.data
      if (candidate?.actor.id !== user.id) candidate = undefined
    }
    candidate = candidate && r.present(candidate)
    const resumable =
      candidate?.resumable &&
      candidate.changes?.length &&
      (candidate.status === 'failed' || candidate.status === 'review')
    if (a.continueOf) ensure(resumable, 'That draft can no longer be continued.')
    if (resumable && (a.continueOf || continueOnly.test(a.prompt))) from = candidate
    else if (resumable) {
      const { goal, prompt, changes, reply } = candidate!
      const answer = await askHelper(
        user.id,
        'resume',
        {
          task: (goal ?? prompt).slice(-3000),
          files: changes!.map((c) => (c.after ?? c.before)!.path).slice(0, 60),
          stopped: reply.slice(0, 500),
          message: a.prompt.slice(0, 3000),
        },
        { seconds: 5 },
      )
      if (answer?.carryOn) {
        from = candidate
        added = a.prompt
      }
    }
  }
  ensure(!(from && (a.reference || a.revisionOf)), 'Choose one reference.')
  const continued = from && { from: from.id, ...reconcile(base, from.changes!) }
  // Instructions that came with the message join the goal, so a later Continue keeps them too.
  const goal =
    from &&
    [from.goal ?? from.prompt, added && 'The user then said, while continuing:\n' + added]
      .filter(Boolean)
      .join('\n\n')
      .slice(-40_000)
  if (goal) post.goal = goal
  const resume: TaskContext['resume'] = from && {
    goal: goal!,
    message: added,
    stoppedBecause: from.reply.slice(0, 300),
    log: stepLines(from.steps, 12),
    lastProgress: from.activity
      .findLast((e) => /^(?:Progress|Plan) · /.test(e))
      ?.replace(/^(?:Progress|Plan) · /, '')
      .slice(0, 500),
    reset: continued!.conflicts.length
      ? continued!.conflicts.map((c) => (c.after ?? c.before)!.path)
      : undefined,
    note: 'The user asked to continue this stopped attempt. If resume.message is present, it is what they just said: do that first, and follow it where it differs from the rest of the goal. Its unfinished draft is staged and is the current text of the files. Finish resume.goal from it instead of starting over; log says what was done. Files in resume.reset changed meanwhile and were left at their current version.',
  }
  // Atomically claim a slot after the last awaited lookup.
  ensure(!busy(), 'AI busy. Try again shortly.', 429)
  active++
  const abort = new AbortController()
  post.status = 'running'
  post.activity = [
    a.mode === 'chat'
      ? 'Chat · answering from the conversation and project context'
      : a.mode === 'plan'
        ? 'Exploring in read-only mode'
        : 'Preparing a private working copy',
  ]
  try {
    await r.put(post)
  } catch (e) {
    active--
    throw e
  }
  r.jobs.set(id, { user: user.id, abort, post })
  void execute(
    r,
    post,
    model,
    base,
    abort,
    {
      request: goal ?? a.prompt,
      suspects: repair?.suspects,
      resume,
      selection: a.selection,
      errors: a.errors,
      revision,
      reference:
        a.reference && prior
          ? { request: prior.prompt, reply: prior.reply, revision: prior.revision }
          : undefined,
    },
    continued && { from: continued.from, changes: continued.ready, errors: from!.remaining },
  )
    .catch(() => console.error('AI task persistence failed'))
    .finally(() => {
      active--
      r.jobs.delete(id)
      // A task in review mode is looked at once someone applies it.
      if (a.mode === 'auto') void afterApply(r, id, user)
    })
  return { id }
}

// Rally looks at the running app once its changes are in, says what it saw, and repairs an app that is
// clearly broken. viewer is the person who has the result in front of them.
export async function afterApply(r: Room, id: string, viewer: User) {
  if (!runtimes || env.AI_PAUSED || r.deleted || r.jobs.has(id)) return
  if (!isWorkspaceProject(r.data.items)) return
  const load = async () => (await posts.findOne({ _id: id, project: r.id }))?.data
  try {
    const post = await load()
    if (post?.status !== 'applied' || !visible(post.changes)) return
    const abort = new AbortController()
    r.jobs.set(id, { user: viewer.id, abort, post, looking: true })
    const progress = (now?: Progress) => {
      post.progress = now
      r.broadcast({ type: 'progress', id, progress: now })
    }
    let used = 0
    let seen: Seen
    try {
      seen = await lookAt(r, post, viewer, {
        signal: abort.signal,
        progress: (phase) => progress({ phase }),
        spent: ({ input, output }) => (used += input + output),
      })
    } catch (e) {
      if (!abort.signal.aborted && !(e instanceof Problem)) logFault(e)
      seen = {
        unchecked: abort.signal.aborted
          ? 'the check was stopped'
          : e instanceof Problem
            ? e.message.replace(/\.$/, '')
            : 'the check did not finish',
      }
    } finally {
      r.jobs.delete(id)
      progress()
    }
    if (r.deleted) return
    const round = post.repair?.round ?? 0
    const tokens = (post.tokens ?? 0) + used
    await r.run(async () => {
      const now = await load()
      if (!now) return
      const said = report(seen, round)
      const next = { ...now, tokens, reply: now.reply + '\n\n' + said, progress: undefined }
      next.summary = [said.replaceAll('**', ''), now.summary].filter(Boolean).join('\n')
      await r.put(next)
    })
    void r.showUsage().catch(logFault)
    const total = (post.repair?.spent ?? 0) + tokens
    // Rally only repairs what the page proves. The vision model once took white text on a dark green button
    // for black, and the repair made it black.
    if ('unchecked' in seen || seen.verdict === 'works' || !seen.proven || round >= maxRepairs) return
    if (env.AI_TASK_TOKENS - total < repairTokens) return
    // Someone may have changed or undone the work while Rally was looking.
    const wrote = post.changes ?? []
    const current = new Map(r.sources().map((f) => [f.id, f.text]))
    if (wrote.some(({ after }) => after && !after.folder && current.get(after.id) !== after.text)) return
    const files = [
      ...new Set([
        ...(post.repair?.files ?? []),
        ...wrote.flatMap(({ after }) => (after && !after.folder ? [after.id] : [])),
      ]),
    ]
    const errors = seen.errors.join('\n')
    const involved = r.sources().filter((f) => files.includes(f.id) || errors.includes(f.path))
    const tried = [
      ...(post.repair?.tried ?? []),
      // The reply names the changed files, then the cause that was found, then the checks.
      ...(post.repair
        ? [
            post.reply
              .replace(/^Prepared changes to (?:`[^`]*`(?:, )?)+\.\s*/, '')
              .split(' `npm ')[0]
              .slice(0, 400),
          ]
        : []),
    ]
    await r.run(() =>
      send(
        r,
        post.actor,
        {
          type: 'send',
          thread: post.thread,
          // The model that wrote the change may have been removed since.
          model: models.find((name) => name === post.model),
          mode: post.mode === 'auto' ? 'auto' : 'review',
          // The files it created are not in the scope of the first request, and are the likeliest cause.
          files: [...new Set([...(post.scope ?? []), ...files])],
          prompt: [
            'The running app is broken after the last change. It shows: ' + seen.sees,
            ...seen.problems.map((p) => '- ' + p),
            ...tried.map((t) => 'An earlier repair is in the code and did not solve it: ' + t),
            'Find the cause in the code and fix it with small edits. Keep everything else as it is.',
          ].join('\n'),
          errors:
            [...seen.errors, seen.scene && 'What the page held at that moment:\n' + seen.scene]
              .filter(Boolean)
              .join('\n\n')
              .slice(0, 5500) || undefined,
        },
        {
          post: {
            round: round + 1,
            request: post.repair?.request ?? post.goal ?? post.prompt,
            spent: total,
            files,
            tried,
          },
          suspects: suspects(involved, seen.sees + ' ' + seen.problems.join(' '), errors),
        },
      ),
    )
  } catch (e) {
    // The changes are in and the reply stands. Only the look is missing.
    if (!(e instanceof Problem)) logFault(e)
  }
}

async function execute(
  r: Room,
  post: Post,
  model: string,
  base: Source[],
  abort: AbortController,
  request: {
    request: string
    suspects?: string[]
    selection?: string
    errors?: string
    revision?: unknown
    reference?: unknown
    resume?: TaskContext['resume']
  },
  // Continuing a stopped task: the task, its draft rebased onto the current files and the check
  // output it stopped on.
  continued?: { from: string; changes: Change[]; errors?: string },
) {
  const start = Date.now()
  // Chat is read-only like Plan, and makes a single call without tools.
  const plan = post.mode === 'plan' || post.mode === 'chat'
  // Each request may use the model's context window, optionally capped to bound spend.
  const window = contextWindow(model)
  const queue = queues.get(model)!
  const outputTokens = Math.min(env.AI_OUTPUT_TOKENS, catalogue[model].output)
  const contextLimit = Math.floor(Math.min(window, env.AI_CONTEXT_TOKENS ?? window) * 0.95)
  const deadline = start + env.AI_TASK_SECONDS * 1000
  let rateLimitRetries = 0
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(env.AI_TASK_SECONDS * 1000)])
  function guard() {
    signal.throwIfAborted()
    ensure(!r.deleted, 'Project closed.')
    r.check(post.actor, 'editor')
  }
  // Saving a stopped task's draft must still work after its deadline has passed.
  function alive() {
    abort.signal.throwIfAborted()
    ensure(!r.deleted, 'Project closed.')
    r.check(post.actor, 'editor')
  }
  function activity(text: string) {
    guard()
    post.activity.push(text)
    r.broadcast({ type: 'post', post })
  }
  // What the model is doing right now, so a long step does not look stuck.
  function progress(now?: Progress) {
    if (now) post.progress = now
    else delete post.progress
    r.broadcast({ type: 'progress', id: post.id, progress: now })
  }
  // Bedrock often names no wait, so back off from 5 seconds to a minute.
  function slowDown(e: Throttled) {
    const wait = Math.max(
      env.AI_REQUEST_GAP_MS,
      e.wait ?? Math.min(60_000, 5000 * 2 ** rateLimitRetries),
    )
    queue.cooldown(wait)
    if (rateLimitRetries >= maxRateLimitRetries || wait >= deadline - Date.now())
      throw new BudgetLimit(
        'Amazon Bedrock is limiting this model. Choose another model or retry in ' +
          Math.ceil(wait / 1000) +
          ' seconds.',
      )
    rateLimitRetries++
    progress()
    activity('Model rate limited · Retry ' + rateLimitRetries + ' of ' + maxRateLimitRetries)
  }
  // A repair shares the allowance of the request it belongs to.
  const tokensLeft = () =>
    Math.min(env.AI_TASK_TOKENS - (post.repair?.spent ?? 0), post.repair ? repairAllowance : Infinity) -
    (post.tokens ?? 0)
  const workspace = isWorkspaceProject(r.data.items)
  // Set by the latest check: `npm test` passed without running any tests.
  let noTests = false
  let testsRequested = asksForTests(post.prompt)
  // The request asks Rally to add or write tests, so a draft must change a test file.
  let testsToWrite = !post.repair && asksToWriteTests(post.prompt)
  const check = async (sources: Source[], changed?: string[]) => {
    noTests = false
    if (!isWorkspaceProject(sources)) return validateDraft(env.COMPILER_URL, sources, signal, changed)
    const tested = changed?.some(
      (path) =>
        isTestFile(path) &&
        addsTests(
          base.find((f) => f.path === path && !f.folder)?.text ?? '',
          sources.find((f) => f.path === path && !f.folder)?.text ?? '',
        ),
    )
    if (testsToWrite && changed && !tested)
      return [
        {
          message:
            'The request asks for tests, but no test case was added or changed. Add a real test, an it or test block with expectations, in a test file such as src/<module>.test.ts, covering the new behavior, then finish.',
        },
      ]
    const command = runtimes ? verifyCommand(sources) : undefined
    if (!command) return []
    const { passed, errors, output } = await runChecks(r, sources, command, signal)
    if (!passed) return errors
    noTests = command.includes('npm test') && ranNoTests(output)
    if (noTests && testsRequested)
      return [
        {
          message:
            'npm test passed without running any tests, but the request asks for tests. Add focused test files that the test script finds, such as src/<module>.test.ts for Vitest, and make sure they pass.',
        },
      ]
    return []
  }
  try {
    const rows = await posts
      .find(
        { project: r.id, 'data.thread': post.thread, 'data.at': { $lt: post.at } },
        { projection: { 'data.changes': 0, 'data.selection': 0, 'data.errors': 0 } },
      )
      .sort({ 'data.at': -1 })
      .limit(80)
      .toArray()
    // Recent project changes by anyone, so Rally remembers what changed and who changed it.
    const changeLog = (
      await history
        .find(
          { project: r.id },
          { projection: { 'data.changes.after.text': 0, 'data.changes.before.text': 0 } },
        )
        .sort({ 'data.revision': -1 })
        .limit(6)
        .toArray()
    )
      .reverse()
      .map(({ data: h }) => ({
        revision: h.revision,
        by: h.actor.name,
        change: h.label.slice(0, 160),
        paths: [...new Set(h.changes.map((c) => (c.after ?? c.before)!.path))].slice(0, 12),
      }))
    // Workspace projects: what the running app shows now, so Rally can diagnose runtime errors
    // without a step, and the names of secrets it can use. Reading logs never starts a container.
    const appLogs = async () =>
      (await existing(r.id)
        ?.logs()
        .catch(() => undefined)) ?? { state: 'off', running: false, browserErrors: [] }
    // The opening message holds the end of them. read_logs returns more.
    const logs = workspace && runtimes ? await appLogs() : undefined
    const app = logs && {
      ...logs,
      console: logs.console?.slice(-2000),
      browserErrors: logs.browserErrors.slice(-5),
    }
    const secrets = workspace ? await secretNames(r.id) : []
    const context = {
      ...memoryContext(
        post,
        rows.map((x) => x.data).filter((p) => p.id !== post.reference && p.id !== post.revisionOf),
        r.data.memories,
      ),
      changeLog,
      app,
      secrets: secrets.length ? secrets : undefined,
      ...request,
    }
    // A bare retry carries the original request, which may be the one asking for tests.
    // A continued task works from its staged draft, not from earlier failed attempts.
    if (context.resume) context.retry = undefined
    testsRequested ||= asksForTests(context.retry?.editGoal ?? context.resume?.goal ?? '')
    testsToWrite ||=
      !post.repair && asksToWriteTests(context.retry?.editGoal ?? context.resume?.goal ?? '')
    // The investigator's requests share Rally's queue, daily limits and task limit.
    const investigate = async (
      input: Pick<Investigation, 'question' | 'request' | 'errors' | 'sources'>,
    ) => {
      const tokens = { input: 0, output: 0 }
      const send: SendChat = async (messages, tools, last) => {
        const finish = last || tokens.input + tokens.output > investigatorTokens
        const body = JSON.stringify(
          chatBody(
            catalogue[model].bedrock,
            messages,
            tools,
            investigatorReply,
            finish ? reportTool : undefined,
          ),
        )
        const cost = estimateTokens(body) + 512 + investigatorReply
        if (cost > tokensLeft()) throw new BudgetLimit('This task has too few tokens left.')
        let settle: Awaited<ReturnType<typeof reserve>> | undefined
        let submitted = false
        let actual: number | undefined
        try {
          for (;;) {
            const reply = await queue.run({ signal, deadline, activity }, async () => {
              guard()
              settle ??= await reserve(post.actor.id, model, cost, false)
              post.calls = (post.calls ?? 0) + 1
              submitted = true
              progress({ phase: 'thinking' })
              try {
                return await sendChat(
                  body,
                  { region: env.BEDROCK_REGION, key: env.BEDROCK_API_KEY, signal },
                  {
                    text() {},
                    usage(u) {
                      actual = u.total
                      tokens.input += u.input ?? 0
                      tokens.output += u.total - (u.input ?? 0)
                    },
                    refused() {
                      submitted = false
                    },
                  },
                )
              } catch (e) {
                if (!(e instanceof Throttled)) throw e
                slowDown(e)
              }
            })
            if (reply) return reply
          }
        } finally {
          progress()
          post.tokens = (post.tokens ?? 0) + (actual ?? (submitted ? cost : 0))
          if (actual !== undefined || !submitted) await settle?.(actual ?? 0)
          void r.showUsage().catch(logFault)
        }
      }
      try {
        const readLogs = workspace && runtimes ? appLogs : undefined
        return await lookInto({ ...input, readLogs, send, signal, activity })
      } finally {
        post.steps?.push({ stage: 'investigate', tokens })
      }
    }
    const result = await runAgent({
      resume: continued?.changes,
      steps: (post.steps = []),
      // Edits are reviewed against the request before they are offered.
      review: !plan,
      // The stored errors apply only when the draft came back unchanged by others.
      resumeErrors: continued && !request.resume?.reset ? continued.errors : undefined,
      timedOut: () => signal.aborted && !abort.signal.aborted,
      cancelled: () => abort.signal.aborted,
      contextTokens: contextLimit,
      plan,
      chat: post.mode === 'chat',
      base,
      scope: post.scope!,
      context,
      calls: env.AI_TASK_CALLS,
      outputTokens,
      tools: env.AI_TASK_TOOLS,
      repairs: env.AI_REPAIRS,
      guard,
      activity,
      check,
      verify: !workspace || runtimes,
      verifyCommand: workspace && runtimes ? verifyCommand : undefined,
      resolvePackage: workspace ? (name) => resolvePackage(name, signal) : undefined,
      tokensLeft,
      readLogs: workspace && runtimes ? appLogs : undefined,
      runCommand:
        workspace && runtimes
          ? (sources, command) => workspaceFor(r).exec(sources, command, 180, signal)
          : undefined,
      ask: (type, input) =>
        askHelper(post.actor.id, type, input, {
          signal,
          spent(tokens) {
            post.tokens = (post.tokens ?? 0) + tokens.input + tokens.output
            post.steps?.push({ stage: type, tokens })
          },
        }),
      investigate: env.AI_INVESTIGATOR ? investigate : undefined,
      async call(input, { final, stage, act, used }) {
        // Small calls set aside a small reply, so a task is not stopped by tokens it would never use.
        const most = Math.min(outputTokens, replyTokens[stage?.type ?? 'step'] ?? outputTokens)
        const retryEdit = !!context.retry?.editGoal
        const system = stage
          ? stageInstructions(stage, workspace)
          : instructions(plan, final, retryEdit, workspace)
        const taskRemaining = tokensLeft()
        const make = (output: number) => (value: string) =>
          stepRequest(catalogue[model], system, render(value), output, {
            plan,
            final,
            retryEdit: retryEdit || !!request.suspects?.length,
            act,
            stage,
          })
        const fit = (available: number) => {
          const judging = stage?.type === 'review'
          try {
            return fitRequest(input, make(most), available, most, contextLimit, judging)
          } catch (error) {
            // Near the end of an allowance a shorter reply is better than none.
            if (!(error instanceof BudgetLimit) || most <= shortReply) throw error
            return fitRequest(input, make(shortReply), available, shortReply, contextLimit, judging)
          }
        }
        let fitted = fit(taskRemaining)
        let inputTokens: number | undefined, cachedTokens: number | undefined
        // Every request that reached the model, also one whose reply could not be used.
        const spent = { input: 0, output: 0 }
        let settle: Awaited<ReturnType<typeof reserve>> | undefined
        let submitted = false,
          actual: number | undefined
        try {
          // Retry only explicit throttling responses. Keep the same reservation
          // and agent step because the rejected request produced no generation.
          for (;;) {
            const raw = await queue.run({ signal, deadline, activity }, async () => {
              guard()
              const retrying = !!settle
              if (!settle) {
                try {
                  settle = await reserve(post.actor.id, model, fitted.cost, !post.calls)
                } catch (error) {
                  if (!(error instanceof TokenAllowance)) throw error
                  // No request was sent. Drop optional context before making a smaller reservation.
                  try {
                    fitted = fit(Math.min(taskRemaining, error.remaining))
                  } catch (fitError) {
                    throw fitError instanceof BudgetLimit ? error : fitError
                  }
                  settle = await reserve(post.actor.id, model, fitted.cost, !post.calls)
                }
              }
              guard()
              post.calls = (post.calls ?? 0) + 1
              if (retrying) post.retries = (post.retries ?? 0) + 1
              // An interrupted request may have already reached the provider.
              submitted = true
              const { body } = fitted
              progress({ phase: 'thinking' })
              // Drop text streamed by an earlier step or a reply that broke off, so it never repeats.
              if (post.reply) {
                post.reply = ''
                r.broadcast({ type: 'post', post })
              }
              try {
                return await sendStep(
                  body,
                  { region: env.BEDROCK_REGION, key: env.BEDROCK_API_KEY, signal },
                  {
                    text(delta) {
                      guard()
                      post.reply += delta
                      r.broadcast({ type: 'delta', id: post.id, delta })
                    },
                    writing(path) {
                      if (post.progress?.path !== path) progress({ phase: 'writing', path })
                    },
                    usage(u) {
                      actual = u.total
                      inputTokens = u.input
                      cachedTokens = u.cached
                      spent.input += u.input ?? 0
                      spent.output += u.total - (u.input ?? 0)
                      used({ ...spent })
                    },
                    refused() {
                      submitted = false
                    },
                  },
                )
              } catch (e) {
                if (e instanceof BadReply && !submitted) queue.cooldown(5000)
                if (!(e instanceof Throttled)) throw e
                slowDown(e)
              }
            })
            if (raw === undefined) continue
            try {
              return JSON.parse(raw)
            } catch {
              throw new BadReply('it was not valid JSON', finishedParts(raw))
            }
          }
        } finally {
          progress()
          const { cost, prompt, input: fittedInput } = fitted
          post.tokens = (post.tokens ?? 0) + (actual ?? (submitted ? cost : 0))
          // Record the largest request: how much of the context window this task used.
          const size = inputTokens ?? (submitted ? prompt : 0)
          if (size && size > (post.context?.used ?? 0))
            post.context = {
              used: size,
              window,
              cached: cachedTokens,
              parts: contextParts(system, fittedInput, size),
            }
          if (actual !== undefined || !submitted) await settle?.(actual ?? 0)
          void r.showUsage().catch(logFault)
        }
      },
    })
    // A stopped task is saved with its draft even after its deadline, so it can be continued.
    const stopped = result.kind === 'stopped'
    const settled = stopped || result.kind === 'partial' ? alive : guard
    settled()
    const completed: Post = {
      ...post,
      reply:
        result.reply +
        (noTests && result.changes ? ' `npm test` found no test files, so no tests ran.' : ''),
      changes: result.changes,
      compiled: stopped ? undefined : result.compiled,
      partial: result.kind === 'partial' || stopped,
      resumable: stopped || result.kind === 'partial' || undefined,
      suggestion: result.suggestion,
      plan: result.kind === 'plan',
      status:
        stopped || result.kind === 'blocked'
          ? 'failed'
          : result.kind === 'ask'
            ? 'waiting'
            : result.changes
              ? 'review'
              : 'done',
    }
    if (stopped) {
      completed.activity = [...post.activity, result.stopReason ?? 'Stopped before finishing.']
      completed.remaining = result.checkOutput
    }
    if ((result.kind === 'blocked' || result.kind === 'partial') && result.stopReason)
      completed.activity = [...post.activity, result.stopReason]
    const work = workSummary(result.changes, completed.activity)
    completed.summary = work && (stopped ? 'Unfinished draft, not applied:\n' + work : work)
    completed.digest = digest(completed)
    if (result.kind === 'finish' && result.changes && post.mode === 'auto') {
      await applyChecked(
        r,
        async () => {
          guard()
          return completed
        },
        check,
      )
    } else
      await r.run(async () => {
        settled()
        await r.put(completed)
      })
    // The continued task's draft now lives in this one.
    if (continued && completed.changes?.length) {
      const old = (await posts.findOne({ _id: continued.from, project: r.id }))?.data
      if (old?.resumable)
        await r.run(() =>
          r.put({
            ...old,
            resumable: false,
            status: old.status === 'review' ? 'rejected' : old.status,
            activity: [...old.activity, 'Continued in a later request'],
          }),
        )
    }
  } catch (e) {
    const cancelled = abort.signal.aborted
    if (!signal.aborted && !(e instanceof Problem)) logFault(e)
    post.activity.push(
      cancelled
        ? 'Request cancelled'
        : signal.aborted
          ? 'Task timed out.'
          : e instanceof Problem
            ? e.message
            : 'Agent response unavailable or incomplete. Try a smaller task.',
    )
    if (!r.deleted)
      await r.run(() =>
        r.put({
          ...post,
          reply:
            !signal.aborted && e instanceof BudgetLimit
              ? e.message
              : (e instanceof BadReply ? e.message + ' ' : '') + 'No changes were applied.',
          status: cancelled ? 'cancelled' : 'failed',
        }),
      )
  } finally {
    console.info(
      JSON.stringify({
        event: 'ai',
        model,
        ms: Date.now() - start,
        calls: post.calls,
        retries: post.retries ?? 0,
        tokens: post.tokens,
        cancelled: abort.signal.aborted,
      }),
    )
  }
}
