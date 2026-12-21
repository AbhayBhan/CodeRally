import { randomUUID } from 'node:crypto'
import { validateTree, type Source, type Change } from '@rally/shared'

// The commit path also records implicitly created folders for undo.
export function materialize(base: Source[], changes: Change[]) {
  const files = new Map(base.map((f) => [f.id, f]))
  for (const c of changes) {
    if (c.after) files.set(c.after.id, c.after)
    else files.delete(c.before!.id)
  }
  // Materialize intermediate directories so AI-created folders can also be moved.
  const paths = new Set(Array.from(files.values(), (f) => f.path))
  for (const f of [...files.values()]) {
    const parts = f.path.split('/')
    parts.pop()
    while (parts.length) {
      const path = parts.join('/')
      if (!paths.has(path)) {
        const folder = { id: randomUUID(), path, text: '', folder: true }
        files.set(folder.id, folder)
        paths.add(path)
        changes.push({ before: null, after: folder })
      }
      parts.pop()
    }
  }
  validateTree([...files.values()])
  return files
}
