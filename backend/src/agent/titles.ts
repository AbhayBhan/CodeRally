// A conversation title from a model reply: one line, no quotes, labels or final full stop.
export function cleanTitle(text: string) {
  const line =
    text
      .replace(/<think>[\s\S]*?<\/think>/g, '')
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  const title = line
    .replace(/^(?:title|conversation)\s*:\s*/i, '')
    .replace(/^[\s"'“”‘’*#`_-]+|[\s"'“”‘’*#`_.!-]+$/g, '')
    .replace(/\s+/g, ' ')
  const words = title.split(' ').filter(Boolean).length
  return words >= 1 && words <= 10 && title.length <= 60 ? title : undefined
}

// When no model can name it: the first words of the first message.
export function fallbackTitle(prompt: string) {
  const words = prompt
    .replace(/[`*#>_]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
  const title = words.slice(0, 6).join(' ')
  return (
    (title.length > 48 ? title.slice(0, 48).trimEnd() : title) +
      (words.length > 6 || title.length > 48 ? '…' : '') || 'New conversation'
  )
}
