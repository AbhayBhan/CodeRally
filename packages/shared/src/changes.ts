import { diffChars, diffLines } from 'diff'
import { bytes } from './encoding.ts'
import { ensure } from './errors.ts'
import { limit } from './limits.ts'
import { path } from './validation.ts'
import type { Change, Source } from './project.ts'
import type { Resolution } from './protocol.ts'

type Edit = { start: number; end: number; value: string }
export function edits(base: string, next: string): Edit[] {
  const parts = diffChars(base, next, { maxEditLength: 2500, timeout: 60 })
  if (!parts) return [{ start: 0, end: base.length, value: next }]
  const out: Edit[] = []
  let offset = 0,
    last: Edit | undefined
  for (const part of parts) {
    if (!part.added && !part.removed) {
      offset += part.value.length
      last = undefined
      continue
    }
    if (!last) {
      last = { start: offset, end: offset, value: '' }
      out.push(last)
    }
    if (part.removed) last.end = offset += part.value.length
    else last.value += part.value
  }
  return out
}

// Removed and added lines between two texts, for short human-readable summaries.
export function lineChanges(base: string, next: string) {
  const removed: string[] = [],
    added: string[] = []
  for (const part of diffLines(base, next, { timeout: 60 }) ?? []) {
    const lines = part.value.replace(/\n$/, '').split('\n')
    if (part.removed) removed.push(...lines)
    else if (part.added) added.push(...lines)
  }
  return { removed, added }
}

// Perform a conservative three-way merge in base coordinates.
export function merge(base: string, current: string, proposed: string) {
  if (current === base || current === proposed) return proposed
  if (proposed === base) return current
  const local = edits(base, current),
    all = [...local]
  for (const e of edits(base, proposed)) {
    if (local.some((l) => l.start === e.start && l.end === e.end && l.value === e.value)) continue
    if (local.some((l) => l.start === e.start || (l.start < e.end && e.start < l.end))) return null
    all.push(e)
  }
  let text = base
  for (const e of all.sort((a, b) => b.start - a.start))
    text = text.slice(0, e.start) + e.value + text.slice(e.end)
  return text
}
export function reconcile(sources: Source[], changes: Change[], resolution?: Resolution) {
  const conflicts: Change[] = [],
    ready: Change[] = []
  for (const change of changes) {
    const { before, after } = change
    const id = (before ?? after)!.id
    let current = sources.find((f) => f.id === id) ?? null
    const occupied =
      after &&
      sources.find(
        (f) =>
          f.path === after.path &&
          f.id !== id &&
          !changes.some((c) => c.before?.id === f.id && c.after?.path !== f.path),
      )
    const resolved = resolution?.files.find((f) => f.id === id)
    let next = after
    let conflict = !!occupied
    if (resolved) {
      next =
        resolved.text === null
          ? null
          : { ...(after ?? before)!, path: resolved.path, text: resolved.text }
      if (
        !current &&
        occupied &&
        next &&
        next.path === occupied.path &&
        !occupied.folder &&
        !next.folder
      ) {
        current = occupied
        next = { ...next, id: occupied.id }
      }
      conflict = false
    } else if (current && before && after) {
      const text = merge(before.text, current.text, after.text)
      const moved = after.path !== before.path
      if (text === null || (moved && current.path !== before.path && current.path !== after.path))
        conflict = true
      else next = { ...after, text, path: moved ? after.path : current.path }
    } else if (before?.path !== current?.path || before?.text !== current?.text) conflict = true
    if (conflict) conflicts.push(change)
    else if (current?.path !== next?.path || current?.text !== next?.text)
      ready.push({ before: current, after: next })
  }
  return { conflicts, ready }
}
export function validateTree(files: Source[]) {
  ensure(files.length <= limit.files, 'Project file limit reached')
  const paths = new Set<string>()
  let size = 0
  for (const f of files) {
    ensure(path.safeParse(f.path).success && !paths.has(f.path), 'Invalid or duplicate path: ' + f.path)
    paths.add(f.path)
    const n = bytes(f.text)
    ensure(n <= limit.fileBytes, 'File exceeds 128 KB: ' + f.path)
    ensure(!f.folder || !f.text, 'Folders cannot contain text')
    ensure(!f.text.includes('\r'), 'Use LF line endings')
    ensure(
      f.folder || !files.some((other) => other.path.startsWith(f.path + '/')),
      'A file blocks a folder path',
    )
    size += n
  }
  ensure(size <= limit.projectBytes, 'Project exceeds 800 KB')
}
export function inverse(changes: Change[]) {
  return changes.map(({ before, after }) => ({ before: after, after: before }))
}
