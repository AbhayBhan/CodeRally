import { createParser } from 'eventsource-parser'
import { z } from 'zod'
import { ensure, Problem } from '@rally/shared'
import { stepSchema } from './tools.ts'
import { BadReply } from './budget.ts'
import { stageSchema, type CallStage } from './build-plan.ts'
import type { HelperStage } from './helper.ts'

// The shape of a step, reading one from a stream and what to do when Bedrock refuses a request.

export type StepOptions = {
  plan?: boolean
  // The task's last step: it must end the task, so it cannot continue or read.
  final?: boolean
  retryEdit?: boolean
  // The model has seen what it asked for. The step has to change something or end the task.
  act?: boolean
  stage?: CallStage | HelperStage
  effort?: 'low' | 'medium'
  // Pictures that go with the input, as data addresses. Only the vision model accepts them.
  images?: string[]
}
export type StepInput = {
  model: string
  instructions: string
  input: string
  images?: string[]
  maxTokens: number
  schema: Record<string, unknown>
  effort?: 'low' | 'medium'
}
export type Usage = { total: number; input?: number; cached?: number }
export type Callbacks = {
  text: (s: string) => void
  usage: (u: Usage) => void
  // The file the model has started writing in this step.
  writing?: (path: string) => void
  // Bedrock turned the request away, so nothing was generated or billed.
  refused?: () => void
}
export const stepTool = 'rally_step'
// For models that can answer in plain text even when they are given the tool.
export const callTool = `\nReturn your step by calling ${stepTool} exactly once. Never answer in plain text.`

export function schemaFor({ plan = false, final, retryEdit, act, stage }: StepOptions) {
  const { $schema, ...schema } = z.toJSONSchema(
    stage ? stageSchema(stage) : stepSchema(plan, final, retryEdit, act),
    {
      target: 'draft-7',
      override: ({ jsonSchema }) => {
        delete jsonSchema.minimum
        delete jsonSchema.maximum
        delete jsonSchema.default
      },
    },
  )
  return schema as Record<string, unknown>
}

// Bedrock is limiting requests. wait is how long it asked for, when it said.
export class Throttled extends Error {
  constructor(public wait?: number) {
    super('Throttled')
  }
}

function retryDelay(headers?: Headers) {
  const milliseconds = headers?.get('retry-after-ms')?.trim()
  const after = headers?.get('retry-after')?.trim()
  const waits: number[] = []
  if (milliseconds) waits.push(Number(milliseconds))
  if (after)
    waits.push(Number.isFinite(Number(after)) ? Number(after) * 1000 : Date.parse(after) - Date.now())
  const valid = waits.filter((ms) => Number.isFinite(ms) && ms >= 0)
  return valid.length ? Math.max(1000, ...valid) : undefined
}

// The error for a response that is not a success.
export function refusal(status: number | undefined, headers?: Headers) {
  if (status === 429) return new Throttled(retryDelay(headers))
  if (!status || status >= 500) return new BadReply('the model service had an error')
  // The status only: the body can quote the request.
  console.warn(JSON.stringify({ event: 'model_refused', status, id: headers?.get('x-amzn-requestid') }))
  if (status === 401 || status === 403)
    return new Problem('Amazon Bedrock refused access to this model. Choose another model.')
  return new Problem('The model is unavailable. Try again later.')
}

const stopped = (e: unknown) => ['AbortError', 'TimeoutError'].includes((e as Error)?.name)

// How long a model may send nothing before the request counts as dropped. Working ones have been
// quiet for up to 15 seconds.
const silence = 90_000

// Send a request and hand each server-sent event to on. A dropped or silent connection can be asked
// again. A cancelled or timed out task cannot.
export async function stream(
  url: string,
  key: string,
  body: string,
  signal: AbortSignal,
  cb: Callbacks,
  on: (event: unknown) => void,
) {
  const quiet = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const heard = () => {
    clearTimeout(timer)
    timer = setTimeout(() => quiet.abort(), silence)
  }
  heard()
  try {
    await receive(url, key, body, AbortSignal.any([signal, quiet.signal]), cb, on, heard)
  } catch (e) {
    if (quiet.signal.aborted && !signal.aborted) throw new BadReply('the model stopped responding')
    throw e
  } finally {
    clearTimeout(timer)
  }
}

