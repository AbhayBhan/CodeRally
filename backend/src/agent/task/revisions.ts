import { estimateTokens } from '../budget.ts'
import { importedFiles } from '../heuristics.ts'
import { lockfile } from '../view.ts'
import type { Task } from './task.ts'

// Files the request names one by one. Models change a few of many files, say that they changed them all
// and then go in circles. Given the files one group at a time they do the work.
export class Revisions {
  // Files that are still to be written again, a group of them in each call.
  waiting: string[] = []
  // Files that are too long to write again in one reply. They are changed by edits.
  tooLong: string[] = []
  // What a review found missing in them.
  missing: string | undefined
  // How many files the request names were still unchanged when the model last said it was finished.
  leftBefore = Infinity
  private handedOut = false
  private misses = 0
  constructor(private readonly task: Task) {}
  // Files the request names one by one that the draft leaves alone, when that is most of them. One or
  // two may be there for reference.
  unchangedFiles(few = false) {
    const { task } = this
    if (task.build) return []
    // A name with a line number, as in a stack trace, says where something happened.
    const named = task.draft.paths.filter((path) => {
      const name = path
        .split('/')
        .at(-1)!
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return (
        !lockfile.test(path) &&
        new RegExp(`(?<![\\w.-])${name}(?![\\w-]|\\.\\w|:\\d)`, 'i').test(task.brief)
      )
    })
    const changed = new Set(
      task.draft.changes.flatMap(({ before, after }) => [before?.path, after?.path]),
    )
    const left = named.filter((path) => !changed.has(path))
    return left.length >= 2 && (few || left.length > named.length / 2) ? left : []
  }
  // Hand out the files that are left, once in a task. False when they are not suited for it.
  distribute(left: string[], least = 2) {
    const { task } = this
    if (this.handedOut || task.o.plan || left.length < least) return false
    const fixed = new Set(task.draft.readOnlyPaths)
    const suited = left.filter(
      (path) =>
        task.textOf(path) && !fixed.has(path) && /\.(?:[cm]?[jt]sx?|css|html|vue|svelte)$/.test(path),
    )
    const fit = suited.filter((path) => task.fitsReply(task.textOf(path)))
    if (suited.length < least || fit.length < 2) return false
    this.handedOut = true
    this.tooLong = suited.filter((path) => !fit.includes(path))
    this.waiting = fit
    this.leftBefore = left.length
    task.o.activity(`Still to change: ${fit.join(', ')}. Taking them a group at a time.`)
    return true
  }
  // The next files to revise, as many as fit a reply. A file comes after the ones it uses.
  next() {
    const { task } = this
    const waiting = [...this.waiting]
    const group: string[] = []
    let room = Math.min(task.replyTokens * 0.6, 9000) / (task.calls.overflows + 1)
    while (waiting.length) {
      const next = waiting.findIndex(
        (path) =>
          !importedFiles(task.draft.sources, path).some(
            (used) => used !== path && waiting.includes(used),
          ),
      )
      const [path] = waiting.splice(Math.max(0, next), 1)
      room -= estimateTokens(task.textOf(path) ?? '') * 1.3 + 200
      if (group.length && room < 0) break
      group.push(path)
    }
    return group
  }
  done(paths: string[]) {
    this.waiting = this.waiting.filter((path) => !paths.includes(path))
  }
  // A group whose reply could not be used is asked for once more.
  miss() {
    if (++this.misses >= 2) this.waiting = []
  }
  // Ask once for edits to the files that were too long to write again. False when none is left.
  editTooLong() {
    const { task } = this
    const changed = new Set(task.draft.changes.flatMap((c) => c.after?.path ?? []))
    const left = this.tooLong.filter((path) => !changed.has(path))
    this.tooLong = []
    if (!left.length) return false
    task.correction =
      'These files are too long to return whole, so nothing has changed in them yet: ' +
      left.join(', ') +
      '. Do what the request asks in them with edit_file: several short edits, each with a match that occurs once. If one needs no change, say so in message and finish.'
    for (const path of left.slice(0, 6).toReversed()) task.files.inspect(path, true)
    return true
  }
}
