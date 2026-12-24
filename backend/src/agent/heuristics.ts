import { posix } from 'node:path'
import { entry, type Diagnostic, type Source } from '@rally/shared'

// Text checks on model output that keep a task from stalling or stopping early.

// A model may describe a read in a clarification instead of requesting the tool.
// Resolve only paths from this project's draft. Never turn prose into a write.
export function requestsFileRead(text: string, paths: string[]) {
  if (/\b(?:read_file|list_files|search_files)\b/i.test(text)) return true
  if (
    /\b(?:edit permission|editable|enable edits?|allow edits?|permission to (?:modify|edit|write))\b/i.test(
      text,
    )
  )
    return false
  const asksForSource = /\b(?:show|share|paste|send|upload|provide|attach|open|read|select)\b/i.test(
    text,
  )
  const mentionsFile =
    /\b(?:source code|(?:current|existing|project|source|relevant) files?|stylesheet|file contents)\b/i.test(
      text,
    ) || paths.some((p) => text.includes(p.split('/').at(-1)!))
  return (
    asksForSource &&
    mentionsFile &&
    /\b(?:can you|could you|would you|please|you to|need you|show me|paste|upload)\b/i.test(text)
  )
}
export function readsForQuestion(message: string, paths: string[]) {
  const named = paths.filter(
    (path) => message.includes(path) || message.includes(path.split('/').at(-1)!),
  )
  const defaults = paths.filter(
    (path) => path === entry || /^(?:src\/)?(?:App\.[jt]sx?|styles?\.css)$/i.test(path),
  )
  return (named.length ? named : defaults.length ? defaults : paths).slice(0, 4).map((path) => ({
    tool: 'read_file' as const,
    path,
    start: 0,
    end: 0,
  }))
}

// A finish note that says more work follows, such as "first …, then I'll connect the UI".
export function promisesMore(note: string) {
  return /\b(?:then|next|after that|afterwards|later),? I(?:['’]ll| will| am going to|['’]m going to)\b|\bI(?:['’]ll| will) (?:then|next|also|now|still) (?:need to )?(?:connect|wire|add|build|create|implement|update|finish|hook|write)\b|\bstill (?:need|have) to\b/i.test(
    note,
  )
}

// An answer that announces edits instead of making them, such as "I'll build the game in a few steps".
export function announcesEdits(answer: string) {
  return /(?:^|[.!:\n]\s*)(?:(?:sure|okay|ok|great)[,!.]?\s+)?(?:now,? |first,? )?(?:I(?:['’]ll| will|['’]m going to| am going to)|let me)\s+(?:\w+\s+)?(?:build|create|implement|add|update|write|make|change|fix|start|set up|redesign|rewrite|refactor)\b/i.test(
    answer,
  )
}

// The paths in created that the page never loads, because no import leads to them from the entry.
export function unconnected(sources: Source[], created: string[]) {
  const text = new Map(sources.filter((f) => !f.folder).map((f) => [f.path, f.text]))
  const reached = new Set<string>()
  const queue = [entry]
  for (let path = queue.pop(); path; path = queue.pop()) {
    if (reached.has(path) || !text.has(path)) continue
    reached.add(path)
    for (const [, name] of text
      .get(path)!
      .matchAll(/(?:\bfrom|\bimport|\bimport\s*\(|url\()\s*['"]?(\.{1,2}\/[^'")\s]+)/g)) {
      const target = posix.join(posix.dirname(path), name)
      const ends = [
        '',
        '.tsx',
        '.ts',
        '.jsx',
        '.js',
        '/index.tsx',
        '/index.ts',
        '/index.jsx',
        '/index.js',
      ]
      const found = ends.map((end) => target + end).find((p) => text.has(p))
      if (found) queue.push(found)
    }
  }
  return created.filter(
    (p) => /\.(?:[jt]sx?|css)$/.test(p) && !/\.(?:d|test|spec)\.[jt]sx?$/.test(p) && !reached.has(p),
  )
}

// The first line of a check failure that names the problem, not the command that ran.
export function firstError(d: Diagnostic) {
  const lines = d.message
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('>') && !/^npm (?:run|test)\b.*failed:$/.test(l))
  const line =
    lines.find((l) =>
      /AssertionError|error TS\d+|SyntaxError|TypeError|ReferenceError|Expected|expected .+ to /.test(l),
    ) ??
    lines.find((l) => /\berror\b|Error:|✗|✘|FAIL|failed/i.test(l)) ??
    lines[0] ??
    d.message
  return ((d.path ? d.path + (d.line ? ':' + d.line : '') + ' · ' : '') + line).slice(0, 240)
}
