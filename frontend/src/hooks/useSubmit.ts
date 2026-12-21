import { useState } from 'react'

// Run a form action, showing its error instead of throwing.
export function useSubmit() {
  const [busy, wait] = useState(false),
    [error, fail] = useState('')
  async function run(action: () => Promise<unknown>) {
    wait(true)
    fail('')
    try {
      await action()
    } catch (e) {
      fail((e as Error).message)
    } finally {
      wait(false)
    }
  }
  return { busy, error, fail, run }
}
