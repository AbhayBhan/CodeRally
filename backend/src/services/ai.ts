import { randomUUID } from 'node:crypto'
import { agentRequest, readAzureStream } from '../agent/azure.ts'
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
} from '@rally/shared'
import { continueOnly, digest, memoryContext, workSummary, type TaskContext } from '../agent/memory.ts'
import { runAgent } from '../agent/orchestrator.ts'
import { instructions } from '../agent/instructions.ts'
import { BudgetLimit, contextParts, fitRequest } from '../agent/budget.ts'
import { ModelQueue } from '../agent/model-queue.ts'
import { stageInstructions } from '../agent/build-plan.ts'
import { applyChecked } from '../agent/apply.ts'
import { validateDraft } from '../agent/compile.ts'
import { latestVersion } from '../agent/packages.ts'
import { enabled as runtimes, existing, workspaceFor } from '../runtime/workspace.ts'
import { secretNames } from './secrets.ts'
import { cleanTitle, fallbackTitle } from '../agent/titles.ts'
import {
  addsTests,
  asksForTests,
  asksToWriteTests,
  isTestFile,
  ranNoTests,
} from '../agent/test-output.ts'
import { contextWindow, env, models, modelTpm } from '../config.ts'
import { transaction } from '../repository/database.ts'
import { accounts, history, posts, usage } from '../repository/collections.ts'
import type { Room } from './room.ts'

type Request = Extract<Action, { type: 'send' }>
// Waiting out throttling is cheaper than losing a task's draft. The task deadline still applies.
const maxRateLimitRetries = 8
const queues = new Map(
  models.map((model) => {
    const tpm = modelTpm(model)
    // Azure's estimate can differ from ours. Leave room for that variance and outside traffic.
    const budget = tpm === undefined ? undefined : Math.max(1, Math.floor(tpm * 0.9))
    return [model, new ModelQueue(env.AI_REQUEST_GAP_MS, budget)]
  }),
)
// Tokens per minute each deployment allows, from Azure's response headers.
const tokenLimits = new Map<string, number>()
const perMinute = (model: string) => {
  const limit = tokenLimits.get(model)
  return limit ? model + ' allows ' + limit.toLocaleString('en-US') + ' tokens a minute on Azure' : ''
}

function retryDelay(headers: Headers) {
  const milliseconds = headers.get('retry-after-ms') ?? headers.get('x-ms-retry-after-ms')
  const retryAfter = headers.get('retry-after')?.trim()
  const waits: number[] = []
  if (milliseconds?.trim() && Number.isFinite(Number(milliseconds)) && Number(milliseconds) >= 0)
    waits.push(Number(milliseconds))
  if (retryAfter) {
    const ms = Number.isFinite(Number(retryAfter))
      ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - Date.now()
    if (Number.isFinite(ms) && ms >= 0) waits.push(ms)
  }
  return waits.length ? Math.max(1000, ...waits) : 60000
}

let active = 0
class TokenAllowance extends BudgetLimit {
  constructor(
    readonly remaining: number,
    requested: number,
    shared: boolean,
  ) {
    super(
      (shared ? 'The shared daily AI allowance' : 'Your daily AI allowance') +
        ' has ' +
        remaining.toLocaleString('en-US') +
        ' tokens left. Rally estimated ' +
        requested.toLocaleString('en-US') +
        ' tokens for this step. The allowance resets at 00:00 UTC.',
      429,
    )
  }
}

