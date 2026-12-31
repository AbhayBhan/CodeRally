import { ensure, Problem, type Diagnostic } from '@rally/shared'
import { autofix, culprit, missingHint } from '../autofix.ts'
import { logFault } from '../budget.ts'
import {
  callHints,
  libraryFacts,
  lookupCommand,
  readLookup,
  typeHints,
  wanted,
  type Declared,
} from '../declarations.ts'
import { declaredGlobals, errorGroups, importHint, nestedHooks } from '../heuristics.ts'
import { failures as parseErrors, listErrors } from '../test-output.ts'
import type { Task } from './task.ts'

// Checks the draft in private, fixes what needs no model and keeps the errors that are left.
export class DraftChecks {
  errors: Diagnostic[] = []
  // The version of the draft that was checked last.
  checked = -1
  // The command that checked it. Undefined for a bundle.
  lastCheck: string | undefined
  // Every error met so far, the latest last.
  failures: string[]
  // Going in circles: errors that were still there after a fix, or steps that keep looking at a failing
  // draft without changing it. Then Rally tells the model so and gets a second opinion.
  survived: string[] = []
  stuck = 0
  // Set when a reply could be used. Only those steps count as looking at the draft.
  answered = false
  private stuckOn = -1
  private lastErrors: ReturnType<typeof errorGroups>
  // What the installed packages declare for the names in the last errors.
  private declared: Declared[] = []
  private builds = 0
  constructor(private readonly task: Task) {
    const { o, draft } = task
    // A continued draft starts with the errors it stopped on, so the first step can fix them.
    if (o.resume?.length && o.resumeErrors && draft.changes.length) {
      this.errors = parseErrors(o.resumeErrors, draft.paths)
      this.checked = draft.version
    }
    this.lastErrors = errorGroups(this.errors)
    this.failures = [...this.lastErrors.values()].map((e) => e.text)
  }
  // Whether the draft in hand is the one that last failed its checks.
  get failing() {
    return this.errors.length > 0 && this.checked === this.task.draft.version
  }
  // The files to change: those with errors, or the file that lacks what the error asks for.
  blamed(e: Diagnostic) {
    return culprit(e, this.task.draft.sources) ?? e.path
  }
  errorPaths() {
    return [...new Set(this.errors.flatMap((e) => this.blamed(e) ?? []))]
  }
  // Count the steps that left the draft as it was.
  countStuck() {
    const { version } = this.task.draft
    if (this.stuckOn !== version) {
      this.stuckOn = version
      this.stuck = 0
    } else if (this.answered) this.stuck++
    this.answered = false
  }
  // Go back to errors known from before, for a draft that was put back.
  restore(errors: Diagnostic[]) {
    this.checked = this.task.draft.version
    this.errors = errors
    this.lastErrors = errorGroups(errors)
    this.survived = [...this.lastErrors.values()].map((e) => e.text)
  }
  // counts is false for a check the model asked for while still working, which is not a repair.
  async compile(counts = true) {
    const { task } = this
    const { o, log } = task
    if (this.checked === task.draft.version) return
    // Nothing has changed, or a repair put everything back. The project as it was is not for this task
    // to check.
    if (!task.draft.changes.length) {
      this.checked = task.draft.version
      this.errors = []
      this.survived = []
      task.repairs.undo = undefined
      return
    }
    for (const { from, to } of task.draft.renameJsx()) {
      o.activity(`Renamed ${from} to ${to} · it contains JSX`)
      log.jot(`The server renamed ${from} to ${to}, because it contains JSX`)
    }
    const command = o.verifyCommand?.(task.draft.sources)
    if (o.verify === false || (o.verifyCommand && !command)) {
      this.checked = task.draft.version
      this.errors = []
      if (o.verify !== false) this.lastCheck = undefined
      o.activity(
        o.verify === false
          ? 'Workspace project · not compiled. Run it to check the changes.'
          : 'Workspace project · no typecheck, test or build script to run.',
      )
      return
    }
    this.builds++
    ensure(this.builds <= o.repairs * 4 + 6, 'Private compilation limit reached.')
    o.guard()
    o.activity(command ? 'Checking a private copy · ' + command : 'Compiling private draft')
    await this.run()
    this.checked = task.draft.version
    this.lastCheck = command
    log.record({
      check:
        (command ?? 'compile') +
        (this.errors.length ? ' failed: ' + listErrors(this.errors, 1500) : ' passed'),
    })
    const files = [...new Set(this.errors.flatMap((e) => e.path ?? []))]
    log.jot(
      this.errors.length
        ? `Checks failed with ${this.errors.length} ${this.errors.length === 1 ? 'error' : 'errors'}` +
            (files.length ? ' in ' + files.slice(0, 6).join(', ') : '')
        : 'Checks passed.',
    )
    const found = errorGroups(this.errors)
    // Fewer errors of a kind is progress, not a circle.
    this.survived = [...found].flatMap(([key, { count, text }]) =>
      count >= (this.lastErrors.get(key)?.count ?? Infinity) ? [text] : [],
    )
    this.lastErrors = found
    this.stuck = -1
    if (!this.errors.length) {
      task.repairs.undo = undefined
      o.activity(command ? 'Checks passed' : 'Private bundle compiled successfully')
      return
    }
    this.failures = [...new Set([...this.failures, ...[...found.values()].map((e) => e.text)])].slice(
      -12,
    )
    const first = this.errors[0]
    o.activity(
      [
        command ? 'Checks failed' : 'Compilation failed',
        this.errors.length > 1 && this.errors.length + ' errors',
        first.path,
        first.line,
        first.message.slice(0, 300),
      ]
        .filter(Boolean)
        .join(' · '),
    )
    if (task.repairs.judge(counts)) await this.lookUp()
  }
  // Run the checks, fix what follows from the errors alone, then check again. Both are free.
  private async run() {
    const { task } = this
    const { o } = task
    const changed = task.draft.changes.flatMap((c) => (c.after && !c.after.folder ? [c.after.path] : []))
    const inspect = async () => {
      const errors = [
        ...(await o.check(task.draft.sources, changed)),
        ...task.draft.sources
          .filter((f) => changed.includes(f.path))
          .flatMap((f) => [...nestedHooks(f), ...declaredGlobals(f, task.draft.sources)]),
      ]
      this.errors = errors
      o.guard()
    }
    await inspect()
    for (let round = 0; this.errors.length && round < 4; round++) {
      const fixes = autofix(task.draft.sources, this.errors, new Set(changed))
      if (!fixes.length) break
      for (const { path, text } of fixes) task.draft.amend(path, text)
      const notes = fixes.flatMap((f) => f.notes.map((note) => `${f.path}: ${note}`))
      o.activity(`Fixed without the model · ${notes.slice(0, 6).join(' · ')}`)
      task.log.jot('The server fixed ' + notes.join('; '))
      await inspect()
    }
  }
  hintsFor(list: Diagnostic[]) {
    const { sources } = this.task.draft
    return [
      ...new Set([
        ...list.flatMap((e) => [importHint(e, sources) ?? [], missingHint(e, sources) ?? []].flat()),
        ...callHints(list, sources).map((c) => c.hint),
        ...typeHints(list, sources),
        ...libraryFacts(list, this.declared),
      ]),
    ]
  }
  // Look up what the packages really declare for the names in the errors, so the model need not guess.
  private async lookUp() {
    const { o, draft } = this.task
    const want = wanted(this.errors, draft.sources)
    if (!o.runCommand || !want.packages.length || !(want.types.length || want.calls.length)) return
    try {
      const { output } = await o.runCommand(draft.sources, lookupCommand(want))
      this.declared = readLookup(output)
    } catch (e) {
      // It only adds facts. The repair goes on without them.
      if (!(e instanceof Problem)) logFault(e)
    }
    o.guard()
  }
}
