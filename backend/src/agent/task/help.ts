import { listErrors } from '../test-output.ts'
import { importHint } from '../heuristics.ts'
import type { HelperAnswer } from '../helper.ts'
import type { Finding } from '../investigate.ts'
import { errorView, lockfile, viewOf } from '../view.ts'
import type { Task } from './task.ts'

// Other models that look at a problem afresh: a helper for a stubborn error, and a second agent for a
// cause that Rally does not find.
export class Help {
  // What the investigator found. It stays in every message, because nobody looks it up again.
  finding: Finding | undefined
  // The version of the draft the helper last looked at, and its opinion on it.
  looked = -1
  private advice: HelperAnswer<'unstick'> | undefined
  private opinions: HelperAnswer<'unstick'>[] = []
  private asked = 0
  private investigated = false
  constructor(private readonly task: Task) {}
  // Look at a stubborn error afresh. The helper sees the error, the files involved and what was
  // already tried, but not the long conversation that keeps leading to the same idea.
  async freshLook() {
    const { task } = this
    const { o, draft, checks } = task
    this.looked = draft.version
    this.advice = undefined
    o.activity(
      checks.survived.length
        ? 'The same error survived the last fix. Taking a fresh look at it.'
        : 'Going in circles on the same error. Taking a fresh look at it.',
    )
    const hints = checks.errors.flatMap((e) => importHint(e, draft.sources) ?? [])
    // An opinion costs about as much as a repair. A hint worked out from the project is more reliable.
    if (!o.ask || this.asked >= 2 || hints.length) return
    this.asked++
    const error = listErrors(checks.errors, 2000, draft.sources)
    const sources = draft.sources.filter((f) => !f.folder && !lockfile.test(f.path))
    // The code around the errors and the outlines of what it imports, as in a repair.
    const open = errorView(sources, checks.errors, new Set())
    // Some tools name the file only in their output.
    if (!open.size) for (const f of sources) if (error.includes(f.path)) open.set(f.path, true)
    const { files } = viewOf(sources, {
      open,
      focus: [],
      request: '',
      budget: 3500,
      only: true,
    })
    const opinion = await o.ask('unstick', {
      error,
      files,
      paths: draft.paths.slice(0, 400),
      failedBefore: checks.failures.filter(
        (text) => !error.includes(text.slice(text.indexOf(': ') + 2).replace(/^TS\d+: /, '')),
      ),
      tried: [
        ...task.log.journal.slice(-10),
        ...this.opinions.map((o) => `Replaced ${o.replace} with ${o.with} in ${o.path}`),
      ].map((text) => text.slice(0, 600)),
    })
    o.guard()
    // An edit to text that is not there, or one that changes nothing, is no help.
    const file = sources.find((f) => f.path === opinion?.path)
    if (!opinion || !file?.text.includes(opinion.replace.trim()) || opinion.replace === opinion.with)
      return
    this.advice = { ...opinion, cause: opinion.cause.trim().slice(0, 600) }
    this.opinions = [...this.opinions, this.advice]
  }
  // The opinion on the current errors.
  get opinion() {
    const { checks, draft } = this.task
    return checks.failing && this.looked === draft.version ? this.advice : undefined
  }
  // What the model is told once it goes in circles on the current error.
  circle() {
    const { checks, draft } = this.task
    if (!checks.failing || this.looked !== draft.version) return
    return (
      (checks.survived.length
        ? 'You are going in circles. Your last fix did not remove: ' +
          checks.survived.slice(0, 3).join('; ') +
          '. '
        : 'You are going in circles. The check still fails and your last steps changed nothing. ') +
      'What you believed about this error is wrong, so change your approach: stop inspecting, trust the text of the error and any hint, and make a different edit now.' +
      (this.opinion ? ' secondOpinion is another look at it. Check it against the error first.' : '')
    )
  }
  // Rally opened file after file without finding what to change. A second agent then follows the
  // behavior through the code in a conversation of its own, once per task.
  async lookInto() {
    const { task } = this
    const { o, outcome, reading } = task
    if (
      !o.investigate ||
      this.investigated ||
      o.plan ||
      task.build ||
      task.mustEdit ||
      task.draft.changes.length
    )
      return false
    this.investigated = true
    o.activity('Not found yet. A second agent is following it through the code.')
    const finding = await o.investigate({
      question:
        'Which code causes what the team describes, or decides it, and which lines have to change?' +
        (reading.visited.size
          ? ' The coding agent opened ' +
            [...reading.visited].slice(-12).join(', ') +
            ' and is not sure yet.'
          : '') +
        (outcome.progressNote
          ? ' Its last note, which may be wrong: ' + outcome.progressNote.slice(0, 400)
          : ''),
      request: task.brief,
      sources: task.draft.sources,
    })
    this.finding = finding
    o.guard()
    if (!finding) return false
    reading.looks = 0
    for (const { path, line } of finding.places.toReversed()) {
      const { length } = task.draft.sources.find((f) => f.path === path)!.text.split('\n')
      task.files.inspect(path, length <= 150 || [[Math.max(1, line - 25), Math.min(length, line + 25)]])
    }
    task.log.jot('A second agent looked for the cause: ' + finding.cause)
    task.correction =
      'A second agent followed this through the code. finding says what it found, and its places are in this message. Check it against the code, then make the edits now.'
    return true
  }
}
