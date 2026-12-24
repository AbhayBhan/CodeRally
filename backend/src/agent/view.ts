import type { Source } from '@rally/shared'
import { estimateTokens } from './budget.ts'

// What one step shows the model of the project. Sending every file with every step is what makes a
// task expensive, so a step gets the text it needs, line-numbered outlines of the rest, and can open
// more with read_file. All text is the current draft, never an older copy.

export type Range = [start: number, end: number]
// lines says which part of a long file this is, such as "40-95 of 240".
export type Shown = { path: string; text: string; lines?: string }
export type Outline = { path: string; lines: number; outline?: string }
export type View = { files: Shown[]; outline: Outline[] }
export function outlined(f: Source): Outline {
  const outline = outlineOf(f.path, f.text)
  return { path: f.path, lines: f.text.split('\n').length, ...(outline ? { outline } : {}) }
}

export const lockfile = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/
const script = /\.[cm]?[jt]sx?$/

// A project this small is always sent whole: one extra read costs more than it saves.
const smallProject = 6000
// Files longer than this are cut to the lines that matter when Rally knows which ones do.
const longFile = 220
// Lines of context around an error, a search match or a requested range.
const around = 30
const longBlock = 80

// A declaration without its body, from the start of a line: parameters and types in full, whatever they
// contain. This is what callers are written against, so a cut signature leads to wrong calls.
export function signatureAt(lines: string[], n: number) {
  const text = lines
    .slice(n, n + 30)
    .join('\n')
    .replace(/\/\*[^]*?\*\/|(?<![:'"])\/\/[^\n]*/g, '')
  let depth = 0
  let closed = false
  // Past the = of a constant, whose function or value follows.
  let value = false
  let end = text.length
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    const before = text.slice(0, i).trimEnd()
    if (char === '"' || char === "'" || char === '`') {
      const close = text.indexOf(char, i + 1)
      if (close < 0) break
      i = close
      continue
    }
    if (depth === 0) {
      // A brace after a finished type opens the body. After : | & or => it is part of the type.
      if (char === '{' && (value || !/(?:[:|&,<(]|=>|\bextends)$/.test(before))) {
        end = i
        break
      }
      if (char === '=' && text[i + 1] === '>') {
        if (value) {
          end = i
          break
        }
        i++
        continue
      }
      if (char === '=' && text[i + 1] !== '=') {
        if (closed || !/^\s*(?:async\s+)?(?:\(|function\b)/.test(text.slice(i + 1))) {
          end = i
          break
        }
        value = true
        continue
      }
      if (char === ',' && !/\b(?:implements|extends|const|let)\b/.test(before)) {
        end = i
        break
      }
      if (char === ';' || (char === '\n' && (closed || !/[=:|&,]$/.test(before)))) {
        // A return type may start on the next line of a formatted signature.
        end = i
        break
      }
    }
    if ('([{'.includes(char)) depth++
    else if (')]}'.includes(char)) {
      if (!depth) {
        end = i
        break
      }
      depth--
      if (!depth && char === ')') closed = true
    }
  }
  return text
    .slice(0, end)
    .replace(/\s+/g, ' ')
    .replace(/([([{]) /g, '$1 ')
    .trim()
}

// A type alias, which may go on over lines that start with | or &.
function alias(lines: string[], n: number) {
  let text = lines[n]
  for (let k = n + 1; k < n + 12 && /^\s*[|&]/.test(lines[k] ?? ''); k++) text += ' ' + lines[k].trim()
  return text.replace(/;$/, '')
}

// What an exported function without a declared type returns, read from its last return and the
// declarations of the names in it.
function returnedBy(lines: string[], n: number) {
  const end = lines.findIndex((l, k) => k > n && /^\}/.test(l))
  const start = lines.findLastIndex((l, k) => k > n && k < end && /^(?: {2}| {4}|\t)return \{/.test(l))
  if (start < 0) return ''
  const body = lines.slice(n + 1, end)
  const typeOf = (name: string) => {
    const at = body.findIndex((l) =>
      new RegExp(`^\\s+(?:async )?(?:function|const|let) ${name.replaceAll('$', '\\$')}\\b`).test(l),
    )
    if (at < 0) return name
    const signature = signatureAt(body, at).replace(/^(?:async )?(?:function|const|let) /, '')
    if (/[(:]/.test(signature)) return signature.replace(/^([\w$]+) = (?:async )?\(/, '$1(')
    const made = /=\s*new ([\w.]+)/.exec(body[at])?.[1]
    return made ? `${name}: ${made}` : name
  }
  const text = lines
    .slice(start, end)
    .join('\n')
    .replace(/^\s*return \{/, '')
    .replace(/\/\/[^\n]*/g, '')
  const items: string[] = []
  let depth = 0
  let item = ''
  for (const char of text) {
    if (depth === 0 && (char === ',' || char === '}')) {
      items.push(item.trim())
      item = ''
      if (char === '}') break
      continue
    }
    if ('{[('.includes(char)) depth++
    if ('}])'.includes(char)) depth--
    item += char
  }
  const shown = items.filter(Boolean).map((text) => {
    if (/^[\w$]+$/.test(text)) return typeOf(text)
    const pair = /^([\w$]+)\s*:\s*([\w$]+)$/.exec(text)
    if (pair) return typeOf(pair[2]).replace(/^[\w$]+/, pair[1])
    // A method or an arrow function written in place.
    const method = signatureAt(['x = ' + text], 0) && signatureAt([text], 0)
    const arrow = /^([\w$]+)\s*:\s*(?:async\s*)?(\([^]*?\)(?:\s*:\s*[^=]+)?)\s*=>/.exec(text)
    if (arrow) return arrow[1] + arrow[2].replace(/\s+/g, ' ')
    return /^(?:async\s+)?[\w$]+\s*\(/.test(text) ? method : (/^\.{0,3}[\w$]+/.exec(text)?.[0] ?? '')
  })
  return shown.length ? ` returns { ${shown.filter(Boolean).join('; ')} }` : ''
}

// The declarations other files can use, with their line numbers: exports, functions, class members
// and the fields of exported types and constants.
export function outlineOf(path: string, text: string, limit = 1800) {
  const lines = text.split('\n')
  const found: string[] = []
  const add = (n: number, line: string) => found.push(n + 1 + ' ' + line.slice(0, 500))
  if (script.test(path)) {
    let block = false
    let indent: string | undefined
    for (const [n, line] of lines.entries()) {
      if (
        /^(?:export\b|(?:async\s+)?function\b|(?:abstract\s+)?class\b|interface\b|enum\b)/.test(line)
      ) {
        if (/^export\s*(?:\*|\{)/.test(line)) add(n, line)
        else if (/^export\s+const\s+[\w$]+\s*=\s*[-"'`\d][^;]{0,60};?$/.test(line))
          add(n, line.replace(/;$/, ''))
        else if (/^(?:export\s+)?type\b/.test(line) && !/\{\s*$/.test(line)) add(n, alias(lines, n))
        else {
          const found = signatureAt(lines, n)
          add(n, found + (/^export\b.*\)$/.test(found) ? returnedBy(lines, n) : ''))
        }
        block =
          /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|enum|type)\b/.test(line) ||
          /^export\s+const\s[^(]*=\s*\{\s*$/.test(line)
        block &&= /\{\s*$/.test(line)
        indent = undefined
        continue
      }
      if (/^[}\])]/.test(line)) block = false
      if (!block || !line.trim()) continue
      indent ??= /^\s+/.exec(line)?.[0]
      if (!indent || !line.startsWith(indent) || /^\s/.test(line.slice(indent.length))) continue
      const member = line.slice(indent.length)
      if (/^(?:private\b|#|\/\/|\/?\*|return\b|if\b|for\b|[}\])])/.test(member)) continue
      if (
        /^(?:(?:public|protected|static|readonly|async|get|set|declare)\s+)*[\w$]+[!?]?\s*(?:[(:=<,]|$)/.test(
          member,
        )
      )
        add(n, '  ' + signatureAt(lines, n))
    }
  } else if (/\.css$/.test(path)) {
    const classes = new Set([...text.matchAll(/\.([a-zA-Z][\w-]*)(?=[^{}]*\{)/g)].map((m) => m[1]))
    if (classes.size) return ('classes: ' + [...classes].join(' ')).slice(0, 700)
  } else if (/\.(?:py|rb|go|rs|php|java|kt|swift|cs)$/.test(path)) {
    for (const [n, line] of lines.entries())
      if (
        /^\s{0,4}(?:pub |public |async |static |export )*(?:def|class|func|fn|function|interface|struct|type)\b/.test(
          line,
        )
      )
        add(n, line.trimEnd())
  }
  let result = ''
  for (const [i, line] of found.entries()) {
    if (result.length + line.length > limit) return result + `… ${found.length - i} more`
    result += line + '\n'
  }
  return result.trimEnd() || undefined
}

const indentOf = (line: string) => line.length - line.trimStart().length

// The largest block of code around a line that is still short, such as its function, or else the lines
// on each side of it.
export function surrounding(lines: string[], line: number): Range {
  const at = Math.min(Math.max(line, 1), lines.length)
  let found: Range | undefined
  let indent = lines[at - 1].trim() ? indentOf(lines[at - 1]) + 1 : Infinity
  for (let start = at; start >= 1 && at - start <= longBlock; start--) {
    const text = lines[start - 1]
    if (!text.trim() || indentOf(text) >= indent) continue
    indent = indentOf(text)
    if (!/[{([]\s*$|=>\s*$/.test(text) || /^\s*[})\]]/.test(text)) continue
    let end = start + 1
    while (
      end <= lines.length &&
      !(lines[end - 1].trim() && indentOf(lines[end - 1]) <= indent && /^\s*[})\]]/.test(lines[end - 1]))
    )
      end++
    if (end - start > longBlock) break
    if (end >= at) found = [start, Math.min(end, lines.length)]
  }
  if (found && found[1] - found[0] >= 6) return found
  const near = found ? 12 : around
  return [Math.max(1, at - near), Math.min(lines.length, at + near)]
}

// Sorts ranges and joins those that touch or nearly touch.
export function joined(ranges: Range[], length: number) {
  const result: Range[] = []
  for (const [start, end] of ranges.toSorted((a, b) => a[0] - b[0])) {
    const last = result.at(-1)
    if (last && start <= last[1] + 6) last[1] = Math.max(last[1], Math.min(end, length))
    else result.push([Math.max(1, start), Math.min(end, length)])
  }
  return result
}

function whole(file: Source): Shown[] {
  return [{ path: file.path, text: file.text }]
}
function parts(file: Source, ranges: Range[]): Shown[] {
  const lines = file.text.split('\n')
  const kept = joined(ranges, lines.length)
  if (kept.reduce((n, [a, b]) => n + b - a + 1, 0) > lines.length * 0.75) return whole(file)
  return kept.map(([start, end]) => ({
    path: file.path,
    text: lines.slice(start - 1, end).join('\n'),
    lines: `${start}-${end} of ${lines.length}`,
  }))
}
const cost = (shown: Shown[]) => shown.reduce((n, s) => n + estimateTokens(s.text) + 20, 0)

// Words of the request that point to a file, weighted by how few files contain them.
const common = new Set(
  'about above add after again all also and app are been before below but can change code could create does done each edit file files fix for from have into just like make more must need never new not now off one only page project should show some src than that the their them then there these they this update use user want when where which will with work would your'.split(
    ' ',
  ),
)
function stems(request: string) {
  const words = request
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .match(/[\p{L}\p{N}]{3,}/gu)
  return [...new Set(words)]
    .filter((w) => !common.has(w))
    .slice(0, 80)
    .map((w) => (w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, '') : w))
}
function relevance(words: string[], files: Source[]) {
  const texts = files.map((f) => ({ path: f.path.toLowerCase(), text: f.text.toLowerCase() }))
  const scores = new Map(files.map((f) => [f.path, 0]))
  const weights = new Map<string, number>()
  for (const word of words) {
    const hits = texts.map((t) => {
      const count = t.text.split(word).length - 1
      return (t.path.includes(word) ? 3 : 0) + (count ? 1 + Math.log2(count) / 2 : 0)
    })
    const spread = hits.filter(Boolean).length
    if (!spread) continue
    weights.set(word, 1 / spread)
    files.forEach((f, i) => scores.set(f.path, scores.get(f.path)! + hits[i] / spread))
  }
  return { scores, weights }
}
// The code around the lines of a long file that match the request best.
function matching(file: Source, weights: Map<string, number>): Range[] {
  const lines = file.text.split('\n')
  const scored = lines.map((line, i) => {
    const text = line.toLowerCase()
    let score = 0
    for (const [word, weight] of weights) if (text.includes(word)) score += weight
    // A declaration says more than a use.
    return {
      line: i + 1,
      score: /^\s*(?:export|function|class|const|[\w$]+\([^)]*\)[^;]*\{)/.test(line)
        ? score * 1.5
        : score,
    }
  })
  const ranges: Range[] = []
  for (const { line, score } of scored.toSorted((a, b) => b.score - a.score)) {
    if (!score || ranges.length === 3) break
    if (!ranges.some(([a, b]) => line >= a && line <= b)) ranges.push(surrounding(lines, line))
  }
  return ranges
}

export type Wanted = {
  // Lines to show by path; true is the whole file. The first entries matter most.
  open: Map<string, Range[] | true>
  // Files the request names, or that it is most likely about.
  focus: string[]
  request: string
  budget: number
  // What the files in open and focus may use together, when that is more than the budget. A task that
  // needs six files at once must see all six: showing five makes the model ask for the sixth, which
  // pushes out another, and so on.
  most?: number
  // Leave out what was not asked for, even in a small project.
  only?: boolean
}

// Choose what to show within the budget: first what the step needs (open), then the files the request
// names, then those most likely to matter. Everything else is outlined.
export function viewOf(
  sources: Source[],
  { open, focus, request, budget, most = budget, only }: Wanted,
): View {
  const files = sources.filter((f) => !f.folder && !lockfile.test(f.path))
  const total = files.reduce((n, f) => n + estimateTokens(f.text) + 20, 0)
  const byPath = new Map(files.map((f) => [f.path, f]))
  const shown = new Map<string, Shown[]>()
  if (total <= smallProject && !only) for (const f of files) shown.set(f.path, whole(f))
  else {
    let room = Math.max(budget, most)
    const add = (path: string, wanted: Range[] | true, must = false) => {
      const file = byPath.get(path)
      if (!file || shown.has(path)) return
      let part = wanted === true ? whole(file) : parts(file, wanted)
      if (must && cost(part) > room && wanted === true) {
        // A file too long to show at once is cut. The model reads on from there.
        const lines = file.text.split('\n')
        const fits = Math.floor((lines.length * room) / Math.max(1, cost(part)))
        if (fits < 40) return
        part = parts(file, [[1, fits]])
      }
      if (cost(part) > room) return
      room -= cost(part)
      shown.set(path, part)
    }
    for (const [path, wanted] of open) add(path, wanted, true)
    for (const path of focus) add(path, true)
    const manifest = byPath.get('package.json')
    if (!only && manifest && estimateTokens(manifest.text) < 800) add('package.json', true)
    // Beyond what was asked for, spend at most half of the space on guesses.
    if (!open.size && !only) {
      room = Math.min(room - (Math.max(budget, most) - budget), Math.floor(budget / 2))
      const { scores, weights } = relevance(stems(request), files)
      const best = Math.max(0, ...scores.values())
      const likely = files
        .filter((f) => best > 0 && scores.get(f.path)! >= best / 2)
        .sort((a, b) => scores.get(b.path)! - scores.get(a.path)!)
      for (const f of likely.slice(0, 4))
        add(f.path, f.text.split('\n').length > longFile ? matching(f, weights) : true)
    }
  }
  // Outlines of the files that are not shown whole. Large projects outline what fits.
  let room = 12_000
  const outline = files
    .filter((f) => !shown.get(f.path)?.some((s) => !s.lines))
    .map((f): Outline => {
      const text = room > 0 ? outlineOf(f.path, f.text, Math.min(room, 1800)) : undefined
      room -= text?.length ?? 0
      return { path: f.path, lines: f.text.split('\n').length, ...(text ? { outline: text } : {}) }
    })
  return { files: [...shown.values()].flat(), outline }
}

// Where the errors are in each file, as lines to show. A long file is cut to the code around them.
export function errorView(
  sources: Source[],
  errors: { path?: string; line?: number; message?: string }[],
  wholeFiles: ReadonlySet<string> = new Set(),
) {
  const open = new Map<string, Range[] | true>()
  const counts = new Map<string, number>()
  for (const { path } of errors) if (path) counts.set(path, (counts.get(path) ?? 0) + 1)
  for (const path of [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)!)) {
    const file = sources.find((f) => f.path === path && !f.folder)
    if (!file) continue
    const lines = file.text.split('\n')
    const at = errors.flatMap((e) => (e.path === path && e.line ? [e.line] : []))
    if (lines.length <= longFile || !at.length || wholeFiles.has(path)) open.set(path, true)
    // The imports explain many errors, such as an unknown name.
    else open.set(path, [[1, 12], ...at.map((line) => surrounding(lines, line))])
  }
  // An error about a type of the project is often fixed where that type is declared.
  for (const { path, line, end } of typesIn(errors, sources)) {
    const ranges = open.get(path)
    if (ranges !== true) open.set(path, [...(ranges ?? []), [line, end]])
  }
  return open
}

// Where the project declares the types that the errors name.
export function typesIn(errors: { message?: string }[], sources: Source[]) {
  const names = new Set(
    errors.flatMap((e) =>
      [...(e.message ?? '').matchAll(/\btypes? '([A-Z]\w*)/g)].map(([, name]) => name),
    ),
  )
  return [...names].slice(0, 8).flatMap((name) => {
    const pattern = new RegExp(`^\\s*(?:export\\s+)?(?:interface|type|class)\\s+${name}\\b`)
    for (const f of sources) {
      if (f.folder || !script.test(f.path) || !f.text.includes(name)) continue
      const lines = f.text.split('\n')
      const at = lines.findIndex((l) => pattern.test(l))
      if (at < 0) continue
      let end = at
      if (!/[;}]\s*$/.test(lines[at]))
        while (end < lines.length - 1 && end - at < 60 && !/^\s*\}/.test(lines[end])) end++
      return [{ name, path: f.path, line: at + 1, end: end + 1 }]
    }
    return []
  })
}

// The message as it is sent: code as plain text, which costs less than JSON inside JSON, then the
// state of the task. The request and what to do next come last.
export function render(input: string) {
  let state: Record<string, unknown>
  try {
    state = JSON.parse(input)
  } catch {
    return input
  }
  const { files, outline, paths, request, staged, correction, outputCorrection, nextStep, ...rest } =
    state as {
      files?: Shown[]
      outline?: Outline[]
      paths?: string[]
      request?: string
      staged?: string[]
      correction?: string
      outputCorrection?: string
      nextStep?: string
    }
  const blocks: string[] = []
  for (const { path, text, lines } of files ?? [])
    blocks.push(`<file path="${path}"${lines ? ` lines="${lines}"` : ''}>\n${text}\n</file>`)
  if (outline?.length)
    blocks.push(
      '<outline>\n' +
        outline
          .map((f) => `${f.path} (${f.lines} lines)${f.outline ? '\n' + f.outline : ''}`)
          .join('\n') +
        '\n</outline>',
    )
  const listed = new Set([...(files ?? []), ...(outline ?? [])].map((f) => f.path))
  const others = (paths ?? []).filter((p) => !listed.has(p))
  if (others.length) blocks.push('<other_paths>\n' + others.join('\n') + '\n</other_paths>')
  // An empty list says nothing and costs tokens on every step.
  const known = Object.entries(rest).filter(([, v]) => !(Array.isArray(v) && !v.length))
  blocks.push('<state>\n' + JSON.stringify(Object.fromEntries(known)) + '\n</state>')
  // What the model reads last is what it acts on, so the request and what is still open come here in
  // plain words. When they were fields in the state, it answered as if the edits had been made.
  if (request) blocks.push('<request>\n' + request + '\n</request>')
  if (staged)
    blocks.push(
      staged.length
        ? 'Files you changed in this task so far: ' + staged.join(', ') + '.'
        : 'You have not changed any file in this task yet.',
    )
  for (const line of [correction, outputCorrection, nextStep]) if (line) blocks.push(line)
  return blocks.join('\n')
}
