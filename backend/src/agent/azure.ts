import { createParser } from 'eventsource-parser'
import { z } from 'zod'
import { ensure } from '@rally/shared'
import { stepSchema } from './tools.ts'
import { OutputLimit, type Turn } from './budget.ts'
import { stageSchema, type CallStage } from './build-plan.ts'
import { brokenReply } from './replies.ts'

const fileList = {
  type: 'array',
  items: {
    type: 'object',
    properties: { path: { type: 'string' }, text: { type: ['string', 'null'] } },
    required: ['path', 'text'],
    additionalProperties: false,
  },
}
const proposalSchema = {
  type: 'object',
  properties: { files: fileList },
  required: ['files'],
  additionalProperties: false,
}
const chatSchema = {
  ...proposalSchema,
  properties: {
    kind: { type: 'string', enum: ['edit', 'answer'] },
    files: fileList,
    reply: { type: 'string' },
  },
  required: ['kind', 'files', 'reply'],
}

export function azureRequest(
  endpoint: string,
  model: string,
  instructions: string,
  input: string,
  maxTokens: number,
) {
  const base = endpoint.replace(/\/+$/, '').replace(/\/openai\/v1$/, '')
  const chat = /^gpt-oss-(?:120b|20b)(?:$|-)/i.test(model)
  const common = { model, stream: true }
  if (chat)
    return {
      chat,
      url: base + '/openai/v1/chat/completions',
      body: {
        ...common,
        max_completion_tokens: maxTokens,
        stream_options: { include_usage: true },
        messages: [
          {
            role: 'system',
            content:
              instructions +
              ' Return one JSON object. For requests to build, fix or restyle the site, including follow-ups, use kind "edit". Put each changed path and its complete replacement text exactly once in files, using null only for intentional deletion. Leave reply empty for edits. The app will summarize the diff. For questions and planning use kind "answer", an empty files array and a Markdown reply. Never embed file proposals in reply.',
          },
          { role: 'user', content: input },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'project_reply', strict: true, schema: chatSchema },
        },
      },
    }
  return {
    chat,
    url: base + '/openai/v1/responses',
    body: {
      ...common,
      store: false,
      max_output_tokens: maxTokens,
      input,
      instructions:
        instructions +
        ' For edits call propose once with all complete replacement files, using null only for intentional deletion.',
      tools: [
        {
          type: 'function',
          name: 'propose',
          description: 'Submit one complete set of file edits for the project.',
          strict: true,
          parameters: proposalSchema,
        },
      ],
      parallel_tool_calls: false,
    },
  }
}

// What the model returned for a step besides its arguments, such as encrypted reasoning. Sending it
// back with the step lets the model continue its own thinking instead of starting over.
const outputs = new WeakMap<object, unknown[]>()
export function keepOutput(step: object, items: unknown[]) {
  outputs.set(step, items)
}

// The task as a conversation: each message sent to the model, then the step it answered with. On
// the Responses API a step is a function call, so the next message is that call's output.
function conversation(turns: Turn[], input: string, chat: boolean) {
  if (chat)
    return [
      ...turns.flatMap((t) => [
        { role: 'user', content: t.input },
        { role: 'assistant', content: JSON.stringify(t.step) },
      ]),
      { role: 'user', content: input },
    ]
  let call: string | undefined
  const message = (text: string) =>
    call
      ? { type: 'function_call_output', call_id: call, output: text }
      : { role: 'user', content: text }
  const items: unknown[] = []
  for (const [i, turn] of turns.entries()) {
    items.push(message(turn.input))
    const kept = outputs.get(turn.step) as { type: string; call_id?: string }[] | undefined
    call = kept?.find((item) => item.type === 'function_call')?.call_id
    if (kept && call) items.push(...kept)
    else {
      call = 'step_' + i
      items.push({
        type: 'function_call',
        call_id: call,
        name: 'rally_step',
        arguments: JSON.stringify(turn.step),
      })
    }
  }
  return [...items, message(input)]
}

type StepOptions = {
  plan?: boolean
  // The task's last step: it must end the task, so it cannot continue or read.
  final?: boolean
  retryEdit?: boolean
  stage?: CallStage
  turns?: Turn[]
  effort?: 'none' | 'low' | 'medium' | 'high'
}