async function receive(
  url: string,
  key: string,
  body: string,
  signal: AbortSignal,
  cb: Callbacks,
  on: (event: unknown) => void,
  heard: () => void,
) {
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body,
      signal,
    })
  } catch (e) {
    if (signal.aborted || stopped(e)) throw e
    throw new BadReply('the model service could not be reached')
  }
  if (!response.ok || !response.body) {
    cb.refused?.()
    await response.body?.cancel().catch(() => {})
    throw refusal(response.status, response.headers)
  }
  await readEvents(response.body, on, heard)
}

export async function readEvents(
  body: ReadableStream<Uint8Array>,
  on: (event: unknown) => void,
  heard?: () => void,
) {
  const parser = createParser({
    onEvent({ data }) {
      if (data === '[DONE]') return
      let value: unknown
      try {
        value = JSON.parse(data)
      } catch {
        throw new BadReply('the response stream was malformed')
      }
      on(value)
    },
  })
  const reader = body.getReader(),
    decoder = new TextDecoder()
  let received = 0
  async function read() {
    try {
      return await reader.read()
    } catch (e) {
      if (stopped(e)) throw e
      throw new BadReply('the connection dropped before it finished')
    }
  }
  try {
    for (;;) {
      const { done, value } = await read()
      if (done) break
      heard?.()
      received += value.length
      ensure(received < 8_000_000, 'Response too large')
      parser.feed(decoder.decode(value, { stream: true }))
    }
    parser.feed(decoder.decode())
  } finally {
    await reader.cancel().catch(() => {})
  }
}

// Check an event's shape before using it.
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new BadReply('the response stream was malformed')
  return result.data
}

// Only stream an answer or plan, after a tools array that is empty or says none. Hold code and JSON until validation so
// a misplaced patch never appears in the chat, even briefly. Questions must pass the
// file-read check in task/reply.ts before appearing in chat.
function replyPrefix(raw: string): string {
  const match =
    /^\s*\{\s*"kind"\s*:\s*"(?:answer|plan)"\s*,\s*"tools"\s*:\s*\[\s*(?:\{\s*"tool"\s*:\s*"none"\s*\}\s*)?\]\s*,\s*"message"\s*:\s*"((?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*)/.exec(
      raw,
    )
  if (!match) return ''
  const text: string = JSON.parse('"' + match[1] + '"')
  return text.split(/[\x60{]|\s{80,}/u, 1)[0].trimEnd()
}

// Follows a step's JSON as it arrives, to show the answer and the file being written.
export function follow(cb: Callbacks) {
  // Quotes inside file text are escaped, so these only match the step's own structure: a tool's
  // path, or the file name keys of a planned group.
  const writes =
    /"tool"\s*:\s*"(?:create_file|write_file|edit_file)"\s*,\s*"path"\s*:\s*"([^"\\]+)"|"([^"\\]+\.[^"\\]+)"\s*:\s*"/g
  let json = '',
    scanned = 0,
    sent = 0
  return {
    get json() {
      return json
    },
    add(delta: string) {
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
    },
  }
}

// The complete parts of a reply that was cut off: whole tools, edits or files, never half of one. They
// were paid for, so only the rest is asked for again. An unfinished list means more was to come, so
// such a step can never count as finished.
export function finishedParts(raw: string): Record<string, unknown> | undefined {
  const closers: string[] = []
  let quoted = false
  let kept = ''
  let more = true
  // An item of the list or map inside the step ends at a comma or its closing bracket.
  const keep = (end: number) => {
    kept = raw.slice(0, end) + closers.toReversed().join('')
    more = closers.length > 1
  }
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]
    if (quoted) {
      if (char === '\\') i++
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === '{') closers.push('}')
    else if (char === '[') closers.push(']')
    else if (char === '}' || char === ']') {
      closers.pop()
      if (closers.length === 1 || closers.length === 2) keep(i + 1)
    } else if (char === ',' && closers.length <= 2) keep(i)
  }
  try {
    const value: unknown = JSON.parse(kept)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    return { ...value, ...(more ? { kind: 'continue' } : {}) }
  } catch {
    return
  }
}