async function reserve(user: string, cost: number, first: boolean) {
  const day = new Date().toISOString().slice(0, 10)
  const keys = [day + ':' + user, day + ':global']
  await transaction(async (session) => {
    const exempt = await accounts.findOne(
      { id: user, aiAllowanceExempt: true },
      { session, projection: { _id: 1 } },
    )
    for (const [i, _id] of keys.entries()) {
      const row = await usage.findOneAndUpdate(
        { _id },
        { $inc: { requests: first ? 1 : 0, tokens: cost } },
        { session, upsert: true, returnDocument: 'after' },
      )
      ensure(row, 'Could not reserve the AI allowance.')
      if (!i && exempt) continue
      const cap = i ? env.AI_GLOBAL_TOKENS : env.AI_USER_TOKENS
      if (!i && row.requests > env.AI_USER_REQUESTS)
        throw new BudgetLimit('Your daily AI request limit is reached. It resets at 00:00 UTC.', 429)
      if (row.tokens > cap) throw new TokenAllowance(Math.max(0, cap - (row.tokens - cost)), cost, !!i)
      if (row.tokens > cap * 0.85)
        console.warn(JSON.stringify({ event: 'ai_allowance_high', scope: i ? 'global' : 'user' }))
    }
  })
  return async (actual: number) =>
    transaction((session) =>
      usage.updateMany({ _id: { $in: keys } }, { $inc: { tokens: actual - cost } }, { session }),
    )
}
// Conversations being named now, so two quick first messages name it once.
const naming = new Set<string>()
// Name a new conversation from its first message with GPT-OSS, a small internal call counted in
// the person's usage. Without that deployment, or if the call fails, use the message's first words.
async function nameThread(r: Room, thread: string, prompt: string, user: User) {
  if (naming.has(thread)) return
  naming.add(thread)
  try {
    let title = fallbackTitle(prompt)
    const model = models.find((m) => /^gpt-oss/i.test(m))
    if (model && !env.AI_PAUSED)
      try {
        const settle = await reserve(user.id, 1200, false)
        let used = 0
        try {
          const res = await fetch(
            env.AZURE_OPENAI_ENDPOINT.replace(/\/+$/, '').replace(/\/openai\/v1$/, '') +
              '/openai/v1/chat/completions',
            {
              method: 'POST',
              redirect: 'error',
              signal: AbortSignal.timeout(20000),
              headers: { 'api-key': env.AZURE_OPENAI_KEY, 'content-type': 'application/json' },
              body: JSON.stringify({
                model,
                reasoning_effort: 'low',
                // Room for its brief reasoning before the title.
                max_completion_tokens: 600,
                messages: [
                  {
                    role: 'system',
                    content:
                      'Name a conversation from its first message. Reply with only a title of 2 to 6 words in the message language, without quotes or a final full stop.',
                  },
                  { role: 'user', content: prompt.slice(0, 2000) },
                ],
              }),
            },
          )
          const body = (await res.json()) as {
            choices?: { message?: { content?: string } }[]
            usage?: { total_tokens?: number }
          }
          used = body.usage?.total_tokens ?? 0
          const named = cleanTitle(body.choices?.[0]?.message?.content ?? '')
          if (named) title = named
          else
            console.warn(
              JSON.stringify({ event: 'thread_title', status: res.status, used, fallback: true }),
            )
        } finally {
          await settle(used)
        }
      } catch (e) {
        console.warn(JSON.stringify({ event: 'thread_title', error: (e as Error).message }))
      }
    await r.run(async () => {
      if (r.deleted || !r.data.threads.find((t) => t.id === thread)?.auto) return
      await r.save({ threads: r.data.threads.map((t) => (t.id === thread ? { id: t.id, title } : t)) })
    })
  } catch {
  } finally {
    naming.delete(thread)
  }
}
export async function send(r: Room, user: User, a: Request) {
  ensure(
    r.data.threads.some((t) => t.id === a.thread),
    'Thread unavailable',
  )
  if (r.data.threads.find((t) => t.id === a.thread)?.auto) void nameThread(r, a.thread, a.prompt, user)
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
  ensure(
    active < env.AI_CONCURRENCY && !Array.from(r.jobs.values()).some((j) => j.user === user.id),
    'AI busy. Retry when a running task finishes.',
    429,
  )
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
  // Continue a stopped task from its saved draft. The Continue button names the task; a bare
  // "continue" picks the author's latest task in this thread if it stopped with a draft.
  let from: Post | undefined
  if (a.mode === 'review' || a.mode === 'auto') {
    let candidate: Post | undefined
    if (a.continueOf)
      candidate = (await posts.findOne({ _id: a.continueOf, project: r.id, 'data.thread': a.thread }))
        ?.data
    else if (continueOnly.test(a.prompt)) {
      const [latest] = await posts
        .find({ project: r.id, 'data.thread': a.thread, 'data.mode': { $ne: 'comment' } })
        .sort({ 'data.at': -1 })
        .limit(1)
        .toArray()
      if (latest?.data.actor.id === user.id) candidate = latest.data
    }
    candidate = candidate && r.present(candidate)
    const resumable =
      candidate?.resumable &&
      candidate.changes?.length &&
      (candidate.status === 'failed' || candidate.status === 'review')
    if (a.continueOf) ensure(resumable, 'That draft can no longer be continued.')
    if (resumable) from = candidate
  }
  ensure(!(from && (a.reference || a.revisionOf)), 'Choose one reference.')
  const continued = from && { from: from.id, ...reconcile(base, from.changes!) }
  const goal = from && (from.goal ?? from.prompt)
  if (goal) post.goal = goal
  const resume: TaskContext['resume'] = from && {
    goal: goal!,
    stoppedBecause: from.reply.slice(0, 500),
    lastProgress: from.activity
      .findLast((e) => /^(?:Progress|Plan) · /.test(e))
      ?.replace(/^(?:Progress|Plan) · /, '')
      .slice(0, 500),
    remainingErrors:
      from.remaining?.slice(-600) ??
      from.activity.findLast((e) => /^(?:Checks failed|Compilation failed)/.test(e))?.slice(0, 600),
    reset: continued!.conflicts.length
      ? continued!.conflicts.map((c) => (c.after ?? c.before)!.path)
      : undefined,
    note: 'The user asked to continue this stopped attempt. Its unfinished draft is staged and in draftFiles. Finish resume.goal from it instead of starting over, and do not read those files again. diagnostics holds the checks it last failed. Files in resume.reset changed meanwhile and were left at their current version.',
  }
  // Atomically claim a slot after the last awaited lookup.
  ensure(active < env.AI_CONCURRENCY, 'AI busy. Try again shortly.', 429)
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
    })
  return { id }
}

