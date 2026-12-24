import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ensure, path, edits, lineChanges, Problem, type Change, type Source } from '@rally/shared'
import { materialize } from './tree.ts'
import { jsxPath } from './heuristics.ts'
import { withDependency } from './packages.ts'
import { joined, lockfile, type Range } from './view.ts'

const read = [
  z.strictObject({ tool: z.enum(['list_files']) }),
  z.strictObject({ tool: z.enum(['read_file']), path: z.string(), start: z.int(), end: z.int() }),
  z.strictObject({ tool: z.enum(['search_files']), query: z.string() }),
  // Workspace projects only. The server returns the app's status, console and browser errors.
  z.strictObject({ tool: z.enum(['read_logs']) }),
] as const
const mutations = [
  z.strictObject({ tool: z.enum(['create_file', 'write_file']), path: z.string(), text: z.string() }),
  z.strictObject({ tool: z.enum(['edit_file']), path: z.string(), match: z.string(), text: z.string() }),
  z.strictObject({ tool: z.enum(['delete_file']), path: z.string() }),
  // Workspace projects only. The server pins the current published version in package.json.
  z.strictObject({ tool: z.enum(['add_package']), name: z.string() }),
  // Workspace projects only. Runs in a private copy that contains the draft.
  z.strictObject({ tool: z.enum(['run_command']), command: z.string() }),
] as const
const all = z.union([...read, ...mutations, z.strictObject({ tool: z.enum(['get_diff', 'compile']) })])
export type Tool = z.infer<typeof all>
// The most text one read_file call returns. A longer file is read in line ranges.
const readChars = 40_000

// An operation that could not be done on its own. The rest of its batch still stands, and only this
// one has to be sent again.
export class Skipped extends Problem {}

