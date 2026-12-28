import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { BadReply, OutputLimit } from '../../backend/src/agent/budget.ts'
import { sendStep, stepRequest, Throttled } from '../../backend/src/agent/bedrock.ts'
import { catalogue, choices, companyTokens, helperModel } from '../../backend/src/agent/models.ts'
import { readCompletions } from '../../backend/src/agent/completions.ts'
import {
  finishedParts,
  readEvents,
  type Callbacks,
  type StepOptions,
} from '../../backend/src/agent/step.ts'

const chosen = 'minimax-m2.5'
const names = Object.keys(catalogue)
const region = 'ap-south-1'

// The request for one step, with its body open to any check.
function request(name: string, options: StepOptions = {}, input = '{}', instructions = 'i') {
  const made = stepRequest(catalogue[name], instructions, input, 6000, options)
  return { ...made, body: made.body as Record<string, any> }
}
const lines = (events: unknown[]) =>
  events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n'
const stream = (events: unknown[]) => new Response(lines(events)).body!
async function readStep(body: ReadableStream<Uint8Array>, callbacks: Callbacks) {
  const reader = readCompletions(callbacks)
  await readEvents(body, reader.on)
  return reader.end()
}
function capture() {
  const result = { text: '', tokens: 0 }
  const callbacks = {
    text: (s: string) => {
      result.text += s
    },
    usage: (u: { total: number }) => {
      result.tokens = u.total
    },
  }
  return { result, callbacks }
}
// Pieces of a step as Chat Completions streams it.
const call = (args: string, name?: string, index = 0) => ({
  choices: [{ delta: { tool_calls: [{ index, function: { name, arguments: args } }] } }],
})
const end = (reason: string) => ({ choices: [{ delta: {}, finish_reason: reason }] })
const spent = (total: number) => ({ choices: [], usage: { total_tokens: total } })
function stepStream(raw: string, size = raw.length, total = 73) {
  const parts = raw.match(new RegExp(`[^]{1,${size}}`, 'g'))!
  return stream([
    ...parts.map((part, i) => call(part, i ? undefined : 'rally_step')),
    end('tool_calls'),
    spent(total),
  ])
}
// Send a request to a simulated Bedrock and return what was asked of it.
async function exchange(
  t: TestContext,
  made: ReturnType<typeof request>,
  reply: () => Response,
  callbacks: Callbacks = capture().callbacks,
) {
  const calls: { url: string; headers: Headers; body: Record<string, any> }[] = []
  const mock = t.mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit) => {
    calls.push({
      url: String(url),
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body)),
    })
    return reply()
  })
  try {
    const key = 'test-key'
    const out = await sendStep(
      JSON.stringify(made.body),
      { region, key, signal: AbortSignal.timeout(5000) },
      callbacks,
    )
    return { out, key, ...calls[0] }
  } finally {
    mock.mock.restore()
  }
}
test('a step is one forced tool call, whichever model runs it', () => {
  for (const name of names) {
    const { body } = request(name)
    assert.equal(body.model, catalogue[name].bedrock)
    assert.equal(body.tool_choice.function.name, 'rally_step')
    assert.deepEqual(body.stream_options, { include_usage: true })
    assert.match(body.messages[0].content, /calling rally_step exactly once/)
    assert.equal('reasoning_effort' in body, name === helperModel)
  }
})

test('models limited for each company are ones people can choose', () => {
  for (const [name, tokens] of Object.entries(companyTokens)) {
    assert.ok(choices.includes(name), name)
    assert.ok(Number.isInteger(tokens) && tokens > 0, name)
  }
})

test('people choose between MiniMax M2.5 and GLM 5, with 1M tokens a day for each company', () => {
  assert.deepEqual(choices, ['minimax-m2.5', 'glm-5'])
  assert.equal(companyTokens['minimax-m2.5'], 1_000_000)
  assert.equal(companyTokens['glm-5'], 1_000_000)
})

test('conversations are named by a small model nobody can choose', () => {
  assert.ok(!choices.includes(helperModel))
  const { body } = request(helperModel, { stage: { type: 'title' } })
  assert.equal(body.model, 'openai.gpt-oss-20b')
  assert.equal(body.reasoning_effort, 'low')
  assert.match(JSON.stringify(body.tools), /"title"/)
})

