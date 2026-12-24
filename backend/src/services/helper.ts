import timers from 'node:timers/promises'
import { z } from 'zod'
import { sendStep, stepRequest, Throttled } from '../agent/bedrock.ts'
import { stageInstructions } from '../agent/build-plan.ts'
import { BadReply, estimateTokens } from '../agent/budget.ts'
import { helpers, type Helper, type HelperAnswer } from '../agent/helper.ts'
import { catalogue, helperModel, visionModel } from '../agent/models.ts'
import { env } from '../config.ts'
import { reserve } from './allowance.ts'

// The reply includes the model's reasoning.
const replyTokens = 3000
// What a picture of at most 1024 pixels a side costs, rounded up.
const pictureTokens = 1200

// Asks the helper or the vision model one small question, counted in the person's usage. An unusable reply is
// asked for once more. Any other failure returns undefined, because Rally can do without the answer.
export async function askHelper<T extends Helper>(
  user: string,
  type: T,
  input: object,
  {
    signal,
    seconds = 12,
    spent,
    images,
  }: {
    signal?: AbortSignal
    images?: string[]
    seconds?: number
    spent?: (tokens: { input: number; output: number }) => void
  } = {},
): Promise<HelperAnswer<T> | undefined> {
  if (env.AI_PAUSED) return
  const stage = { type }
  const model = 'vision' in helpers[type] ? visionModel : helperModel
  const make = (images?: string[]) =>
    JSON.stringify(
      stepRequest(catalogue[model], stageInstructions(stage), JSON.stringify(input), replyTokens, {
        stage,
        effort: helpers[type].effort,
        images,
      }).body,
    )
  const text = make(images)
  // The characters of a picture say nothing about its cost.
  const cost = estimateTokens(make()) + (images?.length ?? 0) * pictureTokens + replyTokens
  const timeout = AbortSignal.timeout(seconds * 1000)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const settle = await reserve(user, model, cost, false)
      let used = 0
      let input = 0
      try {
        const reply = await sendStep(
          text,
          {
            region: env.BEDROCK_REGION,
            key: env.BEDROCK_API_KEY,
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          },
          {
            text() {},
            usage(u) {
              used = u.total
              input = u.input ?? 0
            },
          },
        )
        return helpers[type].schema.parse(JSON.parse(reply)) as HelperAnswer<T>
      } finally {
        await settle(used)
        spent?.({ input, output: used - input })
      }
    } catch (e) {
      signal?.throwIfAborted()
      console.warn(JSON.stringify({ event: 'helper', type, error: (e as Error).name }))
      const again =
        e instanceof BadReply ||
        e instanceof Throttled ||
        e instanceof SyntaxError ||
        e instanceof z.ZodError
      if (!again || attempt || timeout.aborted) return
      if (e instanceof Throttled) await timers.setTimeout(1000, undefined, { signal })
    }
  }
}
