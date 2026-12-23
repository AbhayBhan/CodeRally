import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  agentRequest,
  azureRequest,
  keepOutput,
  readAzureStream,
} from '../../backend/src/agent/azure.ts'

function stream(events: unknown[]) {
  return new Response(
    events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n',
  ).body!
}
function capture() {
  const result = { text: '', edits: 0, tokens: 0 }
  const callbacks = {
    text: (s: string) => {
      result.text += s
    },
    editing: () => {
      result.edits++
    },
    usage: (u: { total: number }) => {
      result.tokens = u.total
    },
  }
  return { result, callbacks }
}
test('Azure endpoint may already include /openai/v1', () => {
  const base = 'https://example.openai.azure.com'
  for (const suffix of ['', '/', '/openai/v1', '/openai/v1/']) {
    const chat = azureRequest(base + suffix, 'gpt-oss-120b', 'instructions', 'input', 500)
    assert.equal(chat.url, base + '/openai/v1/chat/completions')
    assert.equal(chat.body.model, 'gpt-oss-120b')
    assert.ok('response_format' in chat.body)
    assert.equal(chat.body.response_format.type, 'json_schema')
    assert.deepEqual(chat.body.response_format.json_schema.schema.required, ['kind', 'files', 'reply'])
    assert.equal(
      azureRequest(base + suffix, 'other', 'instructions', 'input', 500).url,
      base + '/openai/v1/responses',
    )
  }
})
test('GPT-5.4 mini uses streaming Responses with the project edit tool', () => {
  const request = azureRequest(
    'https://example.openai.azure.com/openai/v1/',
    'gpt-5.4-mini',
    'instructions',
    'input',
    1000,
  )
  assert.equal(request.url, 'https://example.openai.azure.com/openai/v1/responses')
  assert.equal(request.body.model, 'gpt-5.4-mini')
  assert.equal(request.chat, false)
  assert.ok('tools' in request.body)
  assert.equal(request.body.stream, true)
  assert.equal(request.body.store, false)
  assert.equal(request.body.tools[0].name, 'propose')
  assert.equal(request.body.tools[0].strict, true)
  assert.equal(request.body.parallel_tool_calls, false)
})
test('edit text and file contents stay out of chat', async () => {
  const { result, callbacks } = capture()
  const reply = 'Already applied and verified unrelated changes'
  const files = [{ path: 'src/App.tsx', text: 'replacement text' }]
  const pieces = Array.from(JSON.stringify({ kind: 'edit', files, reply })).map((content) => ({
    choices: [{ delta: { content } }],
  }))
  const body = stream([
    { choices: [{ delta: { reasoning_content: 'hidden' } }] },
    ...pieces,
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { total_tokens: 99 } },
  ])
  const raw = await readAzureStream(body, true, callbacks)
  assert.deepEqual(result, { text: '', edits: 1, tokens: 99 })
  assert.deepEqual(JSON.parse(raw!), { files })
})
test('truncated Azure replies cannot produce edits', async () => {
  const { callbacks } = capture()
  const body = stream([
    { choices: [{ delta: { content: '{"reply":"No","files":[]}' }, finish_reason: 'length' }] },
  ])
  await assert.rejects(readAzureStream(body, true, callbacks), /output limit/)
  await assert.rejects(readAzureStream(stream([]), true, callbacks), /interrupted/)
})
test('Responses streaming still accepts a completed proposal', async () => {
  const { result, callbacks } = capture()
  const raw = '{"files":[]}'
  const body = stream([
    { type: 'response.output_text.delta', delta: 'Hi' },
    {
      type: 'response.output_item.done',
      item: { type: 'function_call', name: 'propose', arguments: raw },
    },
    { type: 'response.completed', response: { usage: { total_tokens: 54 } } },
  ])
  assert.equal(await readAzureStream(body, false, callbacks), raw)
  assert.deepEqual(result, { text: 'Hi', edits: 0, tokens: 54 })
})

