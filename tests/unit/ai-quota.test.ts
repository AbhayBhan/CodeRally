import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { Collection } from 'mongodb'
import { dailyLimits, type Post, type ServerEvent, type Source, type User } from '@rally/shared'
import type { Room } from '../../backend/src/services/room.ts'

Object.assign(process.env, {
  APP_ORIGIN: 'http://localhost:5173',
  PREVIEW_ORIGIN: 'http://localhost:5174',
  COMPILER_URL: 'http://localhost:4000',
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  BEDROCK_API_KEY: 'test',
  BEDROCK_REGION: 'ap-south-1',
  AI_MODELS: 'qwen3-coder-next,devstral-2',
  AI_USER_REQUESTS: '40',
  AI_USER_TOKENS: '500000',
  AI_GLOBAL_TOKENS: '5000000',
  AI_CONCURRENCY: '3',
  AI_CONTEXT_TOKENS: '1000000',
  AI_OUTPUT_TOKENS: '6000',
  AI_REQUEST_GAP_MS: '5000',
  AI_TASK_SECONDS: '125',
  AI_PAUSED: 'false',
  RUNTIME_PROVIDER: 'none',
})
const { send } = await import('../../backend/src/services/ai.ts')
const { dailyUsage, reserve } = await import('../../backend/src/services/allowance.ts')
const { accounts, history, posts, usage } = await import('../../backend/src/repository/collections.ts')
const { mongo } = await import('../../backend/src/repository/client.ts')

// Pieces of a reply as Chat Completions streams it.
const events = (parts: object[]) =>
  new Response(parts.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''))
const callStep = (raw: string) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'rally_step', arguments: raw } }] } }],
})
function stepResponse(step: object, usage = { prompt_tokens: 2000, total_tokens: 2100 }) {
  return events([
    callStep(JSON.stringify(step)),
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage },
  ])
}

function mockStore(t: TestContext) {
  const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => [] }
  t.mock.method(history, 'find', () => cursor)
  t.mock.method(posts, 'find', () => cursor)
  t.mock.method(Collection.prototype, 'updateOne', async () => ({ matchedCount: 1 }))
  t.mock.method(mongo, 'withSession', async (use: (session: unknown) => Promise<unknown>) =>
    use({ withTransaction: (run: () => Promise<unknown>) => run() }),
  )
}

test('one request may use 300,000 tokens unless the operator sets another limit', async () => {
  const { env } = await import('../../backend/src/config.ts')
  const { readFileSync } = await import('node:fs')
  assert.equal(env.AI_TASK_TOKENS, 300_000)
  assert.match(readFileSync('.env.example', 'utf8'), /^AI_TASK_TOKENS=300000$/m)
})

