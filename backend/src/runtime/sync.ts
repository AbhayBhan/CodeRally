import { createHash, randomUUID } from 'node:crypto'
import { merge, path, type Change, type Source } from '@rally/shared'

export const textHash = (text: string) => createHash('sha256').update(text).digest('hex')
export type Reported = {
  files: { path: string; text: string; base: string | null }[]
  deletes: { path: string; base: string }[]
}

// Turn changes found on the workspace disk into project changes. `base` is the shared version the
// workspace last saw. When an editor changed the same file since then, merge both edits from that
// base when possible; otherwise the shared version wins and is written back to the workspace.
export function workspaceChanges(
  sources: Source[],
  reported: Reported,
  baseText: (path: string, hash: string) => string | undefined,
) {
  const byPath = new Map(sources.map((s) => [s.path, s]))
  const changes: Change[] = []
  const conflicts: string[] = []
  const refresh: string[] = []
  const invalid: string[] = []
  for (const f of reported.files) {
    if (!path.safeParse(f.path).success) {
      invalid.push(f.path)
      continue
    }
    const current = byPath.get(f.path)
    if (current?.folder) {
      conflicts.push(f.path)
      continue
    }
    if (current && current.text === f.text) {
      refresh.push(f.path)
      continue
    }
    let text: string | null = f.text
    if ((current ? textHash(current.text) : null) !== f.base) {
      const base = f.base === null ? undefined : baseText(f.path, f.base)
      text = current && base !== undefined ? merge(base, current.text, f.text) : null
      if (text === null) {
        conflicts.push(f.path)
        continue
      }
    }
    changes.push({
      before: current ?? null,
      after: { id: current?.id ?? randomUUID(), path: f.path, folder: false, text },
    })
  }
  for (const d of reported.deletes) {
    const current = byPath.get(d.path)
    if (!current || current.folder) continue
    if (textHash(current.text) !== d.base) {
      conflicts.push(d.path)
      continue
    }
    changes.push({ before: current, after: null })
  }
  return { changes, conflicts, refresh, invalid }
}

// What the workspace must write or delete after project changes are committed.
export function pushFor(changes: Change[]) {
  const files = new Map<string, string>()
  const deletes = new Set<string>()
  for (const { before, after } of changes) {
    if (before && !before.folder && (!after || after.path !== before.path)) deletes.add(before.path)
    if (after && !after.folder) {
      files.set(after.path, after.text)
      deletes.delete(after.path)
    }
  }
  return { files: [...files].map(([path, text]) => ({ path, text })), deletes: [...deletes] }
}

export function preferredPort(sources: Pick<Source, 'path' | 'text' | 'folder'>[], ports: number[]) {
  const config = sources.find((s) => s.path === 'rally.json' && !s.folder)
  try {
    const port = Number(config && JSON.parse(config.text).port)
    if (Number.isInteger(port) && port > 0 && port < 65536) return port
  } catch {}
  return ports[0]
}
