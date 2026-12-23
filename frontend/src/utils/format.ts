// A date and time such as "Dec 21, 2:05 PM" in the browser's locale.
export const when = (v: number) =>
  new Date(v).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })

// 1234 → 1.2k, 1000000 → 1M, for context sizes.
export function compact(n: number) {
  if (n >= 1_000_000) return +(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0) + 'M'
  if (n >= 1000) return +(n / 1000).toFixed(n >= 100_000 ? 0 : 1) + 'k'
  return String(n)
}

// 42 → 42s, 75 → 1m 15s, for how long a step has been running.
export function duration(seconds: number) {
  return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's'
}

// Display names for the known model deployments.
export function modelLabel(model: string) {
  if (model.toLowerCase() === 'gpt-5.4-mini') return 'GPT-5.4 mini'
  return model
}