test('a reply cut off at the output limit keeps the parts that were complete', () => {
  const file = (path: string, text: string) => ({ tool: 'create_file', path, text })
  const tools = [file('src/a.ts', 'const a = "}], {"\n'), file('src/b.ts', 'export {}')]
  const raw = JSON.stringify({ kind: 'finish', tools, message: 'Added both files.', next: '' })
  // In the second file: the first one stays, and the step cannot count as finished.
  assert.deepEqual(finishedParts(raw.slice(0, raw.indexOf('src/b.ts') + 4)), {
    kind: 'continue',
    tools: [tools[0]],
  })
  // In the closing note: all the work is there.
  assert.deepEqual(finishedParts(raw.slice(0, raw.indexOf('both'))), { kind: 'finish', tools })
  // A planned group maps paths to text.
  const group = JSON.stringify({ files: { 'src/a.ts': 'a, "b"', 'src/b.ts': 'c' } })
  assert.deepEqual(finishedParts(group.slice(0, -5))?.files, { 'src/a.ts': 'a, "b"' })
  assert.deepEqual(finishedParts('{"kind":"continue","tools":[{"tool":"create_fi')?.tools, undefined)
  assert.equal(finishedParts(''), undefined)
})

test('requests go to Bedrock in the chosen region, with the key only in a header', async (t) => {
  const raw = JSON.stringify({ kind: 'finish', tools: [], message: 'Done', suggestion: '' })
  const sent = await exchange(t, request(chosen), () => new Response(stepStream(raw)))
  assert.equal(sent.out, raw)
  assert.equal(sent.url, 'https://bedrock-mantle.ap-south-1.api.aws/v1/chat/completions')
  assert.equal(sent.headers.get('authorization'), 'Bearer ' + sent.key)
  assert.ok(!JSON.stringify(sent.body).includes(sent.key))
})

test('steps and chat replies both arrive as tool calls', () => {
  assert.ok(request(chosen, { stage: { type: 'chat' } }).body.tool_choice)
  const read = (events: unknown[]) => {
    const { result, callbacks } = capture()
    const reader = readCompletions(callbacks)
    events.forEach(reader.on)
    return { raw: reader.end(), ...result }
  }
  const raw = JSON.stringify({ kind: 'answer', tools: [], message: 'Ready.', suggestion: '' })
  const good = { raw, text: 'Ready.', tokens: 41 }
  assert.deepEqual(
    read([call(raw.slice(0, 20), 'rally_step'), call(raw.slice(20)), end('tool_calls'), spent(41)]),
    good,
  )
  // Cached input is counted apart, because it costs less.
  let used = {}
  const reader = readCompletions({ text() {}, usage: (u) => (used = u) })
  reader.on({
    usage: { total_tokens: 850, prompt_tokens: 800, prompt_tokens_details: { cached_tokens: 700 } },
  })
  assert.deepEqual(used, { total: 850, input: 800, cached: 700 })
  assert.throws(() => read([call(raw, 'rally_step'), end('length')]), OutputLimit)
  assert.throws(() => read([call(raw, 'rally_step')]), BadReply)
  assert.throws(() => read([call(raw, 'other')]), BadReply)
  assert.throws(() => read([call(raw, 'rally_step'), call(raw, 'rally_step', 1)]), BadReply)
  assert.throws(() => read([{ choices: [{ delta: { content: 'Sure!' } }] }, end('stop')]), BadReply)
})

test('a refused request says whether to wait, ask again or give up', async (t) => {
  t.mock.method(console, 'warn', () => {})
  for (const name of names) {
    let refused = 0
    const refuse = (status: number, headers = {}) =>
      exchange(
        t,
        request(name),
        () =>
          new Response('{"message":"no"}', {
            status,
            headers: { 'content-type': 'application/json', ...headers },
          }),
        { ...capture().callbacks, refused: () => refused++ },
      )
    await assert.rejects(refuse(429), (e) => e instanceof Throttled && e.wait === undefined)
    await assert.rejects(
      refuse(429, { 'retry-after': '7' }),
      (e) => e instanceof Throttled && e.wait === 7000,
    )
    await assert.rejects(refuse(503), BadReply)
    await assert.rejects(refuse(403), /refused access to this model/)
    await assert.rejects(refuse(400), /model is unavailable/)
    assert.equal(refused, 5, name)
  }
})

