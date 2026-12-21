import { entry, type Diagnostic } from '@rally/shared'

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

// A message that promises work instead of reporting a result, such as "I'm ready to build it".
export function announcesWork(message: string) {
  return /\b(?:I(?:['’]m| am) (?:ready|going|about) to|I(?:['’]ll| will) (?:now |next )?(?:build|add|create|implement|start|update|write|make)|Next,? I(?:['’]ll| will)|Let me (?:build|add|create|implement|start|write))\b/i.test(
    message,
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
