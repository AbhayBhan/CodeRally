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

// The file a relative import leads to, if there is one.
function importTarget(from: string, name: string, has: (path: string) => boolean) {
  const target = posix.join(posix.dirname(from), name)
  // TypeScript sources may be imported by the name of their compiled file.
  const stem = target.replace(/\.[cm]?jsx?$/, '')
  return [target, ...sourceEnds.map((end) => target + end), stem + '.ts', stem + '.tsx'].find(has)
}
const sourceEnds = ['.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts', '/index.jsx', '/index.js']
const relativeImports = /(?:\bfrom|\bimport|\bimport\s*\(|url\()\s*['"]?(\.{1,2}\/[^'")\s]+)/g

// The project files that a file's relative imports lead to.
export function importedFiles(sources: Source[], path: string) {
  const files = new Set(sources.filter((f) => !f.folder).map((f) => f.path))
  const text = sources.find((f) => f.path === path && !f.folder)?.text ?? ''
  return [...text.matchAll(relativeImports)].flatMap(
    ([, name]) => importTarget(path, name, (p) => files.has(p)) ?? [],
  )
}

// The paths in created that the page never loads, because no import leads to them from the entry.
export function unconnected(sources: Source[], created: string[]) {
  const files = new Set(sources.filter((f) => !f.folder).map((f) => f.path))
  const reached = new Set<string>()
  const queue = [entry]
  for (let path = queue.pop(); path; path = queue.pop()) {
    if (reached.has(path) || !files.has(path)) continue
    reached.add(path)
    queue.push(...importedFiles(sources, path))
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

// How each check names an import it cannot find: TypeScript, Vite and esbuild, and the compiler for
// instant projects, whose diagnostic holds the importing file.
const missingImports = [
  /^(?<from>\S+?)\(\d+,\d+\): error TS\d+: Cannot find module '(?<name>(?:\.|src\/|@\/)[^']+)'/gm,
  /Could not resolve "(?<name>\.[^"]+)" (?:from|in) "(?<from>[^"]+)"/g,
  /Failed to resolve import "(?<name>\.[^"]+)" from "(?<from>[^"]+)"/g,
  /Cannot import (?<name>\.\S+)\. Use a relative file/g,
]

// Models often miscount the folders in a relative import and then cannot see it. Say which path is
// right when the project has the file.
export function importHint(error: Diagnostic, sources: Source[]) {
  const files = sources.filter((f) => !f.folder).map((f) => f.path)
  const hints = new Set<string>()
  for (const pattern of missingImports)
    for (const { groups } of error.message.matchAll(pattern)) {
      const name = groups!.name
      const named = groups!.from ?? error.path ?? ''
      // Some tools print the full path in the container.
      const from = files.find((f) => f === named) ?? files.find((f) => named.endsWith('/' + f))
      const relative = name.startsWith('.')
      if (!from || (relative && importTarget(from, name, (p) => files.includes(p)))) continue
      const looked = relative ? posix.join(posix.dirname(from), name) : name
      const ending = /\.(?:[cm]?[jt]sx?|css|json|svg|txt)$/.exec(name)?.[0] ?? ''
      const code = !ending || /[jt]sx?$/.test(ending)
      const plain = (path: string) =>
        code ? path.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '') : path
      const stem = posix.basename(plain(looked)).toLowerCase()
      const same = files.filter(
        (f) =>
          f !== from &&
          (!code || /\.[cm]?[jt]sx?$/.test(f)) &&
          posix.basename(plain(f)).toLowerCase() === stem,
      )
      const written = same.slice(0, 3).map((f) => {
        const path = posix.relative(posix.dirname(from), plain(f)) + (code ? ending : '')
        return `'${path.startsWith('.') ? path : './' + path}'`
      })
      hints.add(
        written.length
          ? `In ${from}, change the import '${name}' to ${written.join(' or ')}. ${
              relative
                ? `'${name}' means ${looked}, which does not exist`
                : 'Imports of project files are relative to the importing file'
            }; the file is ${same.slice(0, 3).join(' or ')}.`
          : `In ${from}, the import '${name}' means ${looked}, and no project file has that name. Create it or import the file that has what you need.`,
      )
    }
  return hints.size ? [...hints].slice(0, 5).join('\n') : undefined
}

// The errors in a failed check, grouped so that the same trouble is recognized after a fix that moves
// or rewords it: type errors by file and code, anything else by its text without positions and times.
export function errorGroups(errors: Diagnostic[]) {
  const groups = new Map<string, { count: number; text: string }>()
  const add = (key: string, text: string) => {
    const group = groups.get(key)
    if (group) group.count++
    else groups.set(key, { count: 1, text: text.slice(0, 240) })
  }
  for (const error of errors) {
    const typed = [...error.message.matchAll(/^(\S+?)\(\d+,\d+\): error (TS\d+): (.+)$/gm)]
    for (const [, path, code, text] of typed) add(path + ' ' + code, `${path}: ${text.trim()}`)
    if (typed.length) continue
    const text = (error.path ? error.path + ': ' : '') + firstError({ message: error.message })
    add(text.replace(/:\d+(?::\d+)?\b/g, '').replace(/\b\d+(?:\.\d+)?\s?m?s\b/g, ''), text)
  }
  return groups
}
