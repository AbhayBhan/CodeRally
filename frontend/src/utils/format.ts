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

// Display names for the known model deployments.
export function modelLabel(model: string) {
  if (model.toLowerCase() === 'deepseek-v4-flash') return 'DeepSeek V4 Flash'
  if (model.toLowerCase() === 'gpt-5.4-mini') return 'GPT-5.4 mini'
  if (model.toLowerCase() === 'gpt-oss-120b') return 'GPT-OSS 120B'
  return model
}
