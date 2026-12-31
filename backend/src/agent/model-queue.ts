import timers from 'node:timers/promises'
import { BudgetLimit } from './budget.ts'

type Task = {
  signal: AbortSignal
  deadline: number
  activity: (text: string) => void
}

// One queue per model, with room for a few requests at once. Keep the slot through the entire stream,
// then give the next waiting chat a turn before this chat can request more.
export class ModelQueue {
  private running = 0
  private waiting = new Set<() => void>()
  private next = 0

  constructor(
    private gap: number,
    private lanes = 1,
  ) {}

  cooldown(ms: number) {
    this.next = Math.max(this.next, Date.now() + ms)
  }

  async run<T>({ signal, deadline, activity }: Task, request: () => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    if (this.running >= this.lanes) {
      activity('Waiting for another model request to finish')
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
    } else this.running++
    try {
      signal.throwIfAborted()
      // A request on another lane can be told to wait while this one is waiting.
      for (let wait = this.next - Date.now(); wait > 0; wait = this.next - Date.now()) {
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
      // A waiting chat takes over this slot, so nobody can slip in between.
      const next = this.waiting.values().next().value
      if (next) {
        this.waiting.delete(next)
        next()
      } else this.running--
    }
  }
}
