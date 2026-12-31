import { z } from 'zod'
import { BadReply, OutputLimit } from './budget.ts'
import {
  callTool,
  finishedParts,
  follow,
  parse,
  stepTool,
  type Callbacks,
  type StepInput,
} from './step.ts'

// The Chat Completions format. Every step is a tool call, answers included: Bedrock does not hold
// these models to a JSON response format.

export function completionsBody({
  model,
  instructions,
  input,
  images,
  maxTokens,
  schema,
  effort = 'low',
}: StepInput) {
  return {
    model,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: maxTokens,
    // GPT-OSS always reasons first. Its jobs here are small.
    ...(model.startsWith('openai.gpt-oss') ? { reasoning_effort: effort } : {}),
    messages: [
      { role: 'system', content: instructions + callTool },
      {
        role: 'user',
        content: images
          ? [
              { type: 'text', text: input },
              ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
            ]
          : input,
      },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: stepTool,
          description: 'Return your one structured step.',
          parameters: schema,
        },
      },
    ],
    tool_choice: { type: 'function', function: { name: stepTool } },
  }
}

const count = z.number().int().nonnegative()
const chunk = z.object({
  // Bedrock reports some errors, such as an invalid request, inside a successful reply.
  error: z.object({ code: z.string().nullish().catch(undefined) }).nullish(),
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            reasoning: z.string().nullish(),
            tool_calls: z
              .array(
                z.object({
                  index: z.number().optional(),
                  id: z.string().nullish(),
                  function: z
                    .object({ name: z.string().nullish(), arguments: z.string().nullish() })
                    .optional(),
                }),
              )
              .nullish(),
          })
          .nullish(),
        finish_reason: z.string().nullish(),
      }),
    )
    .default([]),
  usage: z
    .object({
      total_tokens: count,
      prompt_tokens: count.optional(),
      prompt_tokens_details: z.object({ cached_tokens: count.nullish() }).nullish(),
    })
    .nullish(),
})

export function readCompletions(cb: Callbacks) {
  const step = follow(cb)
  let finish: string | undefined
  return {
    on(value: unknown) {
      const e = parse(chunk, value)
      if (e.error)
        throw new BadReply('the model service returned an error: ' + (e.error.code ?? 'unknown'))
      if (e.usage)
        cb.usage({
          total: e.usage.total_tokens,
          input: e.usage.prompt_tokens,
          cached: e.usage.prompt_tokens_details?.cached_tokens ?? undefined,
        })
      for (const { delta, finish_reason } of e.choices) {
        for (const call of delta?.tool_calls ?? []) {
          if ((call.index ?? 0) > 0 || (call.function?.name && call.function.name !== stepTool))
            throw new BadReply('it did not contain exactly one step')
          if (call.function?.arguments) step.add(call.function.arguments)
        }
        if (finish_reason) finish = finish_reason
      }
    },
    end() {
      if (finish === 'length') throw new OutputLimit(finishedParts(step.json))
      if (!finish) throw new BadReply('it stopped before it was complete')
      if (!step.json) throw new BadReply('it did not contain a step')
      return step.json
    },
  }
}

// A conversation with several tools, for an agent that chooses its own steps.
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant'
      content: string | null
      reasoning?: string
      tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
    }
  | { role: 'tool'; tool_call_id: string; content: string }
export type ChatTool = { name: string; description?: string; parameters: object }
export type ChatReply = {
  text: string
  reasoning: string
  calls: { id: string; name: string; args: Record<string, unknown> }[]
}
// only names the one tool that the reply has to call.
export function chatBody(
  model: string,
  messages: ChatMessage[],
  tools: ChatTool[],
  maxTokens: number,
  only?: string,
) {
  return {
    model,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: maxTokens,
    messages,
    tools: tools.map((f) => ({ type: 'function', function: f })),
    tool_choice: only ? { type: 'function', function: { name: only } } : 'auto',
  }
}
export function readChat(cb: Pick<Callbacks, 'usage'>) {
  let finish: string | undefined
  const reply = { text: '', reasoning: '' }
  const calls: { id?: string; name: string; json: string }[] = []
  return {
    on(value: unknown) {
      const e = parse(chunk, value)
      if (e.error)
        throw new BadReply('the model service returned an error: ' + (e.error.code ?? 'unknown'))
      if (e.usage)
        cb.usage({
          total: e.usage.total_tokens,
          input: e.usage.prompt_tokens,
          cached: e.usage.prompt_tokens_details?.cached_tokens ?? undefined,
        })
      for (const { delta, finish_reason } of e.choices) {
        reply.text += delta?.content ?? ''
        reply.reasoning += delta?.reasoning ?? ''
        for (const { index = 0, id, function: f } of delta?.tool_calls ?? []) {
          const call = (calls[index] ??= { name: '', json: '' })
          if (id) call.id = id
          call.name += f?.name ?? ''
          call.json += f?.arguments ?? ''
        }
        if (finish_reason) finish = finish_reason
      }
    },
    end(): ChatReply {
      if (finish === 'length') throw new OutputLimit()
      if (!finish) throw new BadReply('it stopped before it was complete')
      return {
        ...reply,
        calls: calls.filter(Boolean).map(({ id, name, json }, i) => {
          let args: unknown
          try {
            args = JSON.parse(json || '{}')
          } catch {}
          // Arguments that cannot be read fail the tool's own check, and the model hears why.
          return {
            id: id ?? 'call_' + i,
            name,
            args: args && typeof args === 'object' ? (args as Record<string, unknown>) : {},
          }
        }),
      }
    },
  }
}