test('unusable replies are told apart from limits, cancellations and good steps', async () => {
  const raw = '{"kind":"finish","tools":[],"message":"","suggestion":""}'
  const read = (body: ReadableStream<Uint8Array>) => readStep(body, capture().callbacks)
  assert.equal(await read(stepStream(raw)), raw)
  for (const [events, detail] of [
    [[], /stopped before it was complete/],
    [[call(raw, 'rally_step')], /stopped before it was complete/],
    [[end('stop')], /did not contain a step/],
    [[call(raw, 'rally_step'), call(raw, 'rally_step', 1)], /exactly one step/],
    [[call(raw, 'other')], /exactly one step/],
    [[{ choices: 'not a list' }], /malformed/],
    [[{ error: { code: 'validation_error', message: 'x' } }], /an error: validation_error/],
  ] as const)
    await assert.rejects(
      read(stream([...events])),
      (e: unknown) => e instanceof BadReply && detail.test(e.detail),
    )
  const failing = (error: Error) =>
    new ReadableStream<Uint8Array>({ start: (controller) => controller.error(error) })
  await assert.rejects(read(failing(new TypeError('terminated'))), BadReply)
  await assert.rejects(read(failing(new DOMException('Stopped', 'AbortError'))), { name: 'AbortError' })
})

test('answers stream across split escapes, and misplaced code never reaches the chat', async () => {
  const text = async (message: string, tools: unknown[] = []) => {
    const { result, callbacks } = capture()
    const raw = JSON.stringify({ kind: 'answer', tools, message, suggestion: '' })
    assert.equal(await readStep(stepStream(raw, 1), callbacks), raw)
    return result.text
  }
  assert.equal(
    await text('Try "headline"\nKeep the UI 🌿 bright.'),
    'Try "headline"\nKeep the UI 🌿 bright.',
  )
  assert.equal(await text('Here\n```json\n{"files":[]}\n```'), 'Here')
  assert.equal(await text('Here' + '\u202f'.repeat(100)), 'Here')
  assert.equal(await text('Done', [{ tool: 'none' }]), 'Done')
  assert.equal(await text('Done', [{ tool: 'compile' }]), '')
})

test('each mode sees only its permitted tools and streams public text without tool arguments', async () => {
  for (const plan of [true, false]) {
    for (const name of names) {
      const schema = JSON.stringify(request(name, { plan }).body)
      assert.equal(schema.includes('write_file'), !plan)
      assert.equal(schema.includes('compile'), !plan)
    }
    const raw = JSON.stringify(
      plan
        ? { kind: 'plan', tools: [], message: 'Proposed layout', suggestion: '' }
        : {
            kind: 'finish',
            tools: [{ tool: 'create_file', path: 'a.ts', text: 'secret' }],
            message: 'Private draft',
            suggestion: '',
          },
    )
    const { result, callbacks } = capture()
    assert.equal(await readStep(stepStream(raw), callbacks), raw)
    assert.equal(result.text, plan ? 'Proposed layout' : '')
    assert.equal(result.tokens, 73)
  }
})

test('agent clarifications stay buffered until the server can handle delegated reads', async () => {
  const value = {
    kind: 'ask',
    tools: [],
    message: 'Could you show me src/App.tsx? Use read_file.',
    suggestion: '',
  }
  const raw = JSON.stringify(value)
  const { result, callbacks } = capture()
  assert.equal(await readStep(stepStream(raw), callbacks), raw)
  assert.equal(result.text, '')
})

test('the final edit request is reserved for mutations or a terminal response', () => {
  for (const model of names) {
    const schema = JSON.stringify(request(model, { final: true }).body)
    assert.match(schema, /edit_file/)
    assert.match(schema, /finish/)
    assert.match(schema, /ask/)
    assert.doesNotMatch(schema, /read_file|search_files|list_files|compile|get_diff|continue/)
  }
})

test('edit retries cannot terminate with advice alone, while ordinary questions remain available', () => {
  for (const model of names) {
    for (const final of [true, false]) {
      const retry = JSON.stringify(request(model, { final, retryEdit: true }).body)
      assert.match(retry, /"finish"/)
      assert.match(retry, /"ask"/)
      assert.doesNotMatch(retry, /"answer"/)
      assert.equal(retry.includes('"continue"'), !final)
      const normal = JSON.stringify(request(model, { final }).body)
      assert.match(normal, /"answer"/)
    }
  }
})

test('a file group request is limited to its own paths', () => {
  for (const model of names) {
    const files = JSON.stringify(
      request(model, { stage: { type: 'files', paths: ['src/Screen.tsx'] } }).body,
    )
    assert.match(files, /src\/Screen.tsx/)
    assert.doesNotMatch(files, /delete_file|read_file/)
  }
})

