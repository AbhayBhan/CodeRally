import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'

// Keep these rules in step with packages/shared (path rules, limit.fileBytes and workspaceIgnore).
export const root = process.env.RALLY_WORKSPACE ?? '/home/node/workspace'
export const stateDir = process.env.RALLY_STATE ?? '/home/node/.rally'
const stateFile = join(stateDir, 'sync.json')
const MAX_FILE = 1_000_000
const MAX_SCAN = 3000
const BATCH_FILES = 200
const BATCH_BYTES = 3_000_000
const IGNORED = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.output',
  '.cache',
  '.vite',
  'coverage',
  '.npm',
  '.turbo',
  '.parcel-cache',
  '.DS_Store',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  'target',
  '.rally',
])
const segment = /^[\w.@+\-[\]()~,=!][\w .@+\-[\]()~,=!]*$/
const decoder = new TextDecoder('utf-8', { fatal: true })

export const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export function valid(path: string) {
  return (
    path.length > 0 &&
    path.length <= 180 &&
    path
      .split('/')
      .every(
        (s) =>
          segment.test(s) &&
          s !== '.' &&
          s !== '..' &&
          s !== 'node_modules' &&
          s !== '.git' &&
          s.trim() === s,
      )
  )
}
// Secrets in .env files and generated folders stay in the workspace and never enter shared source.
export function ignored(path: string, extra: string[] = []) {
  return (
    path
      .split('/')
      .some(
        (p) =>
          IGNORED.has(p) || (/^\.env(\..+)?$/.test(p) && p !== '.env.example') || p.endsWith('.log'),
      ) || extra.some((e) => path === e || path.startsWith(e.replace(/\/$/, '') + '/'))
  )
}

export type Changes = {
  files: { path: string; text: string; base: string | null }[]
  deletes: { path: string; base: string }[]
}
// known: the shared version of every tracked path, as last written by or accepted from the server.
// pending: what was reported and not yet answered, so a change is reported once.
const known = new Map<string, string>()
const pending = new Map<string, string>()
const seen = new Map<string, { mtime: number; size: number; hash: string | null }>()
const skipped = new Set<string>()
let synced = false

export const isSynced = () => synced

export async function load() {
  try {
    const saved = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { known?: [string, string][] }
    for (const [path, h] of saved.known ?? []) if (valid(path)) known.set(path, h)
  } catch {}
}
async function save() {
  await fs.mkdir(stateDir, { recursive: true })
  const tmp = stateFile + '.tmp'
  await fs.writeFile(tmp, JSON.stringify({ known: [...known] }))
  await fs.rename(tmp, stateFile)
}

