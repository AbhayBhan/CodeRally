import timers from 'node:timers/promises'
import { BudgetLimit } from './budget.ts'

type Task = {
  signal: AbortSignal
  deadline: number
  activity: (text: string) => void
  tokens?: number
}

// One queue per Azure deployment. Keep the slot through the entire stream,
// then give the next waiting chat a turn before this chat can request more.
export class ModelQueue {
  private busy = false
  private waiting = new Set<() => void>()
  private next = 0
  private sent: { expires: number; tokens: number }[] = []

  constructor(
    private gap: number,
    readonly tokenBudget?: number,
  ) {}

  cooldown(ms: number) {
    this.next = Math.max(this.next, Date.now() + ms)
  }

  private quotaReady(tokens: number, now: number) {
    if (!this.tokenBudget || !tokens) return now
    this.sent = this.sent.filter((r) => r.expires > now)
    let remaining = this.tokenBudget - this.sent.reduce((total, r) => total + r.tokens, 0)
    if (remaining >= tokens) return now
    for (const r of this.sent) {
      remaining += r.tokens
      if (remaining >= tokens) return r.expires
    }
    return now
  }

  async run<T>(
    { signal, deadline, activity, tokens = 0 }: Task,
    request: (markSent: () => void) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted()
    if (this.tokenBudget && tokens > this.tokenBudget)
      throw new BudgetLimit('Request exceeds the model’s per-minute token budget. Narrow the request.')
    if (this.busy) {
      activity('Waiting for the current model request to finish')
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          this.waiting.delete(start)
          reject(signal.reason)
        }
        const start = () => {
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        this.waiting.add(start)
        signal.addEventListener('abort', cancel, { once: true })
      })
    }
    this.busy = true
    try {
      for (;;) {
        signal.throwIfAborted()
        const now = Date.now()
        const quota = this.quotaReady(tokens, now)
        const ready = Math.max(this.next, quota)
        const wait = ready - now
        if (wait <= 0) break
        const seconds = Math.ceil(wait / 1000)
        if (ready >= deadline)
          throw new BudgetLimit(
            'Model cooldown exceeds the remaining time. Retry in ' + seconds + ' seconds.',
          )
        activity(
          (quota > this.next
            ? 'Waiting for model token capacity'
            : 'Pausing before the next model request') +
            ' · ' +
            seconds +
            's',
        )
        await timers.setTimeout(wait, undefined, { signal })
      }
      signal.throwIfAborted()
      try {
        return await request(() => {
          // Keep the estimate for a full minute even if the stream uses less or fails.
          if (this.tokenBudget && tokens) this.sent.push({ expires: Date.now() + 60_000, tokens })
        })
      } finally {
        this.cooldown(this.gap)
      }
    } finally {
      const next = this.waiting.values().next().value
      if (next) {
        this.waiting.delete(next)
        next()
      } else this.busy = false
    }
  }
}