test('every step is one message, with code as plain text and the state after it', async () => {
  const { render } = await import('../../backend/src/agent/view.ts')
  const text = 'const greeting = "hi"\nexport default greeting'
  const input = JSON.stringify({
    files: [
      { path: 'src/a.ts', text },
      { path: 'src/long.ts', text: 'export const x = 1', lines: '40-40 of 300' },
    ],
    outline: [{ path: 'src/b.ts', lines: 90, outline: '3 export function total(a: number)' }],
    paths: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/long.ts'],
    request: 'Fix it',
    recent: [],
    log: ['read src/a.ts'],
    staged: [],
    nextStep: 'Make the edits now.',
  })
  const { messages } = request(chosen, {}, render(input)).body
  assert.deepEqual(
    messages.map((m: { role: string }) => m.role),
    ['system', 'user'],
  )
  const [, { content }] = messages
  assert.ok(content.includes('<file path="src/a.ts">\n' + text + '\n</file>'))
  assert.match(content, /<file path="src\/long\.ts" lines="40-40 of 300">/)
  assert.match(content, /src\/b\.ts \(90 lines\)\n3 export function total/)
  // Files that are neither shown nor outlined are still listed.
  assert.match(content, /<other_paths>\nsrc\/c\.ts\n<\/other_paths>/)
  // The request and what is still open come last, in plain words. Empty fields are left out.
  assert.ok(
    content.endsWith(
      '<state>\n{"log":["read src/a.ts"]}\n</state>\n<request>\nFix it\n</request>\n' +
        'You have not changed any file in this task yet.\nMake the edits now.',
    ),
  )
  assert.match(
    render(JSON.stringify({ request: 'Fix it', staged: ['src/a.ts'] })),
    /Files you changed in this task so far: src\/a\.ts\.$/,
  )
})

test('an output limit records billed usage and never executes incomplete tool arguments', async () => {
  const { result, callbacks } = capture()
  const body = stream([
    call('{"files":[{"path":"src/App.tsx"', 'rally_step'),
    end('length'),
    spent(7070),
  ])
  await assert.rejects(readStep(body, callbacks), /output limit/)
  assert.equal(result.tokens, 7070)
  assert.equal(result.text, '')
})

test('a stream names each file as the model starts writing it, never text inside a file', async () => {
  const step = JSON.stringify({
    kind: 'continue',
    tools: [
      { tool: 'read_file', path: 'src/read.ts', start: 0, end: 0 },
      {
        tool: 'create_file',
        path: 'src/data.ts',
        // Source that looks like a step of its own, longer than the scan window.
        text: 'const a = {"tool":"write_file","path":"src/fake.ts"}; const b = {"x.y":"z"}\n'.repeat(40),
      },
      { tool: 'edit_file', path: 'src/App.tsx', match: 'a.b', text: 'c' },
    ],
    message: 'Added data.',
    suggestion: '',
  })
  const group = JSON.stringify({ files: { 'src/store.tsx': 'let a = 1', 'src/style.css': 'a{b:c}' } })
  for (const [raw, expected] of [
    [step, ['src/data.ts', 'src/App.tsx']],
    [group, ['src/store.tsx', 'src/style.css']],
  ] as const)
    for (const size of [1, 7, 5000]) {
      const seen: string[] = []
      await readStep(stepStream(raw, size), {
        ...capture().callbacks,
        writing: (path) => seen.push(path),
      })
      assert.deepEqual(seen, expected, 'chunks of ' + size)
    }
})

test('a model that goes silent is asked again, but a slow one and a cancelled task are left alone', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const send = (pauses: number[], signal: AbortSignal) => {
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const parts = await new Response(stepStream('{"kind":"finish"}')).text()
      return new Response(
        new ReadableStream({
          async start(controller) {
            init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason))
            for (const ms of pauses) {
              await new Promise((resolve) => setTimeout(resolve, ms))
              if (init.signal!.aborted) return
              controller.enqueue(new TextEncoder().encode(': waiting\n\n'))
            }
            controller.enqueue(new TextEncoder().encode(parts))
            controller.close()
          },
        }),
      )
    })
    const options = { region: 'ap-south-1', key: 'key', signal }
    return sendStep(JSON.stringify(request(chosen).body), options, { text() {}, usage() {} })
  }
  const pass = async (seconds: number) => {
    for (let s = 0; s < seconds; s++) {
      t.mock.timers.tick(1000)
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  const slow = send([80_000, 80_000], new AbortController().signal)
  await pass(170)
  assert.equal(await slow, '{"kind":"finish"}')
  const silent = assert.rejects(send([200_000], new AbortController().signal), /could not be used/)
  await pass(95)
  await silent
  const task = new AbortController()
  const cancelled = assert.rejects(send([200_000], task.signal), { name: 'AbortError' })
  await pass(5)
  task.abort()
  await cancelled
})
