import { z } from 'zod'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { catalogue, choices } from './agent/models.ts'
const envFile = fileURLToPath(new URL('../../.env', import.meta.url))
if (existsSync(envFile)) process.loadEnvFile(envFile)
const origin = z
  .url()
  .refine(
    (s) =>
      URL.canParse(s) &&
      new URL(s).origin === s &&
      (s.startsWith('https://') || ['localhost', '127.0.0.1'].includes(new URL(s).hostname)),
  )
const secret = z.string().min(1)
// Token counts by model, such as minimax-m2.5=100000. A mistyped name or number is an error.
const byModel = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((value) =>
      value
        .split(',')
        .filter((pair) => pair.trim())
        .map((pair) => {
          const [name, size] = pair.split('=').map((s) => s.trim())
          return [name, Number(size)] as const
        }),
    )
    .refine((pairs) => pairs.every(([name, n]) => name in catalogue && Number.isInteger(n) && n > 0))
    .transform((pairs): Record<string, number | undefined> => Object.fromEntries(pairs))
const count = (n: number) => z.coerce.number().int().positive().default(n)
export const local = process.argv.includes('--local')
if (local && (process.env.NODE_ENV === 'production' || process.env.CONTAINER_APP_NAME))
  throw Error('Local sessions are disabled in deployment')
const schema = z
  .object({
    PORT: count(3000),
    APP_ORIGIN: origin,
    PREVIEW_ORIGIN: origin,
    COMPILER_URL: origin,
    MONGODB_URI: secret.regex(/^mongodb(\+srv)?:\/\//),
    MONGODB_DB: secret.default('rally'),
    // One Bedrock API key covers every model. See README.md, Models.
    BEDROCK_API_KEY: secret,
    BEDROCK_REGION: z
      .string()
      .regex(/^[a-z]{2}(-[a-z]+)+-\d$/)
      .default('ap-south-1'),
    // The models people can choose, by their names in agent/models.ts. The first is the default.
    AI_MODELS: z
      .string()
      .default(choices.join(','))
      .transform((value) => [
        ...new Set(
          value
            .split(',')
            .map((name) => name.trim())
            .filter(Boolean),
        ),
      ])
      .refine((names) => names.length > 0 && names.every((name) => choices.includes(name))),
    AI_PAUSED: z.stringbool().default(false),
    // A second, read-only agent looks for the cause when Rally does not find it.
    AI_INVESTIGATOR: z.stringbool().default(true),
    AI_USER_REQUESTS: count(40),
    AI_USER_TOKENS: count(2000000),
    AI_GLOBAL_TOKENS: count(5000000),
    AI_CONCURRENCY: count(3),
    // Requests that one model may serve at once, across all tasks.
    AI_MODEL_CONCURRENCY: count(3),
    AI_REQUEST_GAP_MS: z.coerce.number().int().min(0).max(60000).default(500),
    // Tasks carry the project and the conversation in context, so they take more steps and tokens.
    AI_TASK_CALLS: count(40),
    AI_TASK_TOKENS: count(300000),
    AI_TASK_SECONDS: count(900),
    AI_TASK_TOOLS: count(120),
    AI_REPAIRS: z.coerce.number().int().min(0).max(5).default(3),
    // Overrides for the context windows in agent/models.ts.
    AI_CONTEXT_WINDOWS: byModel(''),
    // Optional cap on input tokens per model call, below the model's window, to bound spend.
    AI_CONTEXT_TOKENS: z.coerce.number().int().positive().optional(),
    // Output tokens per model call, including the model's reasoning.
    AI_OUTPUT_TOKENS: count(32000),
    APPLICATIONINSIGHTS_CONNECTION_STRING: z.string().optional(),
    // Project workspaces: terminals, package installs and long-running servers in per-project containers.
    RUNTIME_PROVIDER: z.enum(['none', 'docker']).default('none'),
    RUNTIME_DOCKER_SOCKET: z.string().optional(),
    RUNTIME_IMAGE: z.string().default('rally-workspace:dev'),
    RUNTIME_NETWORK: z
      .string()
      .regex(/^[\w.-]+$/)
      .default('rally-workspaces'),
    RUNTIME_HOST: z.string().default('127.0.0.1'),
    RUNTIME_MEMORY_MB: count(1536),
    RUNTIME_CPUS: z.coerce.number().positive().max(16).default(1),
    RUNTIME_PIDS: count(512),
    RUNTIME_IDLE_MINUTES: count(15),
    RUNTIME_PREVIEW_PORT: count(4500),
    RUNTIME_PREVIEW_DOMAIN: z
      .string()
      .regex(/^[a-z0-9.-]+$/)
      .default('preview.localhost'),
    RUNTIME_PREVIEW_SCHEME: z.enum(['http', 'https']).default('http'),
    // Encrypts project secrets at rest: 32 random bytes, base64 or hex. Local mode derives a key
    // when unset. Without one in a deployment, the Secrets panel is unavailable.
    SECRETS_KEY: z
      .string()
      .optional()
      .transform((value) =>
        value ? Buffer.from(value, /^[0-9a-f]{64}$/i.test(value) ? 'hex' : 'base64') : undefined,
      )
      .refine((key) => !key || key.length === 32, { message: 'SECRETS_KEY must be 32 bytes' }),
  })
  .refine((v) => v.APP_ORIGIN !== v.PREVIEW_ORIGIN, { message: 'Use a separate preview origin' })
const parsed = schema.safeParse(process.env)
if (!parsed.success)
  throw Error(
    'Check environment settings: ' +
      parsed.error.issues.map((i) => i.path.join('.') || i.message).join(', '),
  )
export const env = parsed.data
export const models = env.AI_MODELS
// Tokens Rally puts in one request to this model. Override with AI_CONTEXT_WINDOWS.
export const contextWindow = (model: string) => env.AI_CONTEXT_WINDOWS[model] ?? catalogue[model].window
if (local) {
  if (
    ![env.APP_ORIGIN, env.PREVIEW_ORIGIN, env.COMPILER_URL].every((s) =>
      ['localhost', '127.0.0.1'].includes(new URL(s).hostname),
    )
  )
    throw Error('Local mode requires loopback origins')
  env.MONGODB_DB += '_local'
}