// Text that stands for code the model left out, such as "// ... rest of the file". In a file it would
// replace real code.
const omission =
  /^\s*(?:\/\/|\/\*|\{\s*\/\*|#|<!--)?\s*(?:\.{3}|…)\s*(?:\(?(?:the\s+)?(?:rest|existing|remaining|previous|other|same|unchanged|omitted|keep|more)\b.*)?(?:\*\/\s*\}?|-->)?\s*$|^\s*(?:\/\/|\/\*|\{\s*\/\*|#|<!--)\s*\(?(?:(?:the\s+)?rest of (?:the |this )?(?:file|code|component|class|function|styles)\b|(?:existing|remaining|previous|other) (?:code|methods|functions|styles|imports|content)\b.*(?:here|unchanged|as before|remains?|stays?|same)|(?:code|content) omitted\b|unchanged code\b).*$|^\s*\[(?:omitted|unchanged|truncated)\]\s*$/i
export function placeholder(text: string, current = '') {
  const existing = new Set(current.split('\n').map((line) => line.trim()))
  return text
    .split('\n')
    .find((line) => omission.test(line) && !existing.has(line.trim()))
    ?.trim()
}
export function stepSchema(plan: boolean, final = false, retryEdit = false, act = false) {
  const kinds: ('continue' | 'ask' | 'answer' | 'plan' | 'finish')[] = []
  if (!final) kinds.push('continue')
  kinds.push('ask')
  if (!retryEdit) kinds.push('answer')
  if (plan) kinds.push('plan')
  else kinds.push('finish')
  return z.strictObject({
    kind: z.enum(kinds),
    tools: z.array(plan ? z.union(read) : final || act ? z.union(mutations) : all),
    message: z.string(),
    suggestion: z.string(),
    // What is left to do after this step. Empty edits the last step of the work.
    next: z.string().default(''),
  })
}

export class Draft {
  private original: Map<string, Source>
  private draft: Map<string, Source>
  private editableIds: Set<string>
  private inspected = new Set<string>()
  private complete = new Set<string>()
  version = 0
  constructor(base: Source[], ids: string[]) {
    this.original = new Map(base.map((f) => [f.path, f]))
    this.draft = new Map(this.original)
    this.editableIds = new Set(ids)
  }
  // Records are immutable. Copy indexes and file inspection state for batch rollback.
  fork() {
    const copy = new Draft([...this.original.values()], [...this.editableIds])
    copy.draft = new Map(this.draft)
    copy.inspected = new Set(this.inspected)
    copy.complete = new Set(this.complete)
    copy.version = this.version
    return copy
  }
  get sources() {
    return [...this.draft.values()]
  }
  // What the current step shows the model. Any file it can see or has an outline of may be edited,
  // because an edit has to match the text. Only a file shown whole in this step may be replaced.
  know(whole: string[], outlined: string[] = []) {
    this.complete = new Set(whole)
    for (const name of [...whole, ...outlined]) this.inspected.add(name)
  }
  get paths() {
    return this.sources.filter((f) => !f.folder).map((f) => f.path)
  }
  get readOnlyPaths() {
    return this.sources
      .filter((f) => !f.folder && this.original.has(f.path) && !this.editableIds.has(f.id))
      .map((f) => f.path)
  }
  // Stage the draft of a stopped task, already rebased onto the current files. Files that became
  // read-only are skipped and returned. Restored files count as fully read: draftFiles holds them.
  restore(changes: Change[]) {
    const skipped: string[] = []
    const old = this.draft
    this.draft = new Map(old)
    for (const { before, after } of changes) {
      if (before && !this.editableIds.has(before.id)) {
        skipped.push(before.path)
        continue
      }
      if (before && (!after || before.path !== after.path)) this.draft.delete(before.path)
      if (after) {
        this.draft.set(after.path, { ...after, id: before?.id ?? after.id })
        this.inspected.add(after.path)
        this.complete.add(after.path)
      }
    }
    try {
      materialize(this.sources, [])
    } catch (e) {
      this.draft = old
      throw e
    }
    this.version++
    return skipped
  }
  // A correction by the server to a file this task changed.
  amend(name: string, text: string) {
    this.draft.set(name, { ...this.draft.get(name)!, text })
    this.version++
  }
  // Moves files this task created to the ending their text needs, and updates imports that name it.
  // Returns what moved.
  renameJsx() {
    const moved = this.sources.flatMap((f) => {
      const to = jsxPath(f.path, f.text)
      return to === f.path || f.folder || this.original.has(f.path) || this.draft.has(to)
        ? []
        : [{ from: f.path, to }]
    })
    for (const { from, to } of moved) {
      const file = this.draft.get(from)!
      this.draft.delete(from)
      this.draft.set(to, { ...file, path: to })
      this.inspected.add(to)
      const ending = new RegExp(
        `(from\\s*|import\\s*\\(?\\s*)(["'][^"']*/${from.split('/').at(-1)!.replaceAll('.', '\\.')})(["'])`,
        'g',
      )
      for (const f of this.changes.flatMap((c) => c.after ?? []))
        if (ending.test(f.text))
          this.draft.set(f.path, { ...f, text: f.text.replace(ending, '$1$2x$3') })
    }
    if (moved.length) this.version++
    return moved
  }
  get changes() {
    const changes: Change[] = []
    for (const name of new Set([...this.original.keys(), ...this.draft.keys()])) {
      const before = this.original.get(name) ?? null,
        after = this.draft.get(name) ?? null
      if (before?.text !== after?.text) changes.push({ before, after })
    }
    return changes
  }
  run(t: Tool): unknown {
    if (t.tool === 'list_files') return this.paths
    if (t.tool === 'search_files') {
      ensure(t.query.length > 0 && t.query.length <= 200, 'Search for 1–200 characters.')
      // Each match with the lines around it, so that a search can replace a read.
      const matches: { path: string; lines: string; text: string }[] = []
      let count = 0
      for (const f of this.sources) {
        // Lockfiles are generated and would crowd out source matches. read_file still works.
        if (f.folder || lockfile.test(f.path)) continue
        const lines = f.text.split('\n')
        const hits: Range[] = []
        for (const [i, value] of lines.entries()) {
          if (!value.toLowerCase().includes(t.query.toLowerCase())) continue
          hits.push([i - 1, i + 3])
          if (++count === 15) break
        }
        for (const [start, end] of joined(hits, lines.length))
          matches.push({
            path: f.path,
            lines: start + '-' + end,
            text: lines
              .slice(start - 1, end)
              .map((line) => {
                const at = line.toLowerCase().indexOf(t.query.toLowerCase())
                return line.length > 220 ? line.slice(Math.max(0, at - 70), Math.max(0, at) + 150) : line
              })
              .join('\n'),
          })
        if (count === 15) return matches
      }
      return matches
    }
    if (t.tool === 'get_diff')
      return this.changes.map(({ before, after }) => ({
        path: (before ?? after)!.path,
        kind: !before ? 'created' : !after ? 'deleted' : 'modified',
        edits: edits(before?.text ?? '', after?.text ?? '')
          .slice(0, 4)
          .map((e) => ({ ...e, value: e.value.slice(0, 300) })),
      }))
    ensure(
      t.tool !== 'add_package' && t.tool !== 'run_command' && t.tool !== 'read_logs',
      'The server runs this tool.',
    )
    ensure('path' in t && path.safeParse(t.path).success, 'Invalid project path.')
    const name = t.path,
      current = this.draft.get(name),
      base = this.original.get(name)
    ensure(!current?.folder, 'Path is a folder.')
    if (t.tool === 'read_file') {
      ensure(current, 'File unavailable.')
      const lines = current.text.split('\n'),
        start = t.start || 1,
        end = t.end || lines.length
      ensure(start > 0 && start <= lines.length && end >= start, 'Invalid line range.')
      const part = lines.slice(start - 1, end).join('\n')
      this.inspected.add(name)
      if (part === current.text && part.length <= readChars) this.complete.add(name)
      return {
        start,
        totalLines: lines.length,
        text: part.slice(0, readChars),
        truncated: part.length > readChars,
      }
    }
    // Reading a file never grants write permission, even after a previous tool call.
    ensure(
      !base || this.editableIds.has(base.id),
      'Read-only file. Ask for edit permission only if needed.',
    )
    let text: string | null
    if (t.tool === 'create_file' || t.tool === 'write_file') {
      // Both write a whole file: a new path is created, so the tool name alone never discards a
      // batch. A file that existed before this task is replaced only after it was read in full.
      if (current && base && !this.complete.has(name))
        throw new Skipped(
          'This file exists. Read the entire file before replacing it, or use edit_file.',
        )
      text = t.text
    } else {
      ensure(current, 'File unavailable. Use create_file for a new path.')
      ensure(!base || this.inspected.has(name), 'Read this file before changing it.')
      if (t.tool === 'edit_file') {
        const i = current.text.indexOf(t.match)
        if (t.match && i >= 0 && i === current.text.lastIndexOf(t.match))
          text = current.text.slice(0, i) + t.text + current.text.slice(i + t.match.length)
        else {
          // Models often get indentation or trailing spaces wrong. Accept one unique match of the
          // same lines with surrounding whitespace ignored, keeping the file's own indentation.
          const loose = looseEdit(current.text, t.match, t.text)
          if (loose === undefined) throw new Skipped('Match missing or ambiguous. Reread this file.')
          text = loose
        }
      } else text = null
    }
    text = text?.replace(/\r\n?/g, '\n') ?? null
    const missing = 'text' in t && placeholder(t.text, current?.text)
    if (missing)
      throw new Skipped(
        'This text has a placeholder instead of code: "' +
          missing.slice(0, 100) +
          '". Send the complete text, or change only some lines with edit_file.',
      )
    // Rewriting a file with identical text is harmless. Never let it discard the rest of a batch.
    if (text === (current?.text ?? null))
      return { path: name, unchanged: true, note: 'Identical to the current file. Nothing changed.' }
    const old = this.draft
    this.draft = new Map(old)
    if (text === null) this.draft.delete(name)
    else
      this.draft.set(name, {
        path: name,
        text,
        folder: false,
        id: base?.id ?? current?.id ?? randomUUID(),
      })
    try {
      ensure(this.changes.length <= 24, 'Limit the final draft to 24 changed files.')
      materialize(this.sources, [])
    } catch (e) {
      this.draft = old
      throw e
    }
    this.version++
    if (t.tool === 'write_file' && current && text !== null) {
      const { removed, added } = lineChanges(current.text, text)
      const total = current.text.split('\n').length
      if (total > 60 && removed.length + added.length < total * 0.2)
        return {
          staged: name,
          note: `This rewrite changed ${added.length} of ${total} lines. Use edit_file for small changes: it sends only those lines.`,
        }
    }
    return { staged: name }
  }
  // Files a command created, changed or deleted in the private copy join the draft. Read-only
  // files stay unchanged and are reported, like any other edit permission.
  applyCommand(files: { path: string; text: string }[], deletes: string[]) {
    const changed: string[] = []
    const rejected: string[] = []
    const old = this.draft
    this.draft = new Map(old)
    const writable = (name: string) => {
      const base = this.original.get(name)
      return !base || this.editableIds.has(base.id)
    }
    for (const f of files) {
      const text = f.text.replace(/\r\n?/g, '\n')
      const current = this.draft.get(f.path)
      if (!path.safeParse(f.path).success || current?.folder || !writable(f.path)) {
        rejected.push(f.path)
        continue
      }
      if (current?.text === text) continue
      const id = this.original.get(f.path)?.id ?? current?.id ?? randomUUID()
      this.draft.set(f.path, { path: f.path, text, folder: false, id })
      changed.push(f.path)
    }
    for (const name of deletes) {
      const current = this.draft.get(name)
      if (!current || current.folder) continue
      if (!writable(name)) {
        rejected.push(name)
        continue
      }
      this.draft.delete(name)
      changed.push(name)
    }
    try {
      ensure(
        this.changes.length <= 24,
        'The command changed too many files. Limit the draft to 24 changed files.',
      )
      materialize(this.sources, [])
    } catch (e) {
      this.draft = old
      throw e
    }
    if (changed.length) this.version++
    for (const name of changed) this.complete.delete(name)
    return { changed, rejected }
  }
  // A structured package.json change with a registry version, never one the model wrote.
  addPackage(pkg: string, version: string, dev = false) {
    const name = 'package.json'
    const current = this.draft.get(name),
      base = this.original.get(name)
    ensure(current && !current.folder, 'This project has no package.json.')
    ensure(!base || this.editableIds.has(base.id), 'package.json is read-only. Ask for edit permission.')
    const text = withDependency(current.text, pkg, version, dev)
    const dependency = pkg + '@^' + version
    if (text === current.text) return { staged: name, dependency, unchanged: true }
    const old = this.draft
    this.draft = new Map(old)
    this.draft.set(name, { ...current, text })
    try {
      ensure(this.changes.length <= 24, 'Limit the final draft to 24 changed files.')
      materialize(this.sources, [])
    } catch (e) {
      this.draft = old
      throw e
    }
    this.complete.delete(name)
    this.version++
    return { staged: name, dependency }
  }
}

// Replace the one run of lines that equals match when each line is trimmed. The replacement is
// shifted from match's indentation to the file's. Undefined when there is no single such run.
export function looseEdit(source: string, match: string, replacement: string) {
  const want = match.split('\n')
  while (want.length && !want[0].trim()) want.shift()
  while (want.length && !want.at(-1)!.trim()) want.pop()
  if (!want.length) return undefined
  const lines = source.split('\n')
  const hits: number[] = []
  for (let k = 0; k + want.length <= lines.length; k++)
    if (want.every((w, j) => lines[k + j].trim() === w.trim())) hits.push(k)
  if (hits.length !== 1) return undefined
  const [k] = hits
  const indent = (l: string) => l.slice(0, l.length - l.trimStart().length)
  const from = indent(want[0]),
    to = indent(lines[k])
  const shifted = replacement
    .split('\n')
    .map((l) => (from !== to && l.startsWith(from) ? to + l.slice(from.length) : l))
    .join('\n')
  return [...lines.slice(0, k), shifted, ...lines.slice(k + want.length)].join('\n')
}