function chatStream(value: unknown) {
  return stream([
    ...Array.from(JSON.stringify(value)).map((content) => ({ choices: [{ delta: { content } }] })),
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ])
}
test('ordinary Markdown answers survive split escapes without an edit', async () => {
  const { result, callbacks } = capture()
  const reply = 'Try "headline"\nKeep the UI 🌿 and `styles`.'
  assert.equal(
    await readAzureStream(chatStream({ kind: 'answer', files: [], reply }), true, callbacks),
    undefined,
  )
  assert.deepEqual(result, { text: reply, edits: 0, tokens: 0 })
})
test('misplaced patches, whitespace floods and empty edits cannot produce a successful result', async () => {
  const files = [{ path: 'src/style.css', text: 'body{}' }]
  const block = '```json\n' + JSON.stringify({ files }) + '\n```'
  for (const value of [
    { kind: 'edit', files, reply: block },
    { kind: 'answer', files: [], reply: 'Here\n' + block + block },
    { kind: 'answer', files: [], reply: 'Here' + '\u202f'.repeat(100) },
    { kind: 'edit', files: [], reply: 'Done' },
    { kind: 'answer', files, reply: 'Done' },
  ]) {
    const { result, callbacks } = capture()
    await assert.rejects(readAzureStream(chatStream(value), true, callbacks), /retry/)
    assert.doesNotMatch(result.text, /files|style.css|\s{80}|```/)
  }
})

test('each model sees only permitted tools and streams public text without tool arguments', async () => {
  for (const model of ['gpt-5.4-mini', 'gpt-oss-120b']) {
    for (const plan of [true, false]) {
      const request = agentRequest('https://example.com', model, 'instructions', 'context', 500, {
        plan,
      })
      const schema = JSON.stringify(request.body)
      assert.equal(request.body.model, model)
      assert.equal(request.chat, model !== 'gpt-5.4-mini')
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
      const body = request.chat
        ? stream([
            {
              choices: [{ delta: { content: raw }, finish_reason: 'stop' }],
              usage: { total_tokens: 73 },
            },
          ])
        : stream([
            { type: 'response.function_call_arguments.delta', delta: raw },
            {
              type: 'response.output_item.done',
              item: { type: 'function_call', name: 'rally_step', arguments: raw },
            },
            { type: 'response.completed', response: { usage: { total_tokens: 73 } } },
          ])
      const { result, callbacks } = capture()
      assert.equal(await readAzureStream(body, request.chat, callbacks, true), raw)
      assert.equal(result.text, plan ? 'Proposed layout' : '')
      assert.equal(result.tokens, 73)
    }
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
  for (const chat of [true, false]) {
    const { result, callbacks } = capture()
    const body = chat
      ? chatStream(value)
      : stream([
          { type: 'response.function_call_arguments.delta', delta: raw },
          {
            type: 'response.output_item.done',
            item: { type: 'function_call', name: 'rally_step', arguments: raw },
          },
          { type: 'response.completed' },
        ])
    assert.equal(await readAzureStream(body, chat, callbacks, true), raw)
    assert.equal(result.text, '')
  }
})

test('both Azure adapters reserve final edit requests for mutations or a terminal response', () => {
  for (const model of ['gpt-oss-120b', 'gpt-5.4-mini']) {
    const request = agentRequest('https://example.test', model, 'finish', '{}', 6000, { final: true })
    const schema = JSON.stringify(request.body)
    assert.match(schema, /edit_file/)
    assert.match(schema, /finish/)
    assert.match(schema, /ask/)
    assert.doesNotMatch(schema, /read_file|search_files|list_files|compile|get_diff|continue/)
  }
})

test('edit retries cannot terminate with advice alone, while ordinary questions remain available', () => {
  for (const model of ['gpt-oss-120b', 'gpt-5.4-mini']) {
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

test('a file group request is limited to its own paths on both adapters', () => {
  for (const model of ['gpt-oss-120b', 'gpt-5.4-mini']) {
    const files = JSON.stringify(
      agentRequest('https://example.test', model, '', '{}', 6000, {
        stage: { type: 'files', paths: ['src/Screen.tsx'] },
      }).body,
    )
    assert.match(files, /src\/Screen.tsx/)
    assert.doesNotMatch(files, /delete_file|read_file/)
  }
})

test('earlier steps are replayed as a conversation in each API format', () => {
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
  const chat = agentRequest('https://example.test', 'gpt-oss-120b', 'i', '{"results":[2]}', 6000, {
    turns,
  }).body as Record<string, any>
  assert.deepEqual(
    chat.messages.map((m: { role: string }) => m.role),
    ['system', 'user', 'assistant', 'user', 'assistant', 'user'],
  )
  assert.equal(chat.messages[2].content, JSON.stringify(turns[0].step))
  assert.equal(chat.messages.at(-1).content, '{"results":[2]}')
})

test('reasoning is requested only from models that support it, in their own format', () => {
  const body = (model: string, effort?: 'none' | 'medium') =>
    agentRequest('https://example.test', model, 'i', '{}', 6000, { effort }).body as Record<string, any>
  assert.deepEqual(body('gpt-5.4-mini', 'medium').reasoning, { effort: 'medium' })
  assert.deepEqual(body('gpt-5.4-mini', 'medium').include, ['reasoning.encrypted_content'])
  assert.equal(body('gpt-oss-120b', 'medium').reasoning_effort, 'medium')
  assert.equal(body('gpt-oss-120b', 'medium').reasoning, undefined)
  assert.equal(body('gpt-4.1-mini', 'medium').reasoning, undefined)
  for (const model of ['gpt-5.4-mini', 'gpt-oss-120b'])
    assert.doesNotMatch(JSON.stringify(body(model, 'none')), /reasoning/)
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
    false,
    {
      ...capture().callbacks,
      output: (kept) => {
        output = kept
      },
    },
    true,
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
  await assert.rejects(readAzureStream(body, false, callbacks, true), /output limit/)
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
    false,
    callbacks,
    true,
    true,
  )
  assert.equal(reply, raw)
  assert.equal(result.text, 'In the last task I ran npm test.')
  assert.equal(result.tokens, 41)
})
