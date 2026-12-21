import { useState } from 'react'
import {
  FilePlus2,
  FolderPlus,
  Folder,
  FolderOpen,
  FileCode2,
  Search,
  ChevronRight,
  Trash2,
  PenLine,
  FolderTree,
} from 'lucide-react'
import type { Item } from '@rally/shared'
import type { Ask } from '../ui/AskDialog'
import { Icon } from '../ui/Icon'
import { color } from '../../utils/colors'
import { useLive, type Live } from '../../services/live'
export function Explorer({
  live,
  active,
  open,
  ask,
  write,
  searching,
  search,
}: {
  live: Live
  active?: string
  open: (id: string, line?: number) => void
  ask: (a: Ask) => void
  write: boolean
  searching: boolean
  search: (v: boolean) => void
}) {
  const { project: p, people, peer } = useLive(live)
  const [collapsed, set] = useState<string[]>([]),
    [query, find] = useState(''),
    [folder, choose] = useState('')
  const items = p!.items.slice()
  for (const f of p!.items) {
    const parts = f.path.split('/')
    parts.pop()
    while (parts.length) {
      const path = parts.join('/')
      if (!items.some((i) => i.path === path)) items.push({ path, id: path, folder: true })
      parts.pop()
    }
  }
  function add(isFolder: boolean) {
    ask({
      title: isFolder ? 'New folder' : 'New file',
      initial: folder ? folder + '/' : '',
      description: 'Enter a project-relative path.',
      confirm: 'Create',
      submit: async (path) => {
        const result = await live.act({ type: 'create', folder: isFolder, path })
        if (!result) return false
        set((c) => c.filter((s) => !path.startsWith(s + '/')))
        if (!isFolder) open(result.id!)
      },
    })
  }
  function render(dir = '', depth = 0): React.ReactNode {
    return items
      .filter((i) => i.path.split('/').slice(0, -1).join('/') === dir)
      .sort((a, b) => Number(b.folder) - Number(a.folder) || a.path.localeCompare(b.path))
      .map((f: Item) => {
        const shut = collapsed.includes(f.path)
        const Glyph = f.folder ? (shut ? Folder : FolderOpen) : FileCode2
        const real = p!.items.some((i) => i.id === f.id)
        return (
          <div key={f.id}>
            <div
              style={{ paddingLeft: depth * 13 + 4 }}
              className={
                'tree row ' + (active === f.id || (f.folder && folder === f.path) ? 'chosen' : '')
              }
            >
              <button
                className="grow"
                aria-expanded={f.folder ? !shut : undefined}
                onClick={() => {
                  if (f.folder) {
                    set(shut ? collapsed.filter((c) => c !== f.path) : [...collapsed, f.path])
                    choose(shut ? f.path : '')
                  } else {
                    choose(dir)
                    open(f.id)
                  }
                }}
              >
                {f.folder ? (
                  <ChevronRight className={shut ? '' : 'down'} />
                ) : (
                  <span className="indent" />
                )}
                <Glyph />
                <span className="truncate">{f.path.split('/').at(-1)}</span>
              </button>
              {people
                // Each other person once, not each of their tabs; never yourself.
                .filter(
                  (w, i, all) =>
                    w.file === f.id &&
                    w.peer !== peer &&
                    w.user !== live.user.id &&
                    all.findIndex((o) => o.file === f.id && o.user === w.user) === i,
                )
                .map((w) => {
                  const m = p!.members.find((m) => m.id === w.user)
                  return (
                    m && (
                      <span className="pin" key={w.peer} style={color(m.color)} aria-label={m.name}>
                        {m.name[0]}
                      </span>
                    )
                  )
                })}
              {write && real && (
                <div className="actions">
                  <Icon
                    label="Rename or move"
                    onClick={() =>
                      ask({
                        title: 'Rename or move',
                        initial: f.path,
                        submit: async (path) => !!(await live.act({ type: 'move', id: f.id, path })),
                      })
                    }
                  >
                    <PenLine />
                  </Icon>
                  <Icon
                    label="Delete"
                    onClick={() =>
                      ask({
                        title: 'Delete ' + f.path + '?',
                        description: f.folder
                          ? 'This includes all nested files.'
                          : 'You can restore this change from history.',
                        confirm: 'Delete',
                        submit: async () => !!(await live.act({ type: 'delete', id: f.id })),
                      })
                    }
                  >
                    <Trash2 />
                  </Icon>
                </div>
              )}
            </div>
            {f.folder && !shut && render(f.path, depth + 1)}
          </div>
        )
      })
  }
  const hits: { id: string; path: string; line: number; text: string }[] = []
  if (searching && query)
    for (const f of items.filter((i) => !i.folder)) {
      const lines = live.text(f.id).split('\n')
      for (let i = 0; i < lines.length && hits.length < 150; i++)
        if (lines[i].toLowerCase().includes(query.toLowerCase()))
          hits.push({ id: f.id, path: f.path, line: i + 1, text: lines[i] })
    }
  return (
    <section className="island panel explorer">
      <div className="bar">
        <strong>{searching ? 'Search' : 'Explorer'}</strong>
        <span className="grow" />
        {write && !searching && (
          <>
            <Icon label="New file" onClick={() => add(false)}>
              <FilePlus2 />
            </Icon>
            <Icon label="New folder" onClick={() => add(true)}>
              <FolderPlus />
            </Icon>
          </>
        )}
        <Icon label={searching ? 'Show files' : 'Search project'} onClick={() => search(!searching)}>
          {searching ? <FolderTree /> : <Search />}
        </Icon>
      </div>
      <div className="scroll">
        {searching ? (
          <>
            <input
              autoFocus
              aria-label="Search project"
              placeholder="Find in files…"
              value={query}
              onChange={(e) => find(e.target.value)}
            />
            {query && (
              <p>
                {hits.length} matches {hits.length === 150 ? '(first 150)' : ''}
              </p>
            )}
            {hits.map((h) => (
              <button className="hit" key={h.id + h.line} onClick={() => open(h.id, h.line)}>
                <small>
                  {h.path} · {h.line}
                </small>
                <span className="truncate">{h.text}</span>
              </button>
            ))}
          </>
        ) : items.length ? (
          render()
        ) : (
          <div className="empty">
            {write ? <button onClick={() => add(false)}>Create file</button> : 'No files'}
          </div>
        )}
      </div>
    </section>
  )
}