test('two customers share one model, one request at a time in turn', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  mockStore(t)
  t.mock.method(accounts, 'findOne', async () => null)
  t.mock.method(usage, 'findOneAndUpdate', async () => ({ tokens: 1, requests: 1 }))
  t.mock.method(usage, 'updateMany', async () => ({}))

  const files: Source[] = ['focused.ts', 'other.ts', 'big.ts'].map((path, index) => ({
    id: path,
    path,
    folder: false,
    text: '// source\n'.repeat(index === 2 ? 7000 : 860),
  }))
  const completed: Post[] = []
  const events: string[] = []
  const progress: (string | undefined)[] = []
  const requests: { at: number; prompt: string }[] = []
  let finishFirst!: () => void
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    // The instructions, then one message with the state of the task and the request.
    const { messages } = JSON.parse(String(init.body))
    const block = (name: string) =>
      messages[1].content.match(new RegExp(`<${name}>\\n([^]*)\\n</${name}>`))[1]
    const state = JSON.parse(block('state'))
    requests.push({ at: Date.now(), prompt: block('request') })
    if (requests.length === 1)
      await new Promise<void>((resolve) => {
        finishFirst = resolve
      })
    init.signal?.throwIfAborted()
    return stepResponse(
      state.results
        ? {
            kind: 'plan',
            tools: [],
            message: 'Update the focused module and check its callers.',
            suggestion: '',
          }
        : {
            kind: 'continue',
            tools: [{ tool: 'read_file', path: 'big.ts', start: 1, end: 1 }],
            message: '',
            suggestion: '',
          },
    )
  })
  function project(id: string, user: User) {
    return {
      id,
      data: { revision: 0, threads: [{ id: 'thread' }], items: files },
      sources: () => files,
      jobs: new Map(),
      check: (actor: User) => assert.equal(actor.id, user.id),
      run: (operation: () => Promise<unknown>) => operation(),
      put: async (post: Post) => {
        if (post.status !== 'running') completed.push(post)
      },
      showUsage: async () => {},
      broadcast: (event: ServerEvent) => {
        if (event.type === 'post') events.push(event.post.activity.at(-1) ?? '')
        if (event.type === 'progress' && id === 'one') progress.push(event.progress?.phase)
      },
    } as unknown as Room
  }
  const first = { id: 'first', name: 'First' }
  const second = { id: 'second', name: 'Second' }
  const action = { type: 'send', mode: 'plan', thread: 'thread' } as const
  await send(project('one', first), first, {
    ...action,
    files: [],
    prompt: 'Plan changes to focused.ts for First',
  })
  await send(project('two', second), second, {
    ...action,
    files: [],
    prompt: 'Plan changes to focused.ts for Second',
  })
  await setImmediate()
  assert.equal(requests.length, 1)
  finishFirst()
  await setImmediate()
  assert.ok(events.includes('Waiting for the current model request to finish'))
  // The other customer goes next, one gap after the first response ends.
  for (let turn = 0; turn < 3; turn++) {
    t.mock.timers.tick(5_000)
    await setImmediate()
  }
  assert.deepEqual(
    requests.map((request) => request.at),
    [0, 5_000, 10_000, 15_000],
  )
  assert.deepEqual(
    requests.map((request) => request.prompt),
    [
      'Plan changes to focused.ts for First',
      'Plan changes to focused.ts for Second',
      'Plan changes to focused.ts for First',
      'Plan changes to focused.ts for Second',
    ],
  )
  assert.deepEqual(
    completed.map((post) => post.status),
    ['done', 'done'],
  )
  assert.deepEqual(
    completed.map((post) => post.calls),
    [2, 2],
  )
  assert.ok(completed.every((post) => post.plan))
  // Each model call shows as thinking and clears when it ends, so nothing is stored with the post.
  assert.deepEqual(progress, ['thinking', undefined, 'thinking', undefined])
  assert.ok(completed.every((post) => !('progress' in post)))
})

test('the account exemption bypasses only its personal limits and preserves usage tracking', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  mockStore(t)
  t.mock.method(accounts, 'findOne', async ({ id }: { id: string }) => ({
    company: 'acme',
    aiAllowanceExempt: id === 'operator',
  }))
  let sharedSpent = 0,
    modelSpent = 0
  t.mock.method(
    usage,
    'findOneAndUpdate',
    async ({ _id }: { _id: string }, { $inc }: { $inc: { tokens: number } }) => {
      if (_id.endsWith(':global')) return { tokens: sharedSpent + $inc.tokens, requests: 1 }
      if (_id.includes(':model:')) return { tokens: modelSpent + $inc.tokens, requests: 1 }
      return { tokens: 500_000 + $inc.tokens, requests: _id.endsWith(':token-capped') ? 1 : 41 }
    },
  )
  const settle = t.mock.method(usage, 'updateMany', async () => ({}))
  const answer = { kind: 'answer', tools: [], message: 'Ready.', suggestion: '' }
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    stepResponse(answer, { prompt_tokens: 800, total_tokens: 900 }),
  )

  async function tryAccount(id: string) {
    let complete!: (post: Post) => void
    const completed = new Promise<Post>((resolve) => {
      complete = resolve
    })
    const user = { id, name: 'Same display name' }
    const r = {
      id: 'project',
      data: { revision: 0, threads: [{ id: 'thread' }], items: [] },
      sources: () => [],
      jobs: new Map(),
      check: (actor: User) => assert.equal(actor.id, id),
      run: (operation: () => Promise<unknown>) => operation(),
      put: async (post: Post) => {
        if (post.status !== 'running') complete(post)
      },
      showUsage: async () => {},
      broadcast() {},
    } as unknown as Room
    await send(r, user, {
      type: 'send',
      mode: 'chat',
      thread: 'thread',
      files: [],
      prompt: 'What is next?',
    })
    const result = await completed
    await setImmediate()
    t.mock.timers.tick(60_000)
    return result
  }

  assert.equal((await tryAccount('operator')).status, 'done')
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(settle.mock.callCount(), 1)
  assert.deepEqual(settle.mock.calls[0].arguments[0], {
    _id: { $in: ['1970-01-01:operator', '1970-01-01:acme:model:qwen3-coder-next', '1970-01-01:global'] },
  })
  assert.match((await tryAccount('request-capped')).reply, /Your daily AI request limit/)
  assert.match((await tryAccount('token-capped')).reply, /Your daily AI allowance/)
  // The exemption does not lift a model's own limit or the shared one.
  modelSpent = 1_000_000
  assert.match((await tryAccount('operator')).reply, /Your company's daily limit for Qwen3 Coder Next/)
  modelSpent = 0
  sharedSpent = 5_000_000
  assert.match((await tryAccount('operator')).reply, /The shared daily AI allowance/)
  assert.equal(fetch.mock.callCount(), 1)
})

