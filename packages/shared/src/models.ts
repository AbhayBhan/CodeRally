// Display names for the models. Their settings are in backend/src/agent/models.ts.
const names: Record<string, string> = {
  'minimax-m2.5': 'MiniMax M2.5',
  'glm-5': 'GLM 5',
  'qwen3-vl': 'Qwen3-VL',
  // No longer offered. Older replies still show which model wrote them.
  'qwen3-coder-next': 'Qwen3 Coder Next',
  'qwen3-coder-30b': 'Qwen3 Coder 30B',
  'devstral-2': 'Mistral Devstral 2',
}
export const modelLabel = (model: string) => names[model] ?? model

// Tokens used today against each limit: a person's own, their company's for some models, and the
// whole server's. Someone exempt from personal limits has no you.
export type Allowance = { used: number; cap: number }
export type DailyUsage = {
  resets: number
  you?: Allowance
  shared: Allowance
  models: Record<string, Allowance>
}

// A limit is worth a warning from this share of it.
const close = 0.8
// A step reserves room for its prompt and a full reply, so with less than this left none can run.
const step = 40_000

export type Limit = Allowance & {
  scope: 'you' | 'company' | 'shared'
  state: 'fine' | 'close' | 'reached'
}
// The daily limits that apply to the next request with this model, the tightest first.
export function dailyLimits(usage: DailyUsage | undefined, model: string, now: number): Limit[] {
  // Yesterday's numbers stop counting at the reset, even before the server sends new ones.
  if (!usage || now >= usage.resets) return []
  const all: [Limit['scope'], Allowance | undefined][] = [
    ['you', usage.you],
    ['company', usage.models[model]],
    ['shared', usage.shared],
  ]
  return all
    .flatMap(([scope, limit]) => {
      if (!limit) return []
      const { used, cap } = limit
      const state = cap - used < step ? 'reached' : used >= cap * close ? 'close' : 'fine'
      return [{ scope, used, cap, state } as Limit]
    })
    .sort((a, b) => a.cap - a.used - (b.cap - b.used))
}
