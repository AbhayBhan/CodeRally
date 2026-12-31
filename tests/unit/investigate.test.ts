import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { context, trace } from '@opentelemetry/api'
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base'
import { Collection } from 'mongodb'
import type { Post, ServerEvent, Source, User } from '@rally/shared'
import type { Room } from '../../backend/src/services/room.ts'

Object.assign(process.env, {
  APP_ORIGIN: 'http://localhost:5173',
  PREVIEW_ORIGIN: 'http://localhost:5174',
  COMPILER_URL: 'http://localhost:4000',
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  BEDROCK_API_KEY: 'test',
  AI_REQUEST_GAP_MS: '0',
  AI_INVESTIGATOR: 'true',
  RUNTIME_PROVIDER: 'none',
})
const { investigate } = await import('../../backend/src/agent/investigate.ts')
const { runAgent } = await import('../../backend/src/agent/orchestrator.ts')
const { BudgetLimit } = await import('../../backend/src/agent/budget.ts')
const { send } = await import('../../backend/src/services/ai.ts')
const { accounts, history, posts, usage } = await import('../../backend/src/repository/collections.ts')
const { mongo } = await import('../../backend/src/repository/client.ts')
type Finding = NonNullable<Awaited<ReturnType<typeof investigate>>>
type Investigation = Parameters<typeof investigate>[0]
type Sent = Parameters<Investigation['send']>
type Reply = Awaited<ReturnType<Investigation['send']>>

const at = (path: string, text: string): Source => ({ id: path, path, folder: false, text })
const sources = [
  at('src/App.tsx', "import { price } from './price'\nexport default () => price('US')\n"),
  at('src/price.ts', "import { memo } from './memo'\nexport const price = memo((c: string) => c)\n"),
  at('src/memo.ts', '// SECRETTEXT\nexport function memo() {\n  return 1\n}\n'),
]
const calls = (...list: [string, object][]): Reply => ({
  text: '',
  reasoning: 'Thinking about it.',
  calls: list.map(([name, args], i) => ({ id: 'c' + i, name, args: args as Record<string, unknown> })),
})
const whole = (path: string) => ({ path, start: 0, end: 0 })
const found = {
  cause: 'memo ignores its arguments.',
  places: [
    { path: 'src/memo.ts', line: 3, why: 'Always the same value.' },
    { path: 'src/gone.ts', line: 1, why: 'No such file.' },
    { path: 'src/memo.ts', line: 900, why: 'No such line.' },
  ],
  fix: 'Key by every argument.',
}
function look(script: (Reply | Error)[], more: Partial<Investigation> = {}) {
  const sent: Sent[] = []
  const answer = investigate({
    question: 'Why is the UK price the US price?',
    request: 'Prices are wrong.',
    sources,
    signal: new AbortController().signal,
    send: async (...args) => {
      sent.push(structuredClone(args))
      const next = script[Math.min(sent.length, script.length) - 1]
      if (next instanceof Error) throw next
      return next
    },
    ...more,
  })
  return { sent, answer }
}

