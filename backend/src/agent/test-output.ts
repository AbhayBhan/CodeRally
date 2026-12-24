import { lineChanges, type Diagnostic, type Source } from '@rally/shared'
import { calledAt } from './declarations.ts'

const typeError = /^(\S.*?)\((\d+),(\d+)\): error (TS\d+: .+)$/
// Most type errors one check reports. More than this is one mistake repeated.
const mostErrors = 80

// A failing check as errors with their place in the code. Each type error is one of its own, so Rally
// can show the code around it. Other tools print the failure last, in a text that stays whole, with
// the first project file it names.
export function failures(output: string, paths: string[], limit = 3000): Diagnostic[] {
  const errors = output.split('\n').flatMap((line): Diagnostic[] => {
    const found = typeError.exec(line.trim())
    if (!found) return []
    const [, path, row, column, message] = found
    return [{ path, line: Number(row), column: Number(column), message: message.slice(0, 400) }]
  })
  if (errors.length) return errors.slice(0, mostErrors)
  const message = output.trim().slice(-limit)
  // The place is written as path:line:column, often after the folder in the container.
  const places = [...message.matchAll(/([\w@./-]+\.\w+)(?::(\d+)(?::(\d+))?)?/g)]
  for (const [, name, row, column] of places) {
    const path = paths.find((p) => name === p || name.endsWith('/' + p))
    if (path && /\.(?:[cm]?[jt]sx?|css|json|html)$/.test(path) && path !== 'package.json')
      return [
        {
          message,
          path,
          ...(row ? { line: Number(row) } : {}),
          ...(column ? { column: Number(column) } : {}),
        },
      ]
  }
  return [{ message }]
}

// Errors as text that failures can read again, for a stopped task that is continued later.
export function errorText(errors: Diagnostic[], limit = 6000) {
  let text = ''
  for (const { path, line, column, message } of errors) {
    const entry =
      path && line && /^TS\d+: /.test(message)
        ? `${path}(${line},${column ?? 1}): error ${message}\n`
        : message + '\n'
    if (text && text.length + entry.length > limit) break
    text += entry
  }
  return text.trimEnd().slice(-limit)
}

// Errors as the model reads them: grouped by file, repeats of one mistake joined, all of them within
// the limit so a fix can deal with everything at once. With sources, the code at each place follows its
// error: files are shown without line numbers, and a model that has to count lines edits the wrong one.
export function listErrors(errors: Diagnostic[], limit = 6000, sources: Source[] = []) {
  const quote = (path: string, places: string[]) =>
    places.slice(0, 4).flatMap((place) => {
      const [line, column = 1] = place.split(':').map(Number)
      const file = sources.find((f) => f.path === path && !f.folder)
      const code = file?.text.split('\n')[line - 1]?.trim()
      if (!file || !code) return []
      const call = calledAt(file.text, line, column)
      const inside =
        call?.argument === undefined ? '' : ` (argument ${call.argument + 1} of ${call.name})`
      return [`    > ${code.slice(0, 160)}${inside}\n`]
    })
  const files = new Map<string, Map<string, string[]>>()
  for (const { path = '', line, column, message } of errors) {
    const group = files.get(path) ?? new Map<string, string[]>()
    files.set(path, group)
    group.set(message, [
      ...(group.get(message) ?? []),
      ...(line ? [line + (column ? ':' + column : '')] : []),
    ])
  }
  let text = ''
  let left = errors.length
  for (const [path, group] of files) {
    if (path) text += path + '\n'
    for (const [message, places] of group) {
      const entry = `${path ? '  ' : ''}${places.length ? places.slice(0, 12).join(', ') + ' ' : ''}${message}\n${[...new Set(quote(path, places))].join('')}`
      if (text.length + entry.length > limit && text.length > limit / 4)
        return text + `… ${left} more errors`
      text += entry.slice(0, limit)
      left -= Math.max(1, places.length)
    }
  }
  return text.trimEnd()
}

// A passing `npm test` can run nothing: Vitest with --passWithNoTests, or node --test without files.
export function ranNoTests(output: string) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '')
  return /No test files found/i.test(text) || /^\s*(?:ℹ|#) tests 0\s*$/m.test(text)
}

// Whether a request asks Rally to add or write tests, not merely to keep them passing.
export function asksToWriteTests(request: string) {
  return /\b(?:add|write|create|include|cover(?:ed)?|update|extend)\b[^.?!\n]{0,60}\b(?:unit\s+)?tests?\b|\btests? (?:for|covering)\b/i.test(
    request,
  )
}

// A file that holds tests: *.test.ts, *.spec.tsx, or anything under test/, tests/ or __tests__/.
export const isTestFile = (path: string) =>
  /(^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)

// Whether a change to a test file adds or changes an actual test: a test block, an expectation or
// an assertion. A blank line or a comment does not count.
export function addsTests(before: string, after: string) {
  return lineChanges(before, after).added.some((line) =>
    /\b(?:it|test|describe)(?:\.\w+)?\s*\(|\bexpect\s*\(|\bassert(?:\.\w+)?\s*\(/.test(line),
  )
}

// Whether a request asks for automated tests.
export function asksForTests(request: string) {
  return /\b(?:unit\s+)?tests?\b|\bvitest\b|\bjest\b|\bnode --test\b/i.test(request)
}