async function execute(
  r: Room,
  post: Post,
  model: string,
  base: Source[],
  abort: AbortController,
  request: {
    request: string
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
  const contextLimit = Math.min(
    Math.floor(Math.min(window, env.AI_CONTEXT_TOKENS ?? window) * 0.95),
    queue.tokenBudget ?? Infinity,
  )
  const maxOutput = queue.tokenBudget
    ? Math.min(env.AI_OUTPUT_TOKENS, Math.max(1, Math.floor(contextLimit / 3)))
    : env.AI_OUTPUT_TOKENS
  const workTime = env.AI_TASK_SECONDS * 1000
  let deadline = start + workTime
  let rateLimitRetries = 0
  const timeout = new AbortController()
  const signal = AbortSignal.any([abort.signal, timeout.signal])
  const startTimer = () =>
    setTimeout(
      () => timeout.abort(new DOMException('Task timed out', 'TimeoutError')),
      deadline - Date.now(),
    ).unref()
  let timer: ReturnType<typeof startTimer> | undefined = startTimer()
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
  async function withModelSlot<T>(tokens: number, request: (markSent: () => void) => Promise<T>) {
    if (!queue.tokenBudget) return queue.run({ signal, deadline, activity }, request)
    // Keep the execution timer for model calls and project checks. Bound each wait separately.
    guard()
    const queuedAt = Date.now()
    const waitLimit = AbortSignal.timeout(workTime)
    const waitSignal = AbortSignal.any([signal, waitLimit])
    clearTimeout(timer)
    timer = undefined
    function resumeTimer() {
      if (timer) return
      deadline += Date.now() - queuedAt
      timer = startTimer()
    }
    try {
      return await queue.run(
        { signal: waitSignal, deadline: queuedAt + workTime, activity, tokens },
        (markSent) => {
          resumeTimer()
          return request(markSent)
        },
      )
    } catch (error) {
      if (!timer && waitLimit.aborted && !signal.aborted)
        throw new BudgetLimit('Stopped waiting for the model. Its queue is still busy.')
      throw error
    } finally {
      resumeTimer()
    }
  }
  const workspace = isWorkspaceProject(r.data.items)
  const files = (sources: Source[]) =>
    sources.filter((f) => !f.folder).map(({ path, text }) => ({ path, text }))
  // Workspace drafts are checked with their own scripts in a private copy in the container:
  // typecheck, test and build, whichever exist. A test script Rally adds is run too.
  const verifyCommand = (sources: Source[]) => {
    const manifest = sources.find((f) => f.path === 'package.json' && !f.folder)
    let scripts: Record<string, unknown> = {}
    try {
      scripts = (manifest && JSON.parse(manifest.text).scripts) || {}
    } catch {}
    const steps = [
      typeof scripts.typecheck === 'string' && 'npm run typecheck',
      typeof scripts.test === 'string' && !/no test specified/i.test(scripts.test) && 'npm test',
      typeof scripts.build === 'string' && 'npm run build',
    ].filter(Boolean)
    return steps.length ? steps.join(' && ') : undefined
  }
  // Set by the latest check: `npm test` passed without running any tests.
  let noTests = false
  let testsRequested = asksForTests(post.prompt)
  // The request asks Rally to add or write tests, so a draft must change a test file.
  let testsToWrite = asksToWriteTests(post.prompt)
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
    const result = await workspaceFor(r).exec(files(sources), command, 300, signal)
    if (result.exitCode === 0) {
      noTests = command.includes('npm test') && ranNoTests(result.output)
      if (noTests && testsRequested)
        return [
          {
            message:
              'npm test passed without running any tests, but the request asks for tests. Add focused test files that the test script finds, such as src/<module>.test.ts for Vitest, and make sure they pass.',
          },
        ]
      return []
    }
    const failure =
      result.install && result.install.exitCode !== 0
        ? 'Installing dependencies failed:\n' + result.install.output
        : command + (result.timedOut ? ' timed out' : ' failed') + ':\n' + result.output
    return [{ message: failure.slice(-1900) }]
  }
  try {
    const rows = await posts
      .find(
        { project: r.id, 'data.thread': post.thread, 'data.at': { $lt: post.at } },
        { projection: { 'data.changes': 0, 'data.selection': 0, 'data.errors': 0 } },
      )
      .sort({ 'data.at': -1 })
      .limit(200)
      .toArray()
    // Recent project changes by anyone, so Rally remembers what changed and who changed it.
    const changeLog = (
      await history
        .find(
          { project: r.id },
          { projection: { 'data.changes.after.text': 0, 'data.changes.before.text': 0 } },
        )
        .sort({ 'data.revision': -1 })
        .limit(15)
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
    const app = workspace && runtimes ? await appLogs() : undefined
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
    testsToWrite ||= asksToWriteTests(context.retry?.editGoal ?? context.resume?.goal ?? '')
    const result = await runAgent({
      resume: continued?.changes,
      steps: (post.steps = []),
      // Edits are reviewed against the request before they are offered.
      review: !plan,
      // The stored errors apply only when the draft came back unchanged by others.
      resumeErrors: continued && !request.resume?.reset ? continued.errors : undefined,
      timedOut: () => signal.aborted && !abort.signal.aborted,
      contextTokens: queue.tokenBudget ? contextLimit - maxOutput : contextLimit,
      compactContext: !!queue.tokenBudget,
      plan,
      chat: post.mode === 'chat',
      base,
      scope: post.scope!,
      context,
      calls: env.AI_TASK_CALLS,
      outputTokens: maxOutput,
      tools: env.AI_TASK_TOOLS,
      repairs: env.AI_REPAIRS,
      guard,
      activity,
      check,
      verify: !workspace || runtimes,
      verifyCommand: workspace && runtimes ? verifyCommand : undefined,
      resolvePackage: workspace ? (name) => latestVersion(name, signal) : undefined,
      readLogs: workspace && runtimes ? appLogs : undefined,
      runCommand:
        workspace && runtimes
          ? (sources, command) => workspaceFor(r).exec(sources, command, 180, signal)
          : undefined,
      async call(input, writeOnly, prepare, batch, stage) {
        const output = stage?.type === 'repair' ? Math.min(maxOutput, 1200) : maxOutput
        const system = stage
          ? stageInstructions(stage, workspace)
          : instructions(plan || prepare, writeOnly, !!context.retry?.editGoal, batch, workspace)
        const taskRemaining = env.AI_TASK_TOKENS - (post.tokens ?? 0)
        const fit = (available: number) =>
          fitRequest(
            input,
            (value) =>
              agentRequest(
                env.AZURE_OPENAI_ENDPOINT,
                model,
                system,
                value,
                output,
                plan || prepare,
                writeOnly,
                !!context.retry?.editGoal,
                batch,
                stage,
              ),
            available,
            output,
            contextLimit,
          )
        let fitted = fit(taskRemaining)
        let inputTokens: number | undefined, cachedTokens: number | undefined
        let settle: Awaited<ReturnType<typeof reserve>> | undefined
        let submitted = false,
          actual: number | undefined
        try {
          // Retry only explicit throttling responses. Keep the same reservation
          // and agent step because the rejected request produced no generation.
          for (;;) {
            const raw = await withModelSlot(fitted.cost, async (markSent) => {
              guard()
              const retrying = !!settle
              if (!settle) {
                try {
                  settle = await reserve(post.actor.id, fitted.cost, !post.calls)
                } catch (error) {
                  if (!(error instanceof TokenAllowance)) throw error
                  // No request was sent. Drop optional context before making a smaller reservation.
                  try {
                    fitted = fit(Math.min(taskRemaining, error.remaining))
                  } catch (fitError) {
                    throw fitError instanceof BudgetLimit ? error : fitError
                  }
                  settle = await reserve(post.actor.id, fitted.cost, !post.calls)
                }
              }
              guard()
              post.calls = (post.calls ?? 0) + 1
              if (retrying) post.retries = (post.retries ?? 0) + 1
              // An interrupted request may have already reached the provider.
              submitted = true
              markSent()
              const { request: req, body } = fitted
              const response = await fetch(req.url, {
                method: 'POST',
                redirect: 'error',
                headers: { 'api-key': env.AZURE_OPENAI_KEY, 'content-type': 'application/json' },
                body,
                signal,
              })
              submitted = response.ok
              const limit = Number(response.headers.get('x-ratelimit-limit-tokens'))
              if (limit > 0) tokenLimits.set(model, limit)
              if (response.status === 429) {
                const wait = Math.max(env.AI_REQUEST_GAP_MS, retryDelay(response.headers))
                queue.cooldown(wait)
                await response.body?.cancel().catch(() => {})
                const timeLeft = queue.tokenBudget ? workTime : deadline - Date.now()
                if (rateLimitRetries >= maxRateLimitRetries || wait >= timeLeft)
                  throw new BudgetLimit(
                    'Model quota reached' +
                      (perMinute(model)
                        ? ': ' + perMinute(model) + '. Choose a faster model or raise its limit in Azure'
                        : '') +
                      '. Retry in ' +
                      Math.ceil(wait / 1000) +
                      ' seconds.',
                  )
                rateLimitRetries++
                activity(
                  'Model rate limited' +
                    (perMinute(model) ? ' · ' + perMinute(model) : '') +
                    ' · Retry ' +
                    rateLimitRetries +
                    ' of ' +
                    maxRateLimitRetries,
                )
                return
              }
              ensure(response.ok && response.body, 'The model is unavailable. Try again later.')
              const result = await readAzureStream(
                response.body,
                req.chat,
                {
                  text(delta) {
                    guard()
                    if (prepare) return
                    post.reply += delta
                    r.broadcast({ type: 'delta', id: post.id, delta })
                  },
                  editing() {},
                  usage(u) {
                    actual = u.total
                    inputTokens = u.input
                    cachedTokens = u.cached
                  },
                },
                true,
                req.structured,
              )
              ensure(result, 'Missing agent response.')
              return result
            })
            if (raw !== undefined) return JSON.parse(raw)
          }
        } finally {
          const { cost, prompt, input: fittedInput } = fitted
          post.tokens = (post.tokens ?? 0) + (actual ?? (submitted ? cost : 0))
          // Record the largest request: how much of the context window this task used.
          const used = inputTokens ?? (submitted ? prompt : 0)
          if (used && used > (post.context?.used ?? 0))
            post.context = {
              used,
              window,
              cached: cachedTokens,
              parts: contextParts(system, fittedInput, used),
            }
          if (actual !== undefined || !submitted) await settle?.(actual ?? 0)
        }
      },
    })
    // A stopped task is saved with its draft even after its deadline, so it can be continued.
    const stopped = result.kind === 'stopped'
    ;(stopped ? alive : guard)()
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
    if (result.kind === 'blocked' && result.stopReason)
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
        ;(stopped ? alive : guard)()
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
          reply: !signal.aborted && e instanceof BudgetLimit ? e.message : 'No changes were applied.',
          status: cancelled ? 'cancelled' : 'failed',
        }),
      )
  } finally {
    clearTimeout(timer)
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