test('the investigator reads what it chooses, reports once and never sees its report as a new turn', async () => {
  const { sent, answer } = look([
    calls(
      ['read_files', { files: [whole('src/price.ts'), whole('src/nope.ts')] }],
      ['search_files', { query: 'memo(' }],
    ),
    calls(['read_files', { files: 'all' }]),
    calls(['report', found]),
  ])
  assert.deepEqual(await answer, { ...found, places: found.places.slice(0, 1) })
  assert.equal(sent.length, 3)
  const [first, second, third] = sent
  assert.deepEqual(
    first[1].map((tool) => tool.name),
    ['read_files', 'search_files', 'report'],
  )
  // Bedrock accepts JSON Schema types in small letters only.
  assert.doesNotMatch(JSON.stringify(first[1]), /"type":"[A-Z]/)
  assert.match(String(first[0].at(-1)!.content), /src\/memo\.ts \(5 lines\)[^]*Find out: Why is the UK/)
  // Its own reasoning, both answers and the failed read come back to it.
  assert.deepEqual(
    second[0].map((m) => m.role),
    ['system', 'user', 'assistant', 'tool', 'tool'],
  )
  assert.equal((second[0][2] as { reasoning?: string }).reasoning, 'Thinking about it.')
  assert.match(String(second[0][3].content), /1 import \{ memo \}[^]*src\/nope\.ts[^]*error/)
  // A call with unusable arguments is an answer to the model, not a crash.
  assert.match(String(third[0].at(-1)!.content), /error/i)
})

test('an investigation that runs out of steps has to report, and one that fails leaves Rally to it', async () => {
  const loop = look([calls(['search_files', { query: 'memo' }])])
  assert.equal(await loop.answer, undefined)
  assert.equal(loop.sent.length, 8)
  assert.deepEqual(
    loop.sent.map(([, , last]) => last),
    [...Array(7).fill(false), true],
  )
  assert.equal(await look([new BudgetLimit('No tokens left.')]).answer, undefined)
  assert.equal(await look([new TypeError('broken')]).answer, undefined)
  // A plain answer is still an answer.
  const said = await look([{ text: 'memo is wrong.', reasoning: 'x', calls: [] }]).answer
  assert.deepEqual(said, { cause: 'memo is wrong.', places: [], fix: '' })
  // Stopping the task is not a failed investigation.
  const stop = new AbortController()
  const stopped = look([], {
    signal: stop.signal,
    send: async () => {
      stop.abort()
      throw stop.signal.reason
    },
  })
  await assert.rejects(stopped.answer, { name: 'AbortError' })
})

test('traces of an investigation hold no project text, question or finding', async (t) => {
  const exporter = new InMemorySpanExporter()
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
  )
  t.after(() => {
    trace.disable()
    context.disable()
  })
  await look([calls(['read_files', { files: [whole('src/memo.ts')] }]), calls(['report', found])]).answer
  const spans = exporter.getFinishedSpans()
  assert.ok(spans.length > 0)
  const text = JSON.stringify(spans.map((s) => [s.name, s.attributes, s.events]))
  assert.doesNotMatch(text, /SECRETTEXT|UK price|ignores its arguments|Prices are wrong/)
})

const step = (kind: string, tools: unknown[] = [], message = '') => ({
  kind,
  tools,
  message,
  suggestion: '',
})
const fix = { tool: 'edit_file', path: 'src/memo.ts', match: 'return 1', text: 'return 2' }
const open = (path: string) => step('continue', [{ tool: 'read_file', ...whole(path) }], 'Not sure yet.')
test('Rally has the cause looked for once it only reads, or sends nothing, and keeps the finding', async () => {
  const run = async (script: unknown[], answer?: Finding, plan = false) => {
    const inputs: { finding?: Finding; files: Source[]; correction?: string }[] = []
    const questions: string[] = []
    const result = await runAgent({
      base: sources,
      scope: sources.map((f) => f.id),
      plan,
      calls: 9,
      tools: 40,
      repairs: 2,
      contextTokens: 120_000,
      context: { request: 'Prices are wrong.' },
      guard() {},
      activity() {},
      check: async () => [],
      investigate: async ({ question, request }) => {
        assert.equal(request, 'Prices are wrong.')
        questions.push(question)
        return answer
      },
      async call(input) {
        inputs.push(JSON.parse(input))
        return script.shift()
      },
    })
    return { result, inputs, questions }
  }
  const finding = { ...found, places: found.places.slice(0, 1) }
  const search = step('continue', [{ tool: 'search_files', query: 'price' }])
  const done = step('finish', [fix], 'Fixed it.')
  const reading = [open('src/App.tsx'), search, open('src/price.ts')]
  const helped = await run([...reading, open('src/price.ts'), done], finding)
  assert.equal(helped.result.kind, 'finish')
  assert.equal(helped.questions.length, 1)
  assert.match(
    helped.questions[0],
    /opened src\/App\.tsx, src\/price\.ts and .*may be wrong: Not sure yet\./,
  )
  assert.deepEqual(
    helped.inputs.map((input) => !!input.finding),
    [false, false, false, true, true],
  )
  assert.match(helped.inputs[3].correction!, /make the edits now/)
  assert.ok(helped.inputs[3].files.some((f) => f.path === 'src/memo.ts'))
  // A step without tools is a sign, too. Without an answer Rally goes on as before.
  const empty = await run([step('continue', [], 'Let me think.'), done])
  assert.equal(empty.result.kind, 'finish')
  assert.equal(empty.questions.length, 1)
  assert.match(empty.inputs[1].correction!, /no tools/)
  // Repeating itself is one more, and no longer ends the task once there is a finding.
  const again = await run([search, search, search, done], finding)
  assert.equal(again.result.kind, 'finish')
  assert.equal(again.questions.length, 1)
  // The team cannot say where a bug is, so a question about it is looked up first.
  const asking = step('ask', [], 'Which prices do you mean?')
  const told = await run([asking, done], finding)
  assert.equal(told.result.kind, 'finish')
  assert.ok(told.inputs[1].finding)
  const alone = await run([asking, done])
  assert.equal(alone.result.kind, 'finish')
  assert.match(alone.inputs[1].correction!, /Do not ask them what the code can tell you/)
  // Asked again, it reaches the team.
  assert.equal((await run([asking, asking])).result.kind, 'ask')
  // Rally that finds it by itself never asks, and neither does a plan, which is all reading.
  assert.equal((await run([reading[0], search, done])).questions.length, 0)
  const answer = step('plan', [], 'Change memo.ts.')
  assert.equal((await run([...reading, answer], undefined, true)).questions.length, 0)
})

