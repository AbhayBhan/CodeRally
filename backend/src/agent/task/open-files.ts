import { lineChanges } from '@rally/shared'
import { errorView, joined, viewOf, type Range, type View } from '../view.ts'
import type { Task } from './task.ts'

// Tokens of project text one request may hold: files the task is about, and files the model opened to
// plan or chat.
const stepFiles = 11_000
const neededFiles = 20_000
export const readingFiles = 26_000
// Steps that a file stays in view after it was opened or last changed.
const inView = 4

// The files and line ranges that each message shows.
export class OpenFiles {
  // The latest first, and the step that opened each.
  private opened = new Map<string, { lines: Range[] | true; at: number }>()
  // The files the current message shows whole.
  shownWhole = new Set<string>()
  // Files the request names stay in view until this task rewrites them.
  readonly rewritten = new Set<string>()
  constructor(private readonly task: Task) {}
  inspect(path: string, lines: Range[] | true) {
    const before = this.opened.get(path)
    this.opened.delete(path)
    const kept =
      lines === true || before?.lines === true
        ? true
        : joined([...(before?.lines ?? []), ...lines], Number.MAX_SAFE_INTEGER)
    // Newest first, so it is the last to lose its place when there is not enough room.
    this.opened = new Map([[path, { lines: kept, at: this.task.stepNumber }], ...this.opened])
  }
  // Show the files it asked for last again. It may be missing what it read some steps ago.
  reopen() {
    for (const path of [...this.task.reading.visited].slice(-6))
      if (this.task.textOf(path)) this.inspect(path, true)
  }
  clear() {
    this.opened.clear()
  }
  // Move the line ranges in view along with an edit, or drop a file from view once it was rewritten:
  // its outline is enough, and the model just wrote the rest.
  follow(path: string, before: string | undefined, after: string | undefined) {
    const view = this.opened.get(path)
    if (after === undefined || before === undefined) return void this.opened.delete(path)
    const old = before.split('\n'),
      now = after.split('\n')
    const { removed } = lineChanges(before, after)
    if (removed.length > old.length * 0.5) {
      this.rewritten.add(path)
      return void this.opened.delete(path)
    }
    if (!view) return
    view.at = this.task.stepNumber
    if (view.lines === true) return
    let same = 0
    while (same < old.length && old[same] === now[same]) same++
    const moved = now.length - old.length
    view.lines = view.lines.map(([start, end]) => [
      start > same + 1 ? Math.max(1, start + moved) : start,
      end > same ? Math.max(1, end + moved) : end,
    ])
  }
  // The project text this step needs. What it shows stays in view for the next few steps.
  look(): View {
    const { task, opened } = this
    const { o, checks } = task
    const expired = o.plan ? Infinity : inView
    for (const [path, view] of opened) if (task.stepNumber - view.at > expired) opened.delete(path)
    if (checks.failing)
      for (const [path, lines] of errorView(
        task.draft.sources,
        checks.errors,
        new Set(checks.survived.length ? checks.errorPaths() : []),
      ))
        this.inspect(path, lines)
    const view = viewOf(task.draft.sources, {
      open: new Map([...this.opened].map(([path, { lines }]) => [path, lines])),
      focus: task.focus.filter((path) => !this.rewritten.has(path)),
      // After a review the missing items say which files matter.
      request: task.correction ?? o.context.resume?.message ?? task.brief,
      budget: task.fileRoom(o.plan ? readingFiles : stepFiles),
      most: task.fileRoom(o.plan ? readingFiles : neededFiles),
    })
    for (const { path, lines } of view.files.toReversed()) {
      if (this.opened.has(path)) continue
      const range = /^(\d+)-(\d+)/.exec(lines ?? '')
      this.inspect(path, range ? [[Number(range[1]), Number(range[2])]] : true)
    }
    this.know(view)
    return view
  }
  // Remember what a message shows. The draft refuses to overwrite a file that the model has not seen.
  know(view: View) {
    this.shownWhole = new Set(view.files.flatMap((f) => (f.lines ? [] : [f.path])))
    this.task.draft.know(
      [...this.shownWhole],
      [...view.files, ...view.outline].map((f) => f.path),
    )
  }
}
