import timers from 'node:timers/promises'
import { BudgetLimit } from './budget.ts'

type Task = {
  signal: AbortSignal
  deadline: number
  activity: (text: string) => void
}

// One queue per Azure deployment. Keep the slot through the entire stream,
// then give the next waiting chat a turn before this chat can request more.
export class ModelQueue {
  private busy = false
  private waiting = new Set<() => void>()
  private next = 0

  constructor(private gap: number) {}

  cooldown(ms: number) {
    this.next = Math.max(this.next, Date.now() + ms)
  }

  async run<T>({ signal, deadline, activity }: Task, request: () => Promise<T>): Promise<T> {
    signal.throwIfAborted()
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
      signal.throwIfAborted()
      const wait = this.next - Date.now()
      if (wait > 0) {
        const seconds = Math.ceil(wait / 1000)
        if (this.next >= deadline)
          throw new BudgetLimit(
            'Model cooldown exceeds the remaining time. Retry in ' + seconds + ' seconds.',
          )
        // The short gap between steps is not worth a line in the activity list.
        if (wait > 1000) activity('Pausing before the next model request · ' + seconds + 's')
        await timers.setTimeout(wait, undefined, { signal })
      }
      signal.throwIfAborted()
      try {
        return await request()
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
