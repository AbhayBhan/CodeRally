import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { Collection } from 'mongodb'
import type { Post, Source, User } from '@rally/shared'
import type { Room } from '../../backend/src/services/room.ts'
import { estimateTokens } from '../../backend/src/agent/budget.ts'

Object.assign(process.env, {
  APP_ORIGIN: 'http://localhost:5173',
  PREVIEW_ORIGIN: 'http://localhost:5174',
  COMPILER_URL: 'http://localhost:4000',
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  AZURE_OPENAI_ENDPOINT: 'https://example.invalid',
  AZURE_OPENAI_KEY: 'test',
  AZURE_OPENAI_DEPLOYMENT: 'DeepSeek-V4-Flash',
  AZURE_OPENAI_ADDITIONAL_DEPLOYMENTS: '',
  AI_MODEL_TPM: '',
  AI_CONCURRENCY: '3',
  AI_CONTEXT_TOKENS: '1000000',
  AI_OUTPUT_TOKENS: '6000',
  AI_REQUEST_GAP_MS: '5000',
  AI_TASK_SECONDS: '125',
  AI_PAUSED: 'false',
  RUNTIME_PROVIDER: 'none',
})
const { send } = await import('../../backend/src/services/ai.ts')
const { history, posts, usage } = await import('../../backend/src/repository/collections.ts')
const { mongo } = await import('../../backend/src/repository/client.ts')

test('two customers finish on the same 20k deployment with bounded requests and paced turns', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => [] }
  t.mock.method(history, 'find', () => cursor)
  t.mock.method(posts, 'find', () => cursor)
  t.mock.method(Collection.prototype, 'updateOne', async () => ({ matchedCount: 1 }))
  t.mock.method(usage, 'findOneAndUpdate', async () => ({ tokens: 1, requests: 1 }))
  t.mock.method(usage, 'updateMany', async () => ({}))
  t.mock.method(mongo, 'withSession', async (use: (session: unknown) => Promise<unknown>) =>
    use({ withTransaction: (run: () => Promise<unknown>) => run() }),
  )

  const files: Source[] = ['focused.ts', 'other.ts', 'big.ts'].map((path, index) => ({
    id: path,
    path,
    folder: false,
    text: '// source\n'.repeat(index === 2 ? 7000 : 860),
  }))
  const completed: Post[] = []
  const events: string[] = []
  const requests: { at: number; cost: number; prompt: string }[] = []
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
    const body = String(init.body)
    const request = JSON.parse(body)
    const context = JSON.parse(request.messages[1].content)
    requests.push({
      at: Date.now(),
      cost: estimateTokens(body) + 512 + request.max_completion_tokens,
      prompt: context.request,
    })
    if (requests.length === 1)
      await new Promise<void>((resolve) => {
        finishFirst = resolve
      })
    init.signal?.throwIfAborted()
    return response(
      context.results.length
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
  assert.ok(events.some((message) => message.startsWith('Waiting for model token capacity')))

  t.mock.timers.tick(59_999)
  await setImmediate()
  assert.equal(requests.length, 1)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.deepEqual(
    requests.map((request) => request.at),
    [0, 60_000],
  )
  t.mock.timers.tick(60_000)
  await setImmediate()
  t.mock.timers.tick(60_000)
  await setImmediate()
  assert.deepEqual(
    requests.map((request) => request.at),
    [0, 60_000, 120_000, 180_000],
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
  assert.ok(requests.every((request) => request.cost > 9_000 && request.cost <= 18_000))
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
