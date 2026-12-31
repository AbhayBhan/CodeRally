import type { Model } from './models.ts'
import { completionsBody, readChat, readCompletions } from './completions.ts'
import { schemaFor, stream, type Callbacks, type StepOptions } from './step.ts'

export { Throttled } from './step.ts'

// Rally's connection to Amazon Bedrock. Every model is asked for, and returns, the same structured
// step.
export type StepRequest = { body: object }

export function stepRequest(
  model: Model,
  instructions: string,
  input: string,
  maxTokens: number,
  options: StepOptions = {},
): StepRequest {
  const { effort, images } = options
  const schema = schemaFor(options)
  return {
    body: completionsBody({
      model: model.bedrock,
      instructions,
      input,
      images,
      maxTokens,
      schema,
      effort,
    }),
  }
}

// Send a request, serialized by the caller, and return the step's JSON. Throws Throttled when
// Bedrock asks to wait, BadReply when asking again can help and OutputLimit when the reply was cut.
export async function sendStep(
  body: string,
  { region, key, signal }: { region: string; key: string; signal: AbortSignal },
  cb: Callbacks,
) {
  const reader = readCompletions(cb)
  await stream(address(region), key, body, signal, cb, reader.on)
  return reader.end()
}
const address = (region: string) => `https://bedrock-mantle.${region}.api.aws/v1/chat/completions`

// The same for one reply in a conversation.
export async function sendChat(
  body: string,
  { region, key, signal }: { region: string; key: string; signal: AbortSignal },
  cb: Callbacks,
) {
  const reader = readChat(cb)
  await stream(address(region), key, body, signal, cb, reader.on)
  return reader.end()
}
