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

// Whether a request asks for several things: a list of them, or a few sentences. Pasted code and error
// output do not count.
export function severalParts(request: string) {
  const text = request.replace(/```[\s\S]*?(?:```|$)/g, ' ')
  const listed = text.match(/^[ \t]*(?:\d{1,2}[.)]|[-*•])[ \t]+\S/gm)?.length ?? 0
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((s) => /[.!?]$/.test(s.trim()) && s.trim().split(/\s+/).length >= 3)
  return listed >= 2 || sentences.length >= 4
}

// Whether a request reports that something does not work, so that its cause has to be found first.
export function reportsProblem(request: string) {
  return /\b(?:bugs?|broken|breaks|wrong(?:ly)?|incorrect(?:ly)?|crash(?:es|ed|ing)?|failing|fails to|(?:gets?|getting|got|gives?|throws?|sees?|seeing) (?:\w+ ){0,3}errors?|glitch(?:es)?|not working|stopped working|no longer (?:\w+ )?work\w*|(?:does|do|is|are|did|was|can)(?:n['’]t| not) (?:\w+ )?(?:work|show|load|appear|open|sav|updat|chang|start|mov|clos|count|match|respond|there|right|correct)\w*|fix (?:it|this|that|them))\b/i.test(
    request,
  )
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
export function importTarget(from: string, name: string, has: (path: string) => boolean) {
  const target = posix.join(posix.dirname(from), name)
  // TypeScript sources may be imported by the name of their compiled file.
  const stem = target.replace(/\.[cm]?jsx?$/, '')
  return [target, ...sourceEnds.map((end) => target + end), stem + '.ts', stem + '.tsx'].find(has)
}
// main.ts comes before main.tsx, as in TypeScript and Vite.
const sourceEnds = ['.ts', '.tsx', '.jsx', '.js', '/index.tsx', '/index.ts', '/index.jsx', '/index.js']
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

// A library that a module only declares, as in `declare const THREE: any`. Types and builds accept it, and
// the page stops with a ReferenceError.
export function declaredGlobals({ path, text }: Source, sources: Source[]): Diagnostic[] {
  if (!/\.[jt]sx?$/.test(path) || path.endsWith('.d.ts')) return []
  return text.split('\n').flatMap((code, i) => {
    const name = /^\s*declare\s+(?:const|let|var)\s+(\w+)\s*:\s*any\b/.exec(code)?.[1]
    const imported =
      name && new RegExp(`^import\\s+(?:\\*\\s+as\\s+)?${name}\\s+from\\s+['"][^.'"]`, 'm')
    if (!imported || !(name === 'THREE' || sources.some((f) => imported.test(f.text)))) return []
    return [
      {
        path,
        line: i + 1,
        column: 1,
        message: `Missing import: ${name} is only declared here, so it does not exist when the page runs. Import it instead.`,
      },
    ]
  })
}

// The entry file without StrictMode, which starts every effect twice while developing. A game that does
// not remove its first canvas then shows a dead one on top. The built app never starts twice.
export function withoutStrictMode(text: string) {
  if (!/<(?:React\.)?StrictMode>/.test(text)) return
  return text
    .replace(/<(?:React\.)?StrictMode>\s*([^]*?)\s*<\/(?:React\.)?StrictMode>/, '$1')
    .replace(/^import \{\s*StrictMode,?\s*\} from ['"]react['"];?\n/m, '')
    .replace(/(\{[^}]*?)\bStrictMode\b,?\s*([^}]*\} from ['"]react['"])/, '$1$2')
}
export const drawsItself =
  /^(?:three|phaser|pixi\.js|@babylonjs\/core|babylonjs|playcanvas|p5|kaboom|excalibur)(?:@|$)/

// A Three.js renderer that shows nothing, because its canvas never reaches the page or nothing draws.
export function blankCanvas(sources: Source[]) {
  const code = sources.filter((f) => !f.folder && /\.[cm]?[jt]sx?$/.test(f.path))
  const owner = code.find((f) => /new\s+(?:\w+\.)?WebGLRenderer\s*\(/.test(f.text))
  if (!owner) return
  const some = (pattern: RegExp) => code.some((f) => pattern.test(f.text))
  const options = [...owner.text.matchAll(/WebGLRenderer\s*\(([^)]*)\)/g)].map((m) => m[1])
  if (!some(/\bdomElement\b/) && options.every((o) => !/\bcanvas\b/.test(o) && /^\s*(?:\{|$)/.test(o)))
    return {
      path: owner.path,
      problem:
        'creates a WebGLRenderer, but its canvas, renderer.domElement, is never added to the page. Append it to the container element and remove it again in the cleanup.',
    }
  // A composer draws in place of the renderer.
  if (!some(/\.render\s*\(\s*[^\s(),<][^(),]*,/) && !some(/\bEffectComposer\b|\brenderAsync\b/))
    return {
      path: owner.path,
      problem:
        'creates a WebGLRenderer, but nothing ever calls renderer.render(scene, camera). Call it at the end of every frame of the animation loop, after the updates, and make sure that the loop starts.',
    }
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
  /^TS\d+: Cannot find module '(?<name>(?:\.|src\/|@\/)[^']+)'/gm,
  /Could not resolve "(?<name>\.[^"]+)" (?:from|in) "(?<from>[^"]+)"/g,
  /Failed to resolve import "(?<name>\.[^"]+)" from "(?<from>[^"]+)"/g,
  /Cannot import (?<name>\.\S+)\. Use a relative file/g,
]

// TypeScript's syntax errors. While there is one, it reports no type errors at all.
export const syntaxError = /^TS1(?:0\d\d|1[0-7]\d|18[0-5]):|^TS170(?:02|08|14):/

// JSX in a .ts file fails with syntax errors that no edit can fix, because the name is wrong. Models
// write it often. Text in strings and comments may look like JSX, so it is left out.
export function jsxPath(path: string, text: string) {
  if (!/\.[jt]s$/.test(path) || /\.d\.ts$/.test(path)) return path
  const code = text.replace(
    /\/\*[^]*?\*\/|`(?:\\[^]|[^`\\])*`|(["'])(?:\\.|(?!\1)[^\\\n])*\1|\/\/[^\n]*/g,
    '""',
  )
  return /<\/(?:[A-Za-z][\w.]*)?>|<[A-Z][\w.]*(?:\s[^<>;]*)?\/>/.test(code) ? path + 'x' : path
}

// Models often miscount the folders in a relative import and then cannot see it. Say which path is
// right when the project has the file.
export function wrongImports(error: Diagnostic, sources: Source[]) {
  const files = sources.filter((f) => !f.folder).map((f) => f.path)
  const found: { from: string; name: string; looked: string; same: string[]; paths: string[] }[] = []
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
      const paths = same.map((f) => {
        const path = posix.relative(posix.dirname(from), plain(f)) + (code ? ending : '')
        return path.startsWith('.') ? path : './' + path
      })
      found.push({ from, name, looked, same, paths })
    }
  return found
}
export function importHint(error: Diagnostic, sources: Source[]) {
  const hints = new Set<string>()
  for (const { from, name, looked, same, paths } of wrongImports(error, sources))
    hints.add(
      paths.length
        ? `In ${from}, change the import '${name}' to ${paths
            .slice(0, 3)
            .map((p) => `'${p}'`)
            .join(' or ')}. ${
            name.startsWith('.')
              ? `'${name}' means ${looked}, which does not exist`
              : 'Imports of project files are relative to the importing file'
          }; the file is ${same.slice(0, 3).join(' or ')}.`
        : `In ${from}, the import '${name}' means ${looked}, and no project file has that name. Create it or import the file that has what you need.`,
    )
  return hints.size ? [...hints].slice(0, 5).join('\n') : undefined
}

const hook =
  /(?<![\w$])use(?:State|Ref|(?:Layout|Insertion)?Effect|Memo|Callback|Reducer|Context|Id|Transition|DeferredValue|ImperativeHandle|SyncExternalStore)(?![\w$])/y
// A React hook called inside the function given to another hook. It passes every type check and then
// the whole page fails, so it counts as an error of the check.
export function nestedHooks({ path, text }: Source): Diagnostic[] {
  if (!/\.[jt]sx?$/.test(path) || !/\buse(?:Effect|LayoutEffect|Memo|Callback)\b/.test(text)) return []
  const found: Diagnostic[] = []
  // Open brackets, with the hook whose call opened them.
  const open: { close: string; hook?: string }[] = []
  let called: string | undefined
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const end = text.indexOf(text[i + 1] === '/' ? '\n' : '*/', i + 2)
      if (end < 0) break
      i = end
    } else if (char === '"' || char === "'" || char === '`') {
      for (i++; i < text.length && text[i] !== char && (char === '`' || text[i] !== '\n'); i++)
        if (text[i] === '\\') i++
    } else if ('([{'.includes(char)) {
      open.push({
        close: char === '(' ? ')' : char === '[' ? ']' : '}',
        hook: char === '(' ? called : undefined,
      })
      called = undefined
    } else if (')]}'.includes(char)) {
      // Text this simple reading does not follow. Better to say nothing than to be wrong.
      if (open.pop()?.close !== char) return []
    } else if (char === 'u') {
      hook.lastIndex = i
      const name = hook.exec(text)?.[0]
      if (!name) continue
      i += name.length - 1
      const next = /^\s*(<|\()/.exec(text.slice(i + 1, i + 40))
      if (!next) continue
      called = name
      const outer = open.findLast((o) => o.hook)?.hook
      const line = text.slice(0, i).split('\n')
      if (outer)
        found.push({
          path,
          line: line.length,
          column: line.at(-1)!.length - name.length + 2,
          message: `Invalid hook call: ${name} is called inside ${outer}, which breaks the whole page at run time. Call hooks only at the top level of a component. Here, ${
            /Memo|Callback/.test(name)
              ? 'use the plain value or function without ' + name
              : 'move the call out to the component'
          }.`,
        })
    }
  }
  return open.length ? [] : found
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
    const code = error.path && /^(TS\d+): (.+)/.exec(error.message)
    if (code) {
      add(error.path + ' ' + code[1], `${error.path}: ${code[2].trim()}`)
      continue
    }
    const typed = [...error.message.matchAll(/^(\S+?)\(\d+,\d+\): error (TS\d+): (.+)$/gm)]
    for (const [, path, code, text] of typed) add(path + ' ' + code, `${path}: ${text.trim()}`)
    if (typed.length) continue
    const text = (error.path ? error.path + ': ' : '') + firstError({ message: error.message })
    add(text.replace(/:\d+(?::\d+)?\b/g, '').replace(/\b\d+(?:\.\d+)?\s?m?s\b/g, ''), text)
  }
  return groups
}