// Pieces of a reply as Chat Completions streams it.
const stream = (parts: object[]) =>
  new Response(parts.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''))
function mockStore(t: TestContext) {
  const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => [] }
  t.mock.method(history, 'find', () => cursor)
  t.mock.method(posts, 'find', () => cursor)
  t.mock.method(accounts, 'findOne', async () => null)
  t.mock.method(Collection.prototype, 'updateOne', async () => ({ matchedCount: 1 }))
  t.mock.method(mongo, 'withSession', async (use: (session: unknown) => Promise<unknown>) =>
    use({ withTransaction: (run: () => Promise<unknown>) => run() }),
  )
}
test('the tokens of an investigation count toward the task and the daily limits', async (t) => {
  mockStore(t)
  let counted = 0
  type Change = { $inc?: { tokens?: number } }
  const add = (_filter: unknown, change: Change) => (counted += change.$inc?.tokens ?? 0)
  t.mock.method(usage, 'findOneAndUpdate', async (filter: { _id: string }, change: Change) => {
    if (filter._id.endsWith(':global')) add(filter, change)
    return { tokens: 1, requests: 1 }
  })
  t.mock.method(usage, 'updateMany', async (filter: unknown, change: Change) => add(filter, change))
  const bodies: { tools: { function: { name: string } }[]; tool_choice: unknown }[] = []
  const call = (name: string, args: object) => [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name, arguments: '' } }] } }] },
    {
      choices: [
        { delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } },
      ],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 900, total_tokens: 1000 } },
  ]
  const script = [
    call('rally_step', step('continue', [], 'Let me think.')),
    call('read_files', { files: [whole('src/memo.ts')] }),
    call('report', found),
    call('rally_step', step('answer', [], 'The project was looked at. memo ignores its arguments.')),
    // The small model that decides what such an answer means.
    call('rally_step', { outcome: 'answered' }),
  ]
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    return stream(script[bodies.length - 1])
  })
  const user: User = { id: 'u', name: 'U' }
  let finish!: (post: Post) => void
  const done = new Promise<Post>((resolve) => (finish = resolve))
  await send(
    {
      id: 'p',
      data: { revision: 0, threads: [{ id: 'thread' }], items: sources },
      sources: () => sources,
      jobs: new Map(),
      check() {},
      run: (operation: () => Promise<unknown>) => operation(),
      put: async (post: Post) => void (post.status !== 'running' && finish(post)),
      showUsage: async () => {},
      broadcast: (_event: ServerEvent) => {},
    } as unknown as Room,
    user,
    {
      type: 'send',
      mode: 'review',
      thread: 'thread',
      files: ['src/memo.ts'],
      prompt: 'Why is the UK price wrong?',
    },
  )
  const post = await done
  assert.equal(post.status, 'done')
  assert.equal(post.calls, 4)
  assert.equal(post.tokens, 5000)
  assert.equal(counted, 5000)
  assert.deepEqual(
    bodies.map((b) => b.tools.map((f) => f.function.name).join()),
    [
      'rally_step',
      'read_files,search_files,report',
      'read_files,search_files,report',
      'rally_step',
      'rally_step',
    ],
  )
  assert.equal(bodies[1].tool_choice, 'auto')
  const steps = post.steps as { stage?: string; tokens?: { input: number } }[]
  assert.ok(steps.some((s) => s.stage === 'investigate' && s.tokens?.input === 1800))
})
