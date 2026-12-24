import { z } from 'zod'
import { BadReply, OutputLimit, type Turn } from './budget.ts'
import { callTool, follow, parse, stepTool, type Callbacks, type StepInput } from './step.ts'

// The Chat Completions format. Every step is a tool call, answers included: Bedrock does not hold
// these models to a JSON response format.

function conversation(turns: Turn[], input: string) {
  let call: string | undefined
  const message = (content: string) =>
    call ? { role: 'tool', tool_call_id: call, content } : { role: 'user', content }
  const messages: unknown[] = []
  for (const [i, turn] of turns.entries()) {
    messages.push(message(turn.input))
    // Mistral accepts only IDs of nine letters and digits.
    call = 'step' + String(i).padStart(5, '0')
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: call,
          type: 'function',
          function: { name: stepTool, arguments: JSON.stringify(turn.step) },
        },
      ],
    })
  }
  return [...messages, message(input)]
}

export function completionsBody({
  model,
  instructions,
  input,
  maxTokens,
  schema,
  turns,
  effort = 'low',
}: StepInput) {
  return {
    model,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: maxTokens,
    // GPT-OSS always reasons first. Its jobs here are small.
    ...(model.startsWith('openai.gpt-oss') ? { reasoning_effort: effort } : {}),
    messages: [{ role: 'system', content: instructions + callTool }, ...conversation(turns, input)],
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
            tool_calls: z
              .array(
                z.object({
                  index: z.number().optional(),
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
      if (finish === 'length') throw new OutputLimit()
      if (!finish) throw new BadReply('it stopped before it was complete')
      if (!step.json) throw new BadReply('it did not contain a step')
      return step.json
    },
  }
}
