import { lineChanges } from '@rally/shared'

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