test('a reply that breaks off is asked again, and its partial text never repeats', async (t) => {
  // Later than the earlier tests, whose pauses the shared queue still remembers.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 3_600_000 })
  mockStore(t)
  t.mock.method(accounts, 'findOne', async () => null)
  t.mock.method(usage, 'findOneAndUpdate', async () => ({ tokens: 1, requests: 1 }))
  t.mock.method(usage, 'updateMany', async () => ({}))
  const plan = { kind: 'plan', tools: [], message: 'Reuse the layout.', suggestion: '' }
  const replies = [
    // The stream ends partway through the message.
    () => events([callStep('{"kind":"plan","tools":[],"message":"Reuse the')]),
    () => new Response('busy', { status: 503 }),
    () => stepResponse(plan),
  ]
  const fetch = t.mock.method(globalThis, 'fetch', async () => replies.shift()!())
  let reply = ''
  let completed: Post | undefined
  const user = { id: 'one', name: 'One' }
  const r = {
    id: 'project',
    data: { revision: 0, threads: [{ id: 'thread' }], items: [] },
    sources: () => [],
    jobs: new Map(),
    check() {},
    run: (operation: () => Promise<unknown>) => operation(),
    put: async (post: Post) => {
      if (post.status !== 'running') completed = post
    },
    // What a browser shows: whole posts replace the text, deltas add to it.
    showUsage: async () => {},
    broadcast: (event: ServerEvent) => {
      if (event.type === 'post') reply = event.post.reply
      if (event.type === 'delta') reply += event.delta
    },
  } as unknown as Room
  await send(r, user, {
    type: 'send',
    mode: 'plan',
    thread: 'thread',
    files: [],
    prompt: 'Plan the layout',
  })
  for (let turn = 0; turn < 4; turn++) {
    await setImmediate()
    t.mock.timers.tick(5_000)
  }
  await setImmediate()
  assert.equal(fetch.mock.callCount(), 3)
  assert.equal(completed?.status, 'done')
  assert.equal(completed?.calls, 3)
  assert.equal(reply, 'Reuse the layout.')
})

test('a company running out of one model keeps the others, and other companies keep both', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-24T18:30:00Z') })
  mockStore(t)
  t.mock.method(accounts, 'findOne', async ({ id }: { id: string }) => ({
    company: id === 'other' ? 'globex' : 'acme',
    aiAllowanceExempt: id === 'operator',
  }))
  const day = '2026-12-24:'
  const rows = new Map<string, number>([[day + 'acme:model:qwen3-coder-next', 980_000]])
  t.mock.method(
    usage,
    'findOneAndUpdate',
    async ({ _id }: { _id: string }, { $inc }: { $inc: { tokens: number } }) => {
      rows.set(_id, (rows.get(_id) ?? 0) + $inc.tokens)
      return { tokens: rows.get(_id), requests: 1 }
    },
  )
  t.mock.method(
    usage,
    'updateMany',
    async ({ _id }: { _id: { $in: string[] } }, { $inc }: { $inc: { tokens: number } }) => {
      for (const id of _id.$in) rows.set(id, rows.get(id)! + $inc.tokens)
    },
  )
  t.mock.method(usage, 'find', ({ _id }: { _id: { $in: string[] } }) => ({
    toArray: async () =>
      _id.$in.flatMap((id) => (rows.has(id) ? [{ _id: id, tokens: rows.get(id), requests: 1 }] : [])),
  }))
  await assert.rejects(
    reserve('one', 'qwen3-coder-next', 50_000, true),
    (e: Error & { remaining?: number }) => {
      assert.match(e.message, /Your company's daily limit for Qwen3 Coder Next has 20,000 tokens left/)
      return e.remaining === 20_000
    },
  )
  rows.set(day + 'acme:model:glm-5', 980_000)
  await assert.rejects(
    reserve('one', 'glm-5', 50_000, true),
    /Your company's daily limit for GLM 5 has 20,000 tokens left/,
  )
  // A real transaction undoes the refused reservation.
  rows.clear()
  rows.set(day + 'acme:model:qwen3-coder-next', 980_000)
  // Another company has a full limit of its own.
  const other = await reserve('other', 'qwen3-coder-next', 50_000, true)
  assert.equal(
    (await dailyUsage({ id: 'other', name: 'Other' })).models['qwen3-coder-next'].used,
    50_000,
  )
  await other(0)
  const settle = await reserve('one', 'devstral-2', 50_000, true)
  await settle(12_000)
  const one = await dailyUsage({ id: 'one', name: 'One' })
  assert.deepEqual(one, {
    resets: Date.parse('2026-12-25T00:00:00Z'),
    you: { used: 12_000, cap: 500_000 },
    shared: { used: 12_000, cap: 5_000_000 },
    models: { 'qwen3-coder-next': { used: 980_000, cap: 1_000_000 } },
  })
  assert.equal((await dailyUsage({ id: 'operator', name: 'Operator' })).you, undefined)
  // The composer's view: Qwen is used up, Devstral is fine, and yesterday's numbers expire.
  const states = (model: string, now = Date.now()) =>
    dailyLimits(one, model, now).map(({ scope, state }) => scope + ' ' + state)
  assert.deepEqual(states('qwen3-coder-next'), ['company reached', 'you fine', 'shared fine'])
  assert.deepEqual(states('devstral-2'), ['you fine', 'shared fine'])
  assert.deepEqual(states('qwen3-coder-next', one.resets), [])
  one.you!.used = 400_000
  assert.equal(states('devstral-2')[0], 'you close')
})

