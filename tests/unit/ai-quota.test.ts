import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { Collection } from 'mongodb'
import type { Post, ServerEvent, Source, User } from '@rally/shared'
import type { Room } from '../../backend/src/services/room.ts'

Object.assign(process.env, {
  APP_ORIGIN: 'http://localhost:5173',
  PREVIEW_ORIGIN: 'http://localhost:5174',
  COMPILER_URL: 'http://localhost:4000',
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  AZURE_OPENAI_ENDPOINT: 'https://example.invalid',
  AZURE_OPENAI_KEY: 'test',
  AZURE_OPENAI_DEPLOYMENT: 'gpt-5.4-mini',
  AZURE_OPENAI_ADDITIONAL_DEPLOYMENTS: '',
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
const { accounts, history, posts, usage } = await import('../../backend/src/repository/collections.ts')
const { mongo } = await import('../../backend/src/repository/client.ts')

// One step as the Responses API streams it.
function stepResponse(step: object, usage = { input_tokens: 2000, total_tokens: 2100 }) {
  const raw = JSON.stringify(step)
  return new Response(
    [
      { type: 'response.function_call_arguments.delta', delta: raw },
      {
        type: 'response.output_item.done',
        item: { type: 'function_call', call_id: 'call', name: 'rally_step', arguments: raw },
      },
      { type: 'response.completed', response: { usage } },
    ]
      .map((e) => 'data: ' + JSON.stringify(e) + '\n\n')
      .join(''),
  )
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

test('two customers share one deployment, one request at a time in turn', async (t) => {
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
    const { input } = JSON.parse(String(init.body))
    requests.push({
      at: Date.now(),
      prompt: JSON.parse(input[0].content).request,
    })
    if (requests.length === 1)
      await new Promise<void>((resolve) => {
        finishFirst = resolve
      })
    init.signal?.throwIfAborted()
    return stepResponse(
      input.length > 1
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
  t.mock.method(
    accounts,
    'findOne',
    async ({ id, aiAllowanceExempt }: { id: string; aiAllowanceExempt: boolean }) => {
      assert.equal(aiAllowanceExempt, true)
      return id === 'operator' ? { _id: 'account' } : null
    },
  )
  let sharedSpent = 0
  t.mock.method(
    usage,
    'findOneAndUpdate',
    async ({ _id }: { _id: string }, { $inc }: { $inc: { tokens: number } }) => {
      if (_id.endsWith(':global')) return { tokens: sharedSpent + $inc.tokens, requests: 1 }
      return { tokens: 500_000 + $inc.tokens, requests: _id.endsWith(':token-capped') ? 1 : 41 }
    },
  )
  const settle = t.mock.method(usage, 'updateMany', async () => ({}))
  // A Chat reply arrives as text, not a function call.
  const answer = JSON.stringify({ kind: 'answer', tools: [], message: 'Ready.', suggestion: '' })
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        [
          { type: 'response.output_text.delta', delta: answer },
          {
            type: 'response.completed',
            response: { usage: { input_tokens: 800, total_tokens: 900 } },
          },
        ]
          .map((e) => 'data: ' + JSON.stringify(e) + '\n\n')
          .join(''),
      ),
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
    _id: { $in: ['1970-01-01:operator', '1970-01-01:global'] },
  })
  assert.match((await tryAccount('request-capped')).reply, /Your daily AI request limit/)
  assert.match((await tryAccount('token-capped')).reply, /Your daily AI allowance/)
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
    () =>
      new Response(
        'data: ' +
          JSON.stringify({
            type: 'response.function_call_arguments.delta',
            delta: '{"kind":"plan","tools":[],"message":"Reuse the',
          }) +
          '\n\n',
      ),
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
