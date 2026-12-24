import type { ClientSession } from 'mongodb'
import { ensure, modelLabel, type DailyUsage, type User } from '@rally/shared'
import { BudgetLimit } from '../agent/budget.ts'
import { companyTokens } from '../agent/models.ts'
import { env } from '../config.ts'
import { transaction } from '../repository/database.ts'
import { accounts, usage } from '../repository/collections.ts'

// Daily token limits: one for each person, one for each company on some models, and one for the
// whole server. Every model call first reserves a high estimate of its cost, prompt and longest
// reply together, then settles to the real cost. They reset at 00:00 UTC.

const day = () => new Date().toISOString().slice(0, 10)
// An account outside any company has a model limit of its own.
const modelKey = (date: string, owner: string, model: string) => `${date}:${owner}:model:${model}`
async function standing(user: string, session?: ClientSession) {
  const account = await accounts.findOne(
    { id: user },
    { session, projection: { company: 1, aiAllowanceExempt: 1 } },
  )
  return { owner: account?.company ?? user, exempt: !!account?.aiAllowanceExempt }
}

export class TokenAllowance extends BudgetLimit {
  constructor(
    readonly remaining: number,
    requested: number,
    limit: string,
  ) {
    super(
      limit +
        ' has ' +
        remaining.toLocaleString('en-US') +
        ' tokens left. Rally estimated ' +
        requested.toLocaleString('en-US') +
        ' tokens for this step. It resets at 00:00 UTC.',
      429,
    )
  }
}

export async function reserve(user: string, model: string, cost: number, first: boolean) {
  const date = day()
  let keys: string[] = []
  await transaction(async (session) => {
    const { owner, exempt } = await standing(user, session)
    const limits = [
      {
        _id: date + ':' + user,
        cap: env.AI_USER_TOKENS,
        scope: 'user',
        name: 'Your daily AI allowance',
      },
      {
        _id: modelKey(date, owner, model),
        cap: companyTokens[model],
        scope: 'company',
        name: `Your company's daily limit for ${modelLabel(model)}`,
      },
      {
        _id: date + ':global',
        cap: env.AI_GLOBAL_TOKENS,
        scope: 'global',
        name: 'The shared daily AI allowance',
      },
    ]
    keys = limits.map((limit) => limit._id)
    for (const { _id, cap, scope, name } of limits) {
      const row = await usage.findOneAndUpdate(
        { _id },
        { $inc: { requests: first ? 1 : 0, tokens: cost } },
        { session, upsert: true, returnDocument: 'after' },
      )
      ensure(row, 'Could not reserve the AI allowance.')
      // Models without a limit are still counted.
      if (!cap || (scope === 'user' && exempt)) continue
      if (scope === 'user' && row.requests > env.AI_USER_REQUESTS)
        throw new BudgetLimit('Your daily AI request limit is reached. It resets at 00:00 UTC.', 429)
      if (row.tokens > cap) throw new TokenAllowance(Math.max(0, cap - (row.tokens - cost)), cost, name)
      if (row.tokens > cap * 0.85) console.warn(JSON.stringify({ event: 'ai_allowance_high', scope }))
    }
  })
  return async (actual: number) =>
    transaction((session) =>
      usage.updateMany({ _id: { $in: keys } }, { $inc: { tokens: actual - cost } }, { session }),
    )
}

// Where a person stands today, for the composer.
export async function dailyUsage(user: User): Promise<DailyUsage> {
  const date = day()
  const capped = env.AI_MODELS.flatMap((model) => {
    const cap = companyTokens[model]
    return cap ? [[model, cap] as const] : []
  })
  const { owner, exempt } = await standing(user.id)
  const keys = [
    date + ':' + user.id,
    date + ':global',
    ...capped.map(([model]) => modelKey(date, owner, model)),
  ]
  const rows = await usage.find({ _id: { $in: keys } }).toArray()
  const used = (id: string) => Math.max(0, rows.find((row) => row._id === id)?.tokens ?? 0)
  return {
    resets: Date.parse(date) + 86_400_000,
    you: exempt ? undefined : { used: used(date + ':' + user.id), cap: env.AI_USER_TOKENS },
    shared: { used: used(date + ':global'), cap: env.AI_GLOBAL_TOKENS },
    models: Object.fromEntries(
      capped.map(([model, cap]) => [model, { used: used(modelKey(date, owner, model)), cap }]),
    ),
  }
}
