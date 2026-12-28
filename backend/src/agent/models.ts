// The models Rally can use, all on Amazon Bedrock. The key is the name that browsers, stored posts
// and settings use.
export type Model = {
  bedrock: string
  // Tokens to use in one request, prompt and reply together.
  window: number
  // The most tokens the model can return in one reply.
  output: number
  // Runs Rally's own small jobs. Nobody can choose it.
  internal?: boolean
}
export const catalogue: Record<string, Model> = {
  'minimax-m2.5': {
    bedrock: 'minimax.minimax-m2.5',
    window: 196_000,
    output: 8_000,
  },
  'glm-5': {
    bedrock: 'zai.glm-5',
    window: 200_000,
    output: 32_000,
  },
  'qwen3-coder-next': {
    bedrock: 'qwen.qwen3-coder-next',
    window: 256_000,
    output: 16_000,
  },
  'qwen3-coder-30b': {
    bedrock: 'qwen.qwen3-coder-30b-a3b-instruct',
    window: 256_000,
    output: 16_000,
  },
  'devstral-2': {
    bedrock: 'mistral.devstral-2-123b',
    window: 256_000,
    output: 32_000,
  },
  'gpt-oss-20b': {
    bedrock: 'openai.gpt-oss-20b',
    window: 128_000,
    output: 16_000,
    internal: true,
  },
  'qwen3-vl': {
    bedrock: 'qwen.qwen3-vl-235b-a22b-instruct',
    window: 256_000,
    output: 16_000,
    internal: true,
  },
}
// Models each company can use for only so many tokens a day. Add a model here to limit it. The rest
// count only toward the daily limits for each person and the whole server.
export const companyTokens: Record<string, number> = {
  'minimax-m2.5': 1_000_000,
  'glm-5': 1_000_000,
  'qwen3-coder-next': 1_000_000,
}
// The models people can choose from.
export const choices = Object.keys(catalogue).filter((name) => !catalogue[name].internal)
// Names conversations and makes the small decisions in helper.ts.
export const helperModel = 'gpt-oss-20b'
// Looks at pictures of the running app.
export const visionModel = 'qwen3-vl'
