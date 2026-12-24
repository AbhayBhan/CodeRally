import { posix } from 'node:path'
import type { Diagnostic, Source } from '@rally/shared'
import { calledAt, declaredAt } from './declarations.ts'
import { importTarget, wrongImports } from './heuristics.ts'

// Fixes the server makes without the model. They cost nothing, and models get several of them wrong
// again and again: a name imported from the wrong file, or an API that changed after their training.
// Each one follows from the error and the project alone. Anything that needs judgement is left.
export type Fix = { path: string; text: string; notes: string[] }

const hooks = /^use(?:State|Effect|Ref|Memo|Callback|Reducer|Context|LayoutEffect|Id)$/
// Renamed in current versions. TypeScript only says that the old name does not exist.
const renamed: Record<string, string> = {
  outputEncoding: 'outputColorSpace',
  sRGBEncoding: 'SRGBColorSpace',
}
const statement = /^import\s+(type\s+)?(?:([\w$]+)\s*,\s*)?\{([^}]*)\}\s*from\s*(["'])([^"'\n]+)\4;?/gm

const declaration = (name: string, exported: boolean) =>
  new RegExp(
    `^${exported ? 'export\\s+' : ''}(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:const|let|function\\*?|class|interface|type|enum)\\s+${name.replaceAll('$', '\\$')}(?![\\w$])`,
    'm',
  )
const exportsName = (text: string, name: string) =>
  declaration(name, true).test(text) ||
  [...text.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}/gm)].some(([, list]) =>
    list.split(',').some((item) => item.trim().split(/\s+/).at(-1) === name),
  )
const code = (path: string) => /\.[cm]?[jt]sx?$/.test(path)
const imported = (item: string) =>
  item
    .trim()
    .replace(/^type\s+/, '')
    .split(/\s+as\s+/)[0]

// How one file names another in an import.
function specifier(from: string, to: string) {
  const path = posix.relative(
    posix.dirname(from),
    to.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, ''),
  )
  return path.startsWith('.') ? path : './' + path
}
function removeName(text: string, module: string, name: string) {
  let removed: string | undefined
  const next = text.replace(statement, (whole, type, first, list, quote, from) => {
    if (from !== module || removed) return whole
    const items = (list as string)
      .split(',')
      .map((i) => i.trim())
      .filter(Boolean)
    const item = items.find((i) => imported(i) === name)
    if (!item) return whole
    removed = (type ? 'type ' : '') + item.replace(/^type\s+/, type ? '' : 'type ')
    const rest = items.filter((i) => i !== item)
    if (!rest.length && !first) return ''
    return `import ${type ?? ''}${first ? first + (rest.length ? ', ' : '') : ''}${
      rest.length ? `{ ${rest.join(', ')} }` : ''
    } from ${quote}${from}${quote}`
  })
  return removed ? { text: next.replace(/^\n+/, ''), item: removed } : undefined
}
function addName(text: string, module: string, item: string) {
  const present = [...text.matchAll(statement)].some(([, , , list]) =>
    list.split(',').some((i) => imported(i) === imported(item)),
  )
  if (present) return text
  let added = false
  const next = text.replace(statement, (whole, type, first, list, quote, from) => {
    if (from !== module || type || added) return whole
    added = true
    const items = (list as string)
      .split(',')
      .map((i) => i.trim())
      .filter(Boolean)
    if (items.some((i) => imported(i) === imported(item))) return whole
    return `import ${first ? first + ', ' : ''}{ ${[...items, item].join(', ')} } from ${quote}${from}${quote}`
  })
  return added ? next : `import { ${item} } from '${module}'\n${text}`
}

