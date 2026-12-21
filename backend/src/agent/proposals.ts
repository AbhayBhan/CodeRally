import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { path, validateTree, ensure, type Source, type Post, type Change } from '@rally/shared'
const proposal = z.object({ files: z.array(z.object({ path, text: z.string().nullable() })).max(24) })
export function changesFor(raw: string, base: Source[], post: Pick<Post, 'files'>) {
  const { files } = proposal.parse(JSON.parse(raw))
  const seen = new Set<string>(),
    changes: Change[] = []
  for (const f of files) {
    ensure(!seen.has(f.path), 'Duplicate proposed path')
    seen.add(f.path)
    const before = base.find((b) => b.path === f.path) ?? null
    ensure(
      !before || (post.files.includes(f.path) && !before.folder),
      'AI targeted a file outside the selection. Include it and retry.',
    )
    if (f.text !== null) f.text = f.text.replace(/\r\n?/g, '\n')
    if ((before?.text ?? null) === f.text) continue
    changes.push({
      before,
      after:
        f.text === null
          ? null
          : { id: before?.id ?? randomUUID(), folder: false, path: f.path, text: f.text },
    })
  }
  validateTree([
    ...base.filter((f) => !changes.some((c) => c.before?.id === f.id)),
    ...changes.flatMap((c) => (c.after ? [c.after] : [])),
  ])
  return changes
}
