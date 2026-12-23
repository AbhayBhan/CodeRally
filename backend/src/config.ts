import { z } from 'zod'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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
const deployment = z
  .string()
  .trim()
  .max(128)
  .regex(/^[\w.-]+$/)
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
    AZURE_OPENAI_ENDPOINT: z.url().startsWith('https://'),
    AZURE_OPENAI_KEY: secret,
    AZURE_OPENAI_DEPLOYMENT: deployment,
    AZURE_OPENAI_ADDITIONAL_DEPLOYMENTS: z
      .string()
      .default('')
      .transform((value) =>
        value
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean),
      )
      .pipe(z.array(deployment)),
    AI_PAUSED: z.stringbool().default(false),
    AI_USER_REQUESTS: count(40),
    AI_USER_TOKENS: count(500000),
    AI_GLOBAL_TOKENS: count(5000000),
    AI_CONCURRENCY: count(3),
    AI_REQUEST_GAP_MS: z.coerce.number().int().min(0).max(60000).default(5000),
    AI_MODEL_TPM: z
      .string()
      .default('')
      .transform((value) =>
        value
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().regex(/^[\w.-]+=[1-9]\d*$/, 'Use deployment=tokens per minute')))
      .transform(
        (entries) =>
          new Map(
            entries.map((entry) => {
              const [model, tokens] = entry.split('=')
              return [model, Number(tokens)] as const
            }),
          ),
      )
      .refine((entries) => [...entries.values()].every(Number.isSafeInteger), 'Invalid model TPM'),
    // Tasks carry the project and the conversation in context, so they take more steps and tokens.
    AI_TASK_CALLS: count(40),
    AI_TASK_TOKENS: count(1500000),
    AI_TASK_SECONDS: count(900),
    AI_TASK_TOOLS: count(120),
    AI_REPAIRS: z.coerce.number().int().min(0).max(5).default(3),
    // Context windows by deployment, such as DeepSeek-V4-Flash=1000000. Known families have defaults.
    AI_CONTEXT_WINDOWS: z
      .string()
      .default('')
      .transform((value) =>
        Object.fromEntries(
          value
            .split(',')
            .map((pair) => pair.split('=').map((s) => s.trim()))
            .filter(([name, size]) => name && Number(size) > 0)
            .map(([name, size]) => [name, Math.floor(Number(size))]),
        ),
      ),
    // Optional cap on input tokens per model call, below the model's window, to bound spend.
    AI_CONTEXT_TOKENS: z.coerce.number().int().positive().optional(),
    AI_OUTPUT_TOKENS: count(6000),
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
// Tokens a deployment accepts in one request. Override with AI_CONTEXT_WINDOWS.
export function contextWindow(model: string) {
  const configured = env.AI_CONTEXT_WINDOWS[model]
  if (configured) return configured
  if (/deepseek-v4/i.test(model)) return 1_000_000
  if (/gpt-5/i.test(model)) return 400_000
  if (/gpt-oss/i.test(model)) return 131_072
  return 128_000
}
export function modelTpm(model: string) {
  return env.AI_MODEL_TPM.get(model) ?? (/^deepseek-v4-flash(?:$|-)/i.test(model) ? 20_000 : undefined)
}
export const models = [
  ...new Set([env.AZURE_OPENAI_DEPLOYMENT, ...env.AZURE_OPENAI_ADDITIONAL_DEPLOYMENTS]),
]
if (local) {
  if (
    ![env.APP_ORIGIN, env.PREVIEW_ORIGIN, env.COMPILER_URL].every((s) =>
      ['localhost', '127.0.0.1'].includes(new URL(s).hostname),
    )
  )
    throw Error('Local mode requires loopback origins')
  env.MONGODB_DB += '_local'
}