// The end of a type argument list that starts at the given position.
function closing(text: string, start: number) {
  let depth = 0
  for (let i = start; i < text.length && i < start + 400; i++) {
    if (text[i] === '<') depth++
    else if (text[i] === '>' && text[i - 1] !== '=' && !--depth) return i + 1
  }
  return -1
}
// Where each parameter of a function starts and ends, given its opening parenthesis.
function parameters(text: string, open: number) {
  const found: [number, number][] = []
  let depth = 0
  let from = open + 1
  for (let i = open; i >= 0 && i < Math.min(text.length, open + 2000); i++) {
    if ('([{<'.includes(text[i])) depth++
    else if (')]}'.includes(text[i]) || (text[i] === '>' && text[i - 1] !== '=')) depth--
    if (depth === 0 || (depth === 1 && text[i] === ',')) {
      found.push([from, i])
      from = i + 1
    }
    if (depth === 0) break
  }
  return found
}
// Whether two names differ by one or two letters.
function close(a: string, b: string) {
  if (a.length < 5 || Math.abs(a.length - b.length) > 2) return false
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length] <= 2
}

// The project file that lacks what an error asks for, when that is not the file with the error.
export function culprit(error: Diagnostic, sources: Source[]) {
  const [, module, name] =
    /^TS\d+: Module '"(\.[^"]+)"' has no exported member (?:named )?'([\w$]+)'/.exec(error.message) ?? []
  if (!module || !error.path || sources.some((f) => !f.folder && exportsName(f.text, name))) return
  return importTarget(error.path, module, (p) => sources.some((f) => f.path === p))
}

// What to tell the model about a name that no file has.
export function missingHint(error: Diagnostic, sources: Source[]) {
  const path = culprit(error, sources)
  const name = /has no exported member (?:named )?'([\w$]+)'/.exec(error.message)?.[1]
  return (
    path &&
    `No file exports ${name}. Declare and export it in ${path}, or stop importing it in ${error.path}.`
  )
}

