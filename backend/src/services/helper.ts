import timers from 'node:timers/promises'
import { z } from 'zod'
import { sendStep, stepRequest, Throttled } from '../agent/bedrock.ts'
import { stageInstructions } from '../agent/build-plan.ts'
import { BadReply, estimateTokens } from '../agent/budget.ts'
import { helpers, type Helper, type HelperAnswer } from '../agent/helper.ts'
import { catalogue, helperModel } from '../agent/models.ts'
import { env } from '../config.ts'
import { reserve } from './allowance.ts'

// The reply includes the model's reasoning.
const replyTokens = 3000

// Asks the helper model one small question, counted in the person's usage. An unusable reply is
// asked for once more. Any other failure returns undefined, because Rally can do without the answer.
export async function askHelper<T extends Helper>(
  user: string,
  type: T,
  input: object,
  {
    signal,
    seconds = 12,
    spent,
  }: { signal?: AbortSignal; seconds?: number; spent?: (tokens: number) => void } = {},
): Promise<HelperAnswer<T> | undefined> {
  if (env.AI_PAUSED) return
  const stage = { type }
  const { body } = stepRequest(
    catalogue[helperModel],
    stageInstructions(stage),
    JSON.stringify(input),
    replyTokens,
    { stage, effort: helpers[type].effort },
  )
  const text = JSON.stringify(body)
  const timeout = AbortSignal.timeout(seconds * 1000)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const settle = await reserve(user, helperModel, estimateTokens(text) + replyTokens, false)
      let used = 0
      try {
        const reply = await sendStep(
          text,
          {
            region: env.BEDROCK_REGION,
            key: env.BEDROCK_API_KEY,
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          },
          { text() {}, usage: (u) => (used = u.total) },
        )
        return helpers[type].schema.parse(JSON.parse(reply)) as HelperAnswer<T>
      } finally {
        await settle(used)
        spent?.(used)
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
