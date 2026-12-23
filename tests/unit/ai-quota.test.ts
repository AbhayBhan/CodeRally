import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { Collection } from 'mongodb'
import type { Post, Source, User } from '@rally/shared'
import type { Room } from '../../backend/src/services/room.ts'

Object.assign(process.env, {
  APP_ORIGIN: 'http://localhost:5173',
  PREVIEW_ORIGIN: 'http://localhost:5174',
  COMPILER_URL: 'http://localhost:4000',
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  AZURE_OPENAI_ENDPOINT: 'https://example.invalid',
  AZURE_OPENAI_KEY: 'test',
  AZURE_OPENAI_DEPLOYMENT: 'gpt-oss-120b',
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
  const requests: { at: number; prompt: string }[] = []
  const response = (step: object) =>
    new Response(
      'data: ' +
        JSON.stringify({
          choices: [{ delta: { content: JSON.stringify(step) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2000, total_tokens: 2100 },
        }) +
        '\n\n',
    )
  let finishFirst!: () => void
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { messages } = JSON.parse(String(init.body))
    requests.push({
      at: Date.now(),
      prompt: JSON.parse(messages[1].content).request,
    })
    if (requests.length === 1)
      await new Promise<void>((resolve) => {
        finishFirst = resolve
      })
    init.signal?.throwIfAborted()
    return response(
      messages.length > 2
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
      broadcast: ({ post }: { post?: Post }) => {
        if (post) events.push(post.activity.at(-1) ?? '')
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
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    kind: 'answer',
                    tools: [],
                    message: 'Ready.',
                    suggestion: '',
                  }),
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 800, total_tokens: 900 },
          }) +
          '\n\n',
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
