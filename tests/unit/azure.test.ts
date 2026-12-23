import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BadReply } from '../../backend/src/agent/budget.ts'
import {
  agentRequest,
  keepOutput,
  readAzureStream,
  responsesUrl,
} from '../../backend/src/agent/azure.ts'

function stream(events: unknown[]) {
  return new Response(
    events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n',
  ).body!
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
// A step as the Responses API streams it, in pieces of the given size.
function stepStream(raw: string, size = raw.length, total = 73) {
  return stream([
    ...raw
      .match(new RegExp(`[^]{1,${size}}`, 'g'))!
      .map((delta) => ({ type: 'response.function_call_arguments.delta', delta })),
    {
      type: 'response.output_item.done',
      item: { type: 'function_call', name: 'rally_step', arguments: raw },
    },
    { type: 'response.completed', response: { usage: { total_tokens: total } } },
  ])
}

test('Azure endpoint may already include /openai/v1', () => {
  const base = 'https://example.openai.azure.com'
  for (const suffix of ['', '/', '/openai/v1', '/openai/v1/'])
    assert.equal(responsesUrl(base + suffix), base + '/openai/v1/responses')
})

test('every deployment uses streaming Responses with one strict step tool', () => {
  const { url, body } = agentRequest('https://example.test', 'gpt-5.4-mini', 'i', '{}', 1000)
  const request = body as Record<string, any>
  assert.equal(url, 'https://example.test/openai/v1/responses')
  assert.equal(request.stream, true)
  assert.equal(request.store, false)
  assert.equal(request.tools[0].name, 'rally_step')
  assert.equal(request.tools[0].strict, true)
  assert.equal(request.parallel_tool_calls, false)
})

test('unusable replies are told apart from limits, cancellations and good steps', async () => {
  const raw = '{"kind":"finish","tools":[],"message":"","suggestion":""}'
  const call = { type: 'function_call', name: 'rally_step', arguments: raw }
  const done = { type: 'response.output_item.done', item: call }
  const read = (body: ReadableStream<Uint8Array>) => readAzureStream(body, capture().callbacks)
  assert.equal(await read(stepStream(raw)), raw)
  for (const [events, detail] of [
    [[], /stopped before it was complete/],
    [[done], /stopped before it was complete/],
    [[{ type: 'response.completed' }], /empty/],
    [[done, done, { type: 'response.completed' }], /exactly one step/],
    [[{ ...done, item: { ...call, name: 'other' } }], /exactly one step/],
    [[{ kind: 'not an event' }], /malformed/],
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
    assert.equal(await readAzureStream(stepStream(raw, 1), callbacks), raw)
    return result.text
  }
  assert.equal(
    await text('Try "headline"\nKeep the UI 🌿 bright.'),
    'Try "headline"\nKeep the UI 🌿 bright.',
  )
  assert.equal(await text('Here\n```json\n{"files":[]}\n```'), 'Here')
  assert.equal(await text('Here' + '\u202f'.repeat(100)), 'Here')
  assert.equal(await text('Done', [{ tool: 'compile' }]), '')
})

test('each mode sees only its permitted tools and streams public text without tool arguments', async () => {
  for (const plan of [true, false]) {
    const request = agentRequest('https://example.com', 'gpt-5.4-mini', 'instructions', 'context', 500, {
      plan,
    })
    const schema = JSON.stringify(request.body)
    assert.equal(request.body.model, 'gpt-5.4-mini')
    assert.equal(schema.includes('write_file'), !plan)
    assert.equal(schema.includes('compile'), !plan)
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
    assert.equal(await readAzureStream(stepStream(raw), callbacks), raw)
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
  assert.equal(await readAzureStream(stepStream(raw), callbacks), raw)
  assert.equal(result.text, '')
})

test('the final edit request is reserved for mutations or a terminal response', () => {
  for (const model of ['gpt-5.4-mini']) {
    const request = agentRequest('https://example.test', model, 'finish', '{}', 6000, { final: true })
    const schema = JSON.stringify(request.body)
    assert.match(schema, /edit_file/)
    assert.match(schema, /finish/)
    assert.match(schema, /ask/)
    assert.doesNotMatch(schema, /read_file|search_files|list_files|compile|get_diff|continue/)
  }
})

test('edit retries cannot terminate with advice alone, while ordinary questions remain available', () => {
  for (const model of ['gpt-5.4-mini']) {
    for (const final of [true, false]) {
      const retry = JSON.stringify(
        agentRequest('https://example.test', model, '', '{}', 6000, { final, retryEdit: true }).body,
      )
      assert.match(retry, /"finish"/)
      assert.match(retry, /"ask"/)
      assert.doesNotMatch(retry, /"answer"/)
      assert.equal(retry.includes('"continue"'), !final)
      const normal = JSON.stringify(
        agentRequest('https://example.test', model, '', '{}', 6000, { final }).body,
      )
      assert.match(normal, /"answer"/)
    }
  }
})

test('a file group request is limited to its own paths', () => {
  for (const model of ['gpt-5.4-mini']) {
    const files = JSON.stringify(
      agentRequest('https://example.test', model, '', '{}', 6000, {
        stage: { type: 'files', paths: ['src/Screen.tsx'] },
      }).body,
    )
    assert.match(files, /src\/Screen.tsx/)
    assert.doesNotMatch(files, /delete_file|read_file/)
  }
})

test('earlier steps are replayed as a conversation', () => {
  const turns = [
    { input: '{"request":"Fix it"}', step: { kind: 'continue', tools: [], message: 'Reading' } },
    { input: '{"results":[1]}', step: { kind: 'continue', tools: [], message: 'Editing' } },
  ]
  // What Azure returned for the first step: its private reasoning, then the call.
  const returned = [
    { type: 'reasoning', id: 'rs_1', encrypted_content: 'sealed', summary: [] },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'rally_step', arguments: '{"a":1}' },
  ]
  keepOutput(turns[0].step, returned)
  const responses = agentRequest('https://example.test', 'gpt-5.4-mini', 'i', '{"results":[2]}', 6000, {
    turns,
  }).body as Record<string, any>
  assert.deepEqual(responses.input, [
    { role: 'user', content: turns[0].input },
    ...returned,
    { type: 'function_call_output', call_id: 'call_1', output: turns[1].input },
    // A step whose output was not kept is rebuilt from its arguments.
    {
      type: 'function_call',
      call_id: 'step_1',
      name: 'rally_step',
      arguments: JSON.stringify(turns[1].step),
    },
    { type: 'function_call_output', call_id: 'step_1', output: '{"results":[2]}' },
  ])
})

test('reasoning is requested only from models that support it', () => {
  const body = (model: string, effort?: 'none' | 'medium') =>
    agentRequest('https://example.test', model, 'i', '{}', 6000, { effort }).body as Record<string, any>
  assert.deepEqual(body('gpt-5.4-mini', 'medium').reasoning, { effort: 'medium' })
  assert.deepEqual(body('gpt-5.4-mini', 'medium').include, ['reasoning.encrypted_content'])
  assert.equal(body('gpt-4.1-mini', 'medium').reasoning, undefined)
  assert.doesNotMatch(JSON.stringify(body('gpt-5.4-mini', 'none')), /reasoning/)
})

test('a Responses stream hands back everything a step returned, so reasoning can be replayed', async () => {
  const raw = JSON.stringify({ kind: 'finish', tools: [], message: '', suggestion: '' })
  const items = [
    { type: 'reasoning', id: 'rs_1', encrypted_content: 'sealed', summary: [] },
    { type: 'function_call', call_id: 'call_1', name: 'rally_step', arguments: raw },
  ]
  let output: unknown[] | undefined
  await readAzureStream(
    stream([
      ...items.map((item) => ({ type: 'response.output_item.done', item })),
      { type: 'response.completed', response: { usage: { total_tokens: 9 } } },
    ]),
    {
      ...capture().callbacks,
      output: (kept) => {
        output = kept
      },
    },
  )
  assert.deepEqual(output, items)
})

test('a Responses output limit records billed usage and never executes incomplete tool arguments', async () => {
  const { result, callbacks } = capture()
  const body = stream([
    { type: 'response.function_call_arguments.delta', delta: '{"files":[{"path":"src/App.tsx"' },
    {
      type: 'response.incomplete',
      response: { incomplete_details: { reason: 'max_output_tokens' }, usage: { total_tokens: 7070 } },
    },
  ])
  await assert.rejects(readAzureStream(body, callbacks), /output limit/)
  assert.equal(result.tokens, 7070)
  assert.equal(result.text, '')
})

test('a Chat reply on the Responses API is structured text, not a forced function call', async () => {
  const request = agentRequest('https://example.com', 'gpt-5.4-mini', 'instructions', 'context', 500, {
    plan: true,
    stage: { type: 'chat' },
  })
  const body = request.body as Record<string, unknown>
  assert.equal(request.structured, true)
  assert.equal(body.tools, undefined)
  assert.equal(body.tool_choice, undefined)
  assert.match(JSON.stringify(body.text), /"type":"json_schema"/)
  // Agent steps keep the forced function call.
  assert.equal(agentRequest('https://example.com', 'gpt-5.4-mini', 'i', 'c', 500).structured, false)
  const raw = JSON.stringify({
    kind: 'answer',
    tools: [],
    message: 'In the last task I ran npm test.',
    suggestion: '',
  })
  const { result, callbacks } = capture()
  const reply = await readAzureStream(
    stream([
      { type: 'response.output_text.delta', delta: raw.slice(0, 30) },
      { type: 'response.output_text.delta', delta: raw.slice(30) },
      { type: 'response.completed', response: { usage: { total_tokens: 41 } } },
    ]),
    callbacks,
    true,
  )
  assert.equal(reply, raw)
  assert.equal(result.text, 'In the last task I ran npm test.')
  assert.equal(result.tokens, 41)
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
      await readAzureStream(stepStream(raw, size), {
        ...capture().callbacks,
        writing: (path) => seen.push(path),
      })
      assert.deepEqual(seen, expected, 'chunks of ' + size)
    }
})