test('a message that carries on from a stopped draft resumes it, with its own instructions', async (t) => {
  // Later than the earlier tests, whose pauses the shared queue still remembers.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 7_200_000 })
  mockStore(t)
  t.mock.method(accounts, 'findOne', async () => null)
  t.mock.method(usage, 'findOneAndUpdate', async () => ({ tokens: 1, requests: 1 }))
  const settled = t.mock.method(usage, 'updateMany', async () => ({}))
  const user = { id: 'one', name: 'One' }
  const file: Source = { id: 'hud', path: 'src/HUD.ts', folder: false, text: 'draft' }
  const old = {
    id: 'old',
    thread: 'thread',
    actor: user,
    prompt: 'Build a driving game',
    reply: 'Stopped before finishing',
    mode: 'review',
    status: 'failed',
    resumable: true,
    changes: [{ after: file }],
    activity: [],
  }
  // A later request that changed nothing does not hide the draft.
  const rows = [{ data: { id: 'later', actor: user, status: 'done', activity: [] } }, { data: old }]
  const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => rows }
  t.mock.method(posts, 'find', () => cursor)
  t.mock.method(posts, 'findOne', async () => null)
  let replies: (() => Response)[] = []
  const sent: { model: string; reasoning_effort?: string }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    // Only the small decision is answered; the task itself is not under test.
    if (body.model !== 'openai.gpt-oss-20b') return new Response('no', { status: 400 })
    sent.push(body)
    return replies.shift()!()
  })
  async function say(prompt: string, answers: (() => Response)[]) {
    replies = answers
    sent.length = 0
    let first: Post | undefined
    let finished = false
    const r = {
      id: 'project',
      data: { revision: 0, threads: [{ id: 'thread' }], items: [] },
      sources: () => [],
      present: (post: Post) => post,
      jobs: new Map(),
      check() {},
      run: (operation: () => Promise<unknown>) => operation(),
      put: async (post: Post) => {
        first ??= structuredClone(post)
        if (post.status !== 'running') finished = true
      },
      showUsage: async () => {},
      broadcast() {},
    } as unknown as Room
    await send(r, user, { type: 'send', mode: 'review', thread: 'thread', files: [], prompt })
    for (let turn = 0; turn < 20 && !finished; turn++) {
      await setImmediate()
      t.mock.timers.tick(5_000)
    }
    await setImmediate()
    assert.ok(finished)
    return first!.goal
  }
  const carryOn = (value: boolean) => () => stepResponse({ carryOn: value })
  const goal = await say('Fix the import in HUD.ts, then finish.', [carryOn(true)])
  assert.match(goal!, /^Build a driving game\n\n.*\nFix the import in HUD\.ts, then finish\.$/)
  assert.equal(sent.length, 1)
  assert.ok(settled.mock.callCount() > 0)
  // A bare "continue" needs no decision.
  assert.equal(await say('continue', []), 'Build a driving game')
  assert.equal(sent.length, 0)
  assert.equal(await say('Build a todo list instead', [carryOn(false)]), undefined)
  // An unusable answer is asked for once more. Without one, the message starts a new task.
  assert.ok(await say('and add rain', [() => stepResponse({ other: 1 }), carryOn(true)]))
  assert.equal(sent.length, 2)
  const failed = () => new Response('no', { status: 400 })
  assert.equal(await say('and add rain', [failed]), undefined)
})
