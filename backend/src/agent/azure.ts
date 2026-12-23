import { createParser } from 'eventsource-parser'
import { z } from 'zod'
import { ensure } from '@rally/shared'
import { stepSchema } from './tools.ts'
import { BadReply, OutputLimit, type Turn } from './budget.ts'
import { stageSchema, type CallStage } from './build-plan.ts'

// What the model returned for a step besides its arguments, such as encrypted reasoning. Sending it
// back with the step lets the model continue its own thinking instead of starting over.
const outputs = new WeakMap<object, unknown[]>()
export function keepOutput(step: object, items: unknown[]) {
  outputs.set(step, items)
}

// The task as a conversation: each message sent to the model, then the step it answered with. A step
// is a function call, so the next message is that call's output.
function conversation(turns: Turn[], input: string) {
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

// The deployment's address on the resource, whose URL may already include /openai/v1.
export function responsesUrl(endpoint: string) {
  return endpoint.replace(/\/+$/, '').replace(/\/openai\/v1$/, '') + '/openai/v1/responses'
}

export function agentRequest(
  endpoint: string,
  model: string,
  instructions: string,
  input: string,
  maxTokens: number,
  { plan = false, final, retryEdit, stage, turns = [], effort = 'none' }: StepOptions = {},
) {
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
  // A Chat reply comes back as JSON text. A forced function call reads to the
  // model as an action, so it acknowledges the question instead of answering it.
  const structured = stage?.type === 'chat'
  // Without an explicit effort GPT-5.4 does not reason at all. Other models reject the setting.
  const reasoning =
    effort !== 'none' && /^(?:gpt-5|o\d)/i.test(model)
      ? { reasoning: { effort }, include: ['reasoning.encrypted_content'] }
      : {}
  return {
    url: responsesUrl(endpoint),
    structured,
    body: {
      model,
      stream: true,
      ...reasoning,
      store: false,
      max_output_tokens: maxTokens,
      instructions,
      ...(structured
        ? {
            input,
            text: { format: { type: 'json_schema', name: 'rally_step', strict: true, schema } },
          }
        : {
            input: conversation(turns, input),
            tools: [{ type: 'function', name: 'rally_step', strict: true, parameters: schema }],
            tool_choice: { type: 'function', name: 'rally_step' },
            parallel_tool_calls: false,
          }),
    },
  }
}

const usage = z
  .object({
    total_tokens: z.number().int().nonnegative(),
    input_tokens: z.number().int().nonnegative().optional(),
    input_tokens_details: z
      .object({ cached_tokens: z.number().int().nonnegative().nullish() })
      .nullish(),
  })
  .nullish()
export type Usage = { total: number; input?: number; cached?: number }
function counts(u: NonNullable<z.infer<typeof usage>>): Usage {
  return {
    total: u.total_tokens,
    input: u.input_tokens,
    cached: u.input_tokens_details?.cached_tokens ?? undefined,
  }
}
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
  usage: (u: Usage) => void
  // The file the model has started writing in this step.
  writing?: (path: string) => void
  // Everything the Responses API returned for this step, for keepOutput.
  output?: (items: unknown[]) => void
}

// Only stream an answer or plan, after an empty tools array. Hold code and JSON until validation so
// a misplaced patch never appears in the chat, even briefly. Questions must pass the orchestrator's
// file-read check before appearing in chat.
function replyPrefix(raw: string): string {
  const match =
    /^\s*\{\s*"kind"\s*:\s*"(?:answer|plan)"\s*,\s*"tools"\s*:\s*\[\s*\]\s*,\s*"message"\s*:\s*"((?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*)/.exec(
      raw,
    )
  if (!match) return ''
  const text: string = JSON.parse('"' + match[1] + '"')
  return text.split(/[\x60{]|\s{80,}/u, 1)[0].trimEnd()
}

// Read one step from the stream and return its JSON. BadReply means asking again can help.
export async function readAzureStream(
  body: ReadableStream<Uint8Array>,
  cb: Callbacks,
  // The step arrives as output text rather than function call arguments.
  structured = false,
) {
  let complete = false,
    truncated = false,
    raw: string | undefined,
    received = 0,
    json = '',
    sent = 0
  const items: unknown[] = []
  // Quotes inside file text are escaped, so these only match the step's own structure: a tool's
  // path, or the file name keys of a planned group.
  const writes =
    /"tool"\s*:\s*"(?:create_file|write_file|edit_file)"\s*,\s*"path"\s*:\s*"([^"\\]+)"|"([^"\\]+\.[^"\\]+)"\s*:\s*"/g
  let scanned = 0
  function append(delta: string) {
    json += delta
    if (cb.writing) {
      writes.lastIndex = scanned
      for (let m = writes.exec(json); m; m = writes.exec(json)) {
        cb.writing(m[1] ?? m[2])
        scanned = writes.lastIndex
      }
      // Keep enough text to match a path that is still arriving, without rescanning whole files.
      scanned = Math.max(scanned, json.length - 400)
    }
    const prefix = replyPrefix(json)
    if (prefix.length > sent) {
      cb.text(prefix.slice(sent))
      sent = prefix.length
    }
  }
  function decode(data: string) {
    try {
      const value = JSON.parse(data)
      return { value, e: event.parse(value) }
    } catch {
      throw new BadReply('the response stream was malformed')
    }
  }
  const parser = createParser({
    onEvent: ({ data }) => {
      if (data === '[DONE]') return
      const { value, e } = decode(data)
      if (e.type === 'response.incomplete') {
        if (e.response?.usage) cb.usage(counts(e.response.usage))
        if (e.response?.incomplete_details?.reason === 'max_output_tokens') truncated = true
      }
      const part = structured ? 'response.output_text.delta' : 'response.function_call_arguments.delta'
      if (e.type === part && e.delta) append(e.delta)
      if (e.type === 'response.output_item.done' && e.item) items.push(value.item)
      if (e.type === 'response.output_item.done' && e.item?.type === 'function_call') {
        if (raw || e.item.name !== 'rally_step' || !e.item.arguments)
          throw new BadReply('it did not contain exactly one step')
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
  // A dropped connection can be asked again. A cancelled or timed out task cannot.
  async function read() {
    try {
      return await reader.read()
    } catch (e) {
      if (['AbortError', 'TimeoutError'].includes((e as Error)?.name)) throw e
      throw new BadReply('the connection dropped before it finished')
    }
  }
  try {
    for (;;) {
      const { done, value } = await read()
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
  if (!complete) throw new BadReply('it stopped before it was complete')
  const out = structured ? json : raw
  if (!out) throw new BadReply('it was empty')
  if (items.length) cb.output?.(items)
  return out
}