export function autofix(sources: Source[], errors: Diagnostic[], editable: ReadonlySet<string>): Fix[] {
  const texts = new Map(sources.flatMap((f) => (f.folder ? [] : [[f.path, f.text] as const])))
  const notes = new Map<string, Set<string>>()
  const set = (path: string, text: string, note: string) => {
    if (texts.get(path) === text) return
    texts.set(path, text)
    notes.set(path, (notes.get(path) ?? new Set()).add(note))
  }
  // Edits at a position come first and from the end of each file, before anything moves. These change
  // the declaration a call refers to, on one line, so they leave the positions in other lines alone.
  for (const { path, line, column, message } of errors) {
    // A class that only lacks a marker such as isGroup is a sibling of the declared one: a function made
    // for the scene was typed as taking a group.
    const [, given, declared] =
      /^TS2741: Property 'is[A-Z]\w*' is missing in type '([A-Z]\w*)[^']*' but required in type '([A-Z]\w*)/.exec(
        message,
      ) ?? []
    const call = given && path && calledAt(texts.get(path) ?? '', line, column)
    const place = call && call.argument !== undefined && declaredAt(call.name, sources)
    if (!place || !editable.has(place.path)) continue
    const text = texts.get(place.path)!
    const head = text.search(declaration(call.name, true))
    const start = text.indexOf('(', head < 0 ? text.search(declaration(call.name, false)) : head)
    const item = parameters(text, start)[call.argument!]
    const type = item && new RegExp(`:\\s*(?:THREE\\.)?(${declared})\\s*$`).exec(text.slice(...item))
    if (!item || !type) continue
    const from = item[0] + type.index + type[0].lastIndexOf(declared)
    set(
      place.path,
      text.slice(0, from) + given + text.slice(from + declared.length),
      `${call.name} takes a ${given}`,
    )
  }
  const vectors = new Set<string>()
  const placed = errors
    .filter((e) => e.path && editable.has(e.path) && e.line && e.column)
    .sort((a, b) => b.line! - a.line! || b.column! - a.column!)
  for (const { path, line, column, message } of placed) {
    const text = texts.get(path!)
    if (text === undefined) continue
    let at = column! - 1
    for (let n = 1, from = 0; n < line!; n++) {
      from = text.indexOf('\n', from) + 1
      if (!from) break
      if (n === line! - 1) at += from
    }
    const put = (length: number, value: string, note: string) =>
      set(path!, text.slice(0, at) + value + text.slice(at + length), note)
    // A library that was declared instead of imported.
    const global = /^Missing import: (\w+) is only declared here/.exec(message)?.[1]
    if (global) {
      const named = new RegExp(
        `^import\\s+(?:\\*\\s+as\\s+)?${global}\\s+from\\s+['"][^.'"]+['"];?`,
        'm',
      )
      const used = [...texts.values()].flatMap((t) => named.exec(t)?.[0] ?? [])[0]
      const line = used ?? (global === 'THREE' ? "import * as THREE from 'three'" : undefined)
      if (line && !named.test(text)) {
        const end = text.indexOf('\n', at)
        const rest = text.slice(0, at) + text.slice(end < 0 ? text.length : end + 1)
        set(path!, line + '\n' + rest, 'imported ' + global)
      }
      continue
    }
    // The same import or export written twice.
    if (/^TS2300: Duplicate identifier/.test(message)) {
      const lines = text.split('\n')
      const plain = (l: string) => l.replace(/\btype\b|[\s;]/g, '')
      const twin = lines.findIndex((l) => plain(l) === plain(lines[line! - 1]))
      if (twin < line! - 1 && /^(?:import|export)\b.*\}/.test(lines[line! - 1])) {
        lines.splice(line! - 1, 1)
        set(path!, lines.join('\n'), 'removed a repeated line')
      }
      continue
    }
    // An import that opens with one quote and closes with the other.
    if (/^TS1002: Unterminated string literal/.test(message)) {
      const start = text.lastIndexOf('\n', at) + 1
      const line = text.slice(start, (text.indexOf('\n', at) + 1 || text.length + 1) - 1)
      const next = line.replace(/(\bfrom\s*|^import\s*)(["'])([\w@./-]+)["'](;?\s*)$/, "$1'$3'$4")
      set(path!, text.slice(0, start) + next + text.slice(start + line.length), 'closed a quote')
      continue
    }
    // Vite compiles each file alone, so an exported type has to say that it is one.
    if (/^TS1205: Re-exporting a type/.test(message)) {
      if (/^[\w$]/.test(text.slice(at)) && !/\btype\s+$/.test(text.slice(Math.max(0, at - 8), at)))
        put(0, 'type ', 'marked an exported type')
      continue
    }
    // React 19 needs the starting value that older versions left out.
    if (/^TS2554: Expected 1 arguments, but got 0/.test(message) && text.startsWith('useRef', at)) {
      const open = at + 'useRef'.length
      const end = text[open] === '<' ? closing(text, open) : open
      const type = text.slice(open + 1, end - 1).trim()
      if (end > 0 && /^\(\s*\)/.test(text.slice(end)))
        put(
          text.indexOf(')', end) + 1 - at,
          `useRef${end > open ? `<${/\bundefined\b/.test(type) ? type : type + ' | undefined'}>` : ''}(undefined)`,
          'gave useRef its starting value',
        )
      continue
    }
    // A plain object where three wants its own class.
    if (
      /^TS2740: Type '\{ x: number; y: number; z: number; \}' is missing .* type 'Vector3'/.test(message)
    ) {
      const start = text.lastIndexOf('\n', at) + 1
      const end = (text.indexOf('\n', at) + 1 || text.length + 1) - 1
      const line = text.slice(start, end)
      const all = /^import \* as ([\w$]+) from ["']three["']/m.exec(text)?.[1]
      const next = line.replace(
        /\{\s*x:\s*([^,{}]+),\s*y:\s*([^,{}]+),\s*z:\s*([^,{}]+?),?\s*\}/,
        `new ${all ? all + '.' : ''}Vector3($1, $2, $3)`,
      )
      if (next === line) continue
      set(path!, text.slice(0, start) + next + text.slice(end), 'made a Vector3 of a plain object')
      // Imported afterwards, because a new line at the top would move the other positions.
      if (!all) vectors.add(path!)
      continue
    }
    const [, wrong, right] =
      /(?:^TS\d+: |, (?:and|but) )(?:Property )?'([\w$]+)' does not exist (?:on|in) type .*Did you mean (?:to write )?'([\w$]+)'\?$/s.exec(
        message,
      ) ?? []
    const missing = wrong ?? /^TS\d+: Property '([\w$]+)' does not exist on type/.exec(message)?.[1]
    if (!missing || !text.startsWith(missing, at)) continue
    const better = Object.hasOwn(renamed, missing)
      ? renamed[missing]
      : right && close(missing, right)
        ? right
        : undefined
    if (better) put(missing.length, better, `renamed ${missing} to ${better}`)
  }

  for (const path of vectors)
    set(path, addName(texts.get(path)!, 'three', 'Vector3'), 'imported Vector3 from three')

  const exporters = (name: string, not: string) =>
    [...texts]
      .filter(([path, text]) => path !== not && code(path) && exportsName(text, name))
      .map(([p]) => p)
  // A project type such as { x, y, z } that has the name of a package's class, which other files use
  // it as.
  for (const { message } of errors) {
    const name =
      /^TS2339: Property '\w+' does not exist on type '([A-Z]\w*)'/.exec(message)?.[1] ??
      /'import\("[^"]*\/src\/[^"]+"\)\.([A-Z]\w*)'.*'import\("[^"]*\/node_modules\/[^"]+"\)\.\1\b/.exec(
        message,
      )?.[1]
    if (!name) continue
    const own = new RegExp(
      `^export (?:type ${name} = \\{[^{}]*\\}|interface ${name} \\{[^{}]*\\});?`,
      'm',
    )
    const owner = [...texts].find(([p, text]) => editable.has(p) && own.test(text))
    const origin = [...texts.values()]
      .flatMap((text) => [...text.matchAll(statement)])
      .find(
        ([, , , list, , from]) =>
          !from.startsWith('.') && list.split(',').some((i) => imported(i) === name),
      )?.[5]
    if (!owner || !origin) continue
    const [place, text] = owner
    set(
      place,
      `import { ${name} } from '${origin}'\n${text.replace(own, `export { ${name} }`)}`,
      `${name} is the one from ${origin}`,
    )
  }
  for (const error of errors) {
    const { path, message } = error
    for (const { from, name, paths } of wrongImports(error, sources))
      if (editable.has(from) && paths.length === 1)
        set(
          from,
          texts
            .get(from)!
            .replaceAll(`'${name}'`, `'${paths[0]}'`)
            .replaceAll(`"${name}"`, `"${paths[0]}"`),
          `corrected the import ${name} to ${paths[0]}`,
        )
    if (!path || !texts.has(path)) continue
    const text = texts.get(path)!
    const [, module, name] =
      /^TS\d+: Module '"(\.[^"]+)"' (?:has no exported member (?:named )?|declares )'([\w$]+)'/.exec(
        message,
      ) ?? []
    if (module) {
      const target = importTarget(path, module, (p) => texts.has(p))
      const declared = target && declaration(name, false)
      if (declared && declared.test(texts.get(target)!) && editable.has(target)) {
        set(
          target,
          texts.get(target)!.replace(declared, (line) => 'export ' + line),
          'exported ' + name,
        )
        continue
      }
      if (!editable.has(path)) continue
      const taken = removeName(text, module, name)
      if (!taken) continue
      // The other file only imports it from somewhere itself.
      const origin = target
        ? [...texts.get(target)!.matchAll(statement)].find(([, , , list]) =>
            list.split(',').some((i) => imported(i) === name),
          )?.[5]
        : undefined
      if (origin && !origin.startsWith('.')) {
        set(path, addName(taken.text, origin, taken.item), `imported ${name} from ${origin}`)
        continue
      }
      const [owner, ...others] = exporters(name, target ?? '').filter((p) => p !== path)
      if (declaration(name, false).test(text) || declaration(name, true).test(text))
        set(path, taken.text, `removed the import of ${name}, which the file declares itself`)
      else if (/Did you mean to use 'import/.test(message))
        set(
          path,
          `import ${name} from '${module}'\n${taken.text}`,
          `imported ${name} as the default export`,
        )
      else if (owner && !others.length)
        set(
          path,
          addName(taken.text, specifier(path, owner), taken.item),
          `imported ${name} from ${owner}`,
        )
      else if (!owner) {
        // A type for what createCar returns is what a missing Car means.
        const maker = new RegExp(
          `^export (?:async )?function ((?:create|make|build|init|setup)${name.replaceAll('$', '\\$')})\\b`,
          'm',
        )
        const made = [target!, ...texts.keys()].find(
          (p) => editable.has(p) && maker.test(texts.get(p) ?? ''),
        )
        const by = made && maker.exec(texts.get(made)!)?.[1]
        if (!made || !by || declaration(name, false).test(texts.get(made)!)) continue
        set(
          made,
          `${texts.get(made)!.trimEnd()}\n\nexport type ${name} = ReturnType<typeof ${by}>\n`,
          `declared ${name} as what ${by} returns`,
        )
        if (made !== target)
          set(
            path,
            addName(taken.text, specifier(path, made), taken.item),
            `imported ${name} from ${made}`,
          )
      }
      continue
    }
    if (!editable.has(path)) continue
    const [, standard, only] =
      /^TS\d+: Module '"(\.[^"]+)"' has no default export\..*'import \{ ([\w$]+) \}/.exec(message) ?? []
    if (standard) {
      const plain = new RegExp(
        `^import\\s+${only}\\s+from\\s*(["'])${standard.replace(/[.$]/g, '\\$&')}\\1`,
        'm',
      )
      set(
        path,
        text.replace(plain, `import { ${only} } from '${standard}'`),
        `imported ${only} by its name`,
      )
      continue
    }
    const unknown = /^TS(?:2304|2503|2552|2686): (?:Cannot find name(?:space)? )?'([\w$]+)'/.exec(
      message,
    )?.[1]
    if (!unknown || new RegExp(`\\bimport\\b[^;\\n]*\\b${unknown.replaceAll('$', '\\$')}\\b`).test(text))
      continue
    if (unknown === 'JSX') {
      // React 19 no longer declares it for every file.
      set(path, addName(text, 'react', 'type JSX'), 'imported JSX from react')
      continue
    }
    if (unknown === 'React') {
      set(path, `import * as React from 'react'\n${text}`, 'imported React')
      continue
    }
    const [owner, ...others] = exporters(unknown, path)
    if (owner) {
      if (!others.length)
        set(path, addName(text, specifier(path, owner), unknown), `imported ${unknown} from ${owner}`)
      continue
    }
    if (hooks.test(unknown)) {
      set(path, addName(text, 'react', unknown), `imported ${unknown} from react`)
      continue
    }
    // A package name that another file of the project already imports.
    for (const other of texts.values()) {
      const all = new RegExp(
        `^import \\* as ${unknown.replaceAll('$', '\\$')} from (["'])([^."'][^"']*)\\1`,
        'm',
      ).exec(other)
      if (all) {
        set(
          path,
          `import * as ${unknown} from '${all[2]}'\n${text}`,
          `imported ${unknown} from ${all[2]}`,
        )
        break
      }
      const named = [...other.matchAll(statement)].find(
        ([, , , list, , from]) =>
          !from.startsWith('.') &&
          list.split(',').some((i) => i.trim().replace(/^type\s+/, '') === unknown),
      )
      if (named) {
        set(path, addName(text, named[5], unknown), `imported ${unknown} from ${named[5]}`)
        break
      }
    }
  }
  return [...notes].map(([path, list]) => ({ path, text: texts.get(path)!, notes: [...list] }))
}