// Keep the same deployment routing for single-turn and agent requests.
export function agentRequest(
  endpoint: string,
  model: string,
  instructions: string,
  input: string,
  maxTokens: number,
  { plan = false, final, retryEdit, stage, turns = [], effort = 'none' }: StepOptions = {},
) {
  const { url, chat } = azureRequest(endpoint, model, instructions, input, maxTokens)
  const { $schema, ...schema } = z.toJSONSchema(
    stage ? stageSchema(stage) : stepSchema(plan, final, retryEdit),
    {
      target: 'draft-7',
      override: ({ jsonSchema }) => {
        delete jsonSchema.minimum
        delete jsonSchema.maximum
      },
    },
  )
  const common = { model, stream: true }
  // A Chat reply on the Responses API comes back as JSON text. A forced function call reads to the
  // model as an action, so it acknowledges the question instead of answering it.
  const structured = !chat && stage?.type === 'chat'
  // Without an explicit effort GPT-5.4 does not reason at all. Other models reject the setting.
  const reasoning =
    effort !== 'none' && /^(?:gpt-5|o\d)/i.test(model)
      ? { reasoning: { effort }, include: ['reasoning.encrypted_content'] }
      : {}
  return {
    url,
    chat,
    structured,
    body: chat
      ? {
          ...common,
          max_completion_tokens: maxTokens,
          stream_options: { include_usage: true },
          ...(effort === 'none' ? {} : { reasoning_effort: effort }),
          messages: [{ role: 'system', content: instructions }, ...conversation(turns, input, true)],
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'rally_step', strict: true, schema },
          },
        }
      : structured
        ? {
            ...common,
            ...reasoning,
            store: false,
            max_output_tokens: maxTokens,
            instructions,
            input,
            text: { format: { type: 'json_schema', name: 'rally_step', strict: true, schema } },
          }
        : {
            ...common,
            ...reasoning,
            store: false,
            max_output_tokens: maxTokens,
            instructions,
            input: conversation(turns, input, false),
            tools: [{ type: 'function', name: 'rally_step', strict: true, parameters: schema }],
            tool_choice: { type: 'function', name: 'rally_step' },
            parallel_tool_calls: false,
          },
  }
}

// Chat Completions reports prompt_tokens, Responses reports input_tokens. Both may report cached input.
const usage = z
  .object({
    total_tokens: z.number().int().nonnegative(),
    prompt_tokens: z.number().int().nonnegative().optional(),
    input_tokens: z.number().int().nonnegative().optional(),
    prompt_tokens_details: z
      .object({ cached_tokens: z.number().int().nonnegative().nullish() })
      .nullish(),
    input_tokens_details: z
      .object({ cached_tokens: z.number().int().nonnegative().nullish() })
      .nullish(),
  })
  .nullish()
export type Usage = { total: number; input?: number; cached?: number }
function counts(u: NonNullable<z.infer<typeof usage>>): Usage {
  return {
    total: u.total_tokens,
    input: u.prompt_tokens ?? u.input_tokens,
    cached: u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? undefined,
  }
}
const chunk = z.object({
  choices: z.array(
    z.object({
      delta: z.object({ content: z.string().nullish() }).optional(),
      finish_reason: z.string().nullish(),
    }),
  ),
  usage,
})
const event = z.object({
  type: z.string(),
  delta: z.string().optional(),
  item: z
    .object({ type: z.string(), name: z.string().optional(), arguments: z.string().optional() })
    .optional(),
  response: z
    .object({ usage, incomplete_details: z.object({ reason: z.string() }).nullish() })
    .optional(),
})
type Callbacks = {
  text: (s: string) => void
  editing: () => void
  usage: (u: Usage) => void
  // Everything the Responses API returned for this step, for keepOutput.
  output?: (items: unknown[]) => void
}