async function write(path: string, text: string) {
  const file = join(root, path)
  await fs.mkdir(dirname(file), { recursive: true })
  let current: string | undefined
  try {
    const stat = await fs.lstat(file)
    if (stat.isDirectory()) throw Error('A folder occupies ' + path)
    if (stat.isSymbolicLink()) await fs.rm(file)
    else current = await fs.readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  if (current !== text) {
    await fs.writeFile(file, text)
    if (dependencyFiles.has(path)) dependenciesChanged = true
  }
  known.set(path, hash(text))
  pending.delete(path)
  skipped.delete(path)
}
async function remove(path: string) {
  const file = join(root, path)
  try {
    const stat = await fs.lstat(file)
    if (!stat.isDirectory()) {
      await fs.rm(file, { force: true })
      if (dependencyFiles.has(path)) dependenciesChanged = true
    }
  } catch {}
  known.delete(path)
  pending.delete(path)
  // Remove folders the deletion left empty, up to the workspace root.
  for (let dir = dirname(path); dir !== '.' && dir !== ''; dir = dirname(dir))
    try {
      await fs.rmdir(join(root, dir))
    } catch {
      break
    }
}

// The server is the source of truth for tracked files. A full sync also deletes tracked files
// that were removed while the workspace was stopped, and enables change reporting.
const dependencyFiles = new Set(['package.json', 'package-lock.json'])
let dependenciesChanged = false
export async function apply(input: {
  full?: boolean
  files: { path: string; text: string }[]
  deletes: string[]
}) {
  for (const f of input.files)
    if (!valid(f.path) || typeof f.text !== 'string') throw Error('Invalid file ' + f.path)
  for (const p of input.deletes) if (!valid(p)) throw Error('Invalid path ' + p)
  await fs.mkdir(root, { recursive: true })
  const errors: string[] = []
  if (input.full) {
    const next = new Set(input.files.map((f) => f.path))
    for (const path of [...known.keys()]) if (!next.has(path)) await remove(path)
    pending.clear()
  }
  for (const f of input.files)
    try {
      await write(f.path, f.text)
    } catch (e) {
      errors.push((e as Error).message)
    }
  for (const p of input.deletes) await remove(p)
  if (input.full) synced = true
  await save()
  const dependencies = dependenciesChanged
  dependenciesChanged = false
  return { errors, dependencies }
}

export async function walk(extra: string[], base = root) {
  const found = new Map<string, { mtime: number; size: number }>()
  const stack = ['']
  let truncated = false
  while (stack.length) {
    const dir = stack.pop()!
    let entries
    try {
      entries = await fs.readdir(join(base, dir), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const path = dir ? dir + '/' + entry.name : entry.name
      if (ignored(path, extra) || entry.isSymbolicLink()) continue
      if (entry.isDirectory()) stack.push(path)
      else if (entry.isFile()) {
        if (found.size >= MAX_SCAN) {
          truncated = true
          continue
        }
        try {
          const st = await fs.stat(join(base, path))
          found.set(path, { mtime: st.mtimeMs, size: st.size })
        } catch {}
      }
    }
  }
  return { found, truncated }
}
export async function read(path: string, base = root) {
  try {
    const buffer = await fs.readFile(join(base, path))
    if (buffer.length > MAX_FILE || buffer.includes(0)) return null
    return decoder.decode(buffer).replace(/\r\n?/g, '\n')
  } catch {
    return null
  }
}

// Report text files that differ from the shared version. Binary, oversized or invalid paths
// are reported once as skipped and stay only in the workspace.
export async function scan(
  extra: string[],
): Promise<(Changes & { skipped: string[]; truncated: boolean }) | null> {
  if (!synced) return null
  const { found, truncated } = await walk(extra)
  const files: Changes['files'] = []
  const deletes: Changes['deletes'] = []
  const newlySkipped: string[] = []
  let bytes = 0
  for (const [path, st] of found) {
    if (files.length >= BATCH_FILES || bytes >= BATCH_BYTES) break
    let entry = seen.get(path)
    let text: string | null | undefined
    if (!entry || entry.mtime !== st.mtime || entry.size !== st.size) {
      text = valid(path) ? await read(path) : null
      entry = { mtime: st.mtime, size: st.size, hash: text === null ? null : hash(text) }
      seen.set(path, entry)
    }
    if (entry.hash === null) {
      if (!skipped.has(path)) {
        skipped.add(path)
        newlySkipped.push(path)
      }
      continue
    }
    if (entry.hash === known.get(path) || entry.hash === pending.get(path)) continue
    text ??= await read(path)
    if (text === null) continue
    files.push({ path, text, base: known.get(path) ?? null })
    pending.set(path, entry.hash)
    bytes += text.length
  }
  for (const [path, base] of known)
    if (!found.has(path) && !ignored(path, extra) && pending.get(path) !== 'deleted' && !truncated) {
      deletes.push({ path, base })
      pending.set(path, 'deleted')
    }
  for (const path of seen.keys()) if (!found.has(path)) seen.delete(path)
  return files.length || deletes.length || newlySkipped.length
    ? { files, deletes, skipped: newlySkipped, truncated }
    : null
}

export async function readText(path: string, base = root) {
  try {
    return await fs.readFile(join(base, path), 'utf8')
  } catch {
    return undefined
  }
}