// Only stream an answer after an empty files array. Hold code and JSON until
// validation so a misplaced patch never appears in the chat, even briefly.
function replyPrefix(raw: string, agent = false): string {
  // Questions must pass the orchestrator's file-read check before appearing in chat.
  if (agent)
    raw = raw.replace(
      /^\s*\{\s*"kind"\s*:\s*"(?:answer|plan)"\s*,\s*"tools"\s*:\s*\[\s*\]\s*,\s*"message"\s*:/,
      '{"kind":"answer","files":[],"reply":',
    )
  const match =
    /^\s*\{\s*"kind"\s*:\s*"answer"\s*,\s*"files"\s*:\s*\[\s*\]\s*,\s*"reply"\s*:\s*"((?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*)/.exec(
      raw,
    )
  if (!match) return ''
  const text: string = JSON.parse('"' + match[1] + '"')
  return text.split(/[\x60{]|\s{80,}/u, 1)[0].trimEnd()
}
export async function readAzureStream(
  body: ReadableStream<Uint8Array>,
  chat: boolean,
  cb: Callbacks,
  agent = false,
  // The agent's JSON arrives as output text rather than function call arguments.
  structured = false,
) {
  let complete = false,
    truncated = false,
    raw: string | undefined,
    received = 0,
    json = '',
    sent = 0,
    editing = false
  const items: unknown[] = []
  function append(delta: string) {
    json += delta
    if (editing) return
    const prefix = replyPrefix(json, agent)
    if (prefix.length > sent) {
      cb.text(prefix.slice(sent))
      sent = prefix.length
    }
    if (!agent && /^\s*\{\s*"kind"\s*:\s*"edit"/.test(json)) {
      editing = true
      cb.editing()
    }
  }
  const parser = createParser({
    onEvent: ({ data }) => {
      if (data === '[DONE]') return
      const value = JSON.parse(data)
      if (chat) {
        const e = chunk.parse(value)
        if (e.usage) cb.usage(counts(e.usage))
        const choice = e.choices[0]
        if (choice?.finish_reason === 'length') truncated = true
        const delta = choice?.delta?.content
        if (delta) append(delta)
        if (choice?.finish_reason) complete = choice.finish_reason === 'stop'
        return
      }
      const e = event.parse(value)
      if (e.type === 'response.incomplete') {
        if (e.response?.usage) cb.usage(counts(e.response.usage))
        if (e.response?.incomplete_details?.reason === 'max_output_tokens') truncated = true
      }
      if (agent && e.type === 'response.function_call_arguments.delta' && e.delta) append(e.delta)
      if (agent && structured && e.type === 'response.output_text.delta' && e.delta) append(e.delta)
      if (!agent && e.type === 'response.output_text.delta' && e.delta) cb.text(e.delta)
      if (e.type === 'response.output_item.added' && e.item?.type === 'function_call') cb.editing()
      if (e.type === 'response.output_item.done' && e.item) items.push(value.item)
      if (e.type === 'response.output_item.done' && e.item?.type === 'function_call') {
        ensure(
          !raw && e.item.name === (agent ? 'rally_step' : 'propose') && e.item.arguments,
          'Incomplete proposal',
        )
        raw = e.item.arguments
      }
      if (e.type === 'response.completed') {
        complete = true
        if (e.response?.usage) cb.usage(counts(e.response.usage))
      }
    },
  })
  const reader = body.getReader(),
    decoder = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.length
      ensure(received < 8000000, 'Response too large')
      parser.feed(decoder.decode(value, { stream: true }))
    }
    parser.feed(decoder.decode())
  } finally {
    await reader.cancel().catch(() => {})
  }
  if (truncated) throw new OutputLimit()
  ensure(complete, 'The model response was interrupted before completion.')
  if (agent) {
    const out = chat || structured ? json : raw
    ensure(out, 'Missing agent response.')
    if (items.length) cb.output?.(items)
    return out
  }
  if (!chat) return raw
  const result = z
    .object({ kind: z.enum(['answer', 'edit']), reply: z.string(), files: z.array(z.unknown()) })
    .parse(JSON.parse(json))
  ensure(!brokenReply(result.reply), 'File edits were mixed into the chat reply. Please retry.')
  if (result.kind === 'answer') {
    ensure(!result.files.length && result.reply.trim(), 'Invalid answer. Please retry.')
    if (result.reply.length > sent) cb.text(result.reply.slice(sent))
    return undefined
  }
  ensure(result.files.length, 'The model returned an empty edit. Please retry.')
  // The server describes only files that actually differ after validation.
  return JSON.stringify({ files: result.files })
}
