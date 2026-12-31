import { ensure, entry, type Diagnostic } from '@rally/shared'
import { estimateTokens } from '../budget.ts'
import type { Stage } from '../build-plan.ts'
import { callHints } from '../declarations.ts'
import { importedFiles, importHint, syntaxError, withoutStrictMode } from '../heuristics.ts'
import type { Draft } from '../tools.ts'
import { typesIn } from '../view.ts'
import type { Task } from './task.ts'

// The whole files a search for a cause may read, in tokens.
const mendFiles = 16_000

// How a draft that fails its checks gets fixed: by a small repair, by writing a file again, or by
// looking for the cause in whole files. It also decides when a repair is undone and when to give up.
export class Repairs {
  // The draft before the repair being checked, to go back to when the repair made things worse.
  undo: { draft: Draft; errors: Diagnostic[]; rewrote?: string[] } | undefined
  // Files whose last repair was undone or missed, and how often each file was rewritten.
  readonly stubborn = new Set<string>()
  readonly rewrites = new Map<string, number>()
  // Steps left that look for a cause in whole files: at once when the running app is broken, and one
  // time when small repairs do not get a draft past its checks.
  mends: number
  // The cause it named last, and the files it asked to see.
  guess = ''
  toShow: string[] = []
  private mended: boolean
  // The draft whose repair did not work out. A normal step, with every tool, takes over.
  private missedAt = -1
  // Repairs in a row that did not help, and failed checks so far. Only repairs that do not help count
  // toward the limit.
  private attempts = 0
  private failed = 0
  // The fewest errors any check of this draft left. Falling below it is progress.
  private fewest = Infinity
  // How many errors the last check found.
  private lastCount: number
  private hadSyntax = false
  constructor(private readonly task: Task) {
    this.mends = task.mustEdit ? 3 : 0
    this.mended = task.mustEdit
    // A continued draft was checked before.
    this.lastCount = task.checks.checked < 0 ? Infinity : task.checks.errors.length
  }
  // Compare a failed check with the one before. False when the last repair was undone.
  judge(counts: boolean) {
    const { task } = this
    const { errors, survived } = task.checks
    // Fewer errors, or only new ones, means the last repair worked. TypeScript reports no type errors
    // until the syntax is right, so meeting them for the first time is progress whatever their number.
    const syntax = errors.some((e) => syntaxError.test(e.message))
    const before = this.undo
    this.undo = undefined
    // New declarations in a rewritten file can add errors to its callers, which come next. What
    // matters then is whether the file itself got better.
    const own = (list: Diagnostic[]) =>
      list.filter((e) => before!.rewrote!.includes(e.path ?? '')).length
    const better = before?.rewrote && own(errors) < own(before.errors)
    if (
      before &&
      (syntax
        ? !this.hadSyntax
        : !this.hadSyntax && !better && errors.length > this.lastCount + (before.rewrote ? 0 : 2))
    ) {
      task.o.activity('That repair made it worse. Undoing it.')
      task.log.jot(
        `That repair caused ${errors.length} errors, such as ${errors[0].message.slice(0, 100)}, so it was undone`,
      )
      for (const path of new Set(before.errors.flatMap((e) => e.path ?? []))) this.stubborn.add(path)
      const version = task.draft.version + 1
      task.draft = before.draft
      task.draft.version = version
      task.checks.restore(before.errors)
      this.failed++
      this.attempts++
      this.limit()
      return false
    }
    if (this.hadSyntax && !syntax) {
      this.attempts = this.failed = 0
      this.fewest = Infinity
    } else if (counts) {
      this.failed++
      // Only repairs in a row that do not help count toward the limit.
      if (errors.length < this.fewest) this.attempts = 0
      else if (!better && errors.length >= this.lastCount && survived.length) this.attempts++
    }
    if (!syntax) this.fewest = Math.min(this.fewest, errors.length)
    this.hadSyntax = syntax
    this.lastCount = errors.length
    if (counts) this.limit()
    return true
  }
  // Ends the task after too many repairs, but only once whole files did not help either.
  private limit() {
    const { o, checks } = this.task
    if (this.attempts < o.repairs && this.failed <= o.repairs * 4) return
    ensure(
      !this.mended && !o.plan && checks.errors.some((e) => e.path),
      'Compilation failed after the allowed repairs.',
    )
    this.mended = true
    this.mends = 2
    this.attempts = o.repairs - 1
    this.failed = Math.min(this.failed, o.repairs * 4 - 2)
    o.activity('Small repairs did not help. Reading the whole files once.')
  }
  missed(stage: Stage) {
    this.missedAt = this.task.draft.version
    if (stage.type === 'rewrite') for (const path of stage.paths) this.rewrites.set(path, 2)
  }
  // Whether a small request with only the errors and the code around them can fix the draft. Without a
  // place in the code, or when a file is missing, the model needs the whole picture.
  repairable() {
    const { o, draft, checks } = this.task
    if (o.plan || !checks.failing || this.missedAt === draft.version) return false
    const paths = new Set(draft.paths)
    const fixed = new Set(draft.readOnlyPaths)
    return checks.errors.every(
      (e) =>
        e.path &&
        paths.has(e.path) &&
        !fixed.has(e.path) &&
        (!/Cannot find module '\.|Could not resolve|Cannot import/.test(e.message) ||
          !!importHint(e, draft.sources)),
    )
  }
  // Files to write again as a whole. The model is good at writing a file and poor at patching one in many
  // places, so this is for files with several errors, or whose small repair did not work. Only files this
  // task wrote qualify: anyone else's code is changed by edits alone.
  rewritable() {
    const { task } = this
    const { o, draft, checks } = task
    if (o.plan || !checks.failing) return []
    const mine = new Map(
      draft.changes.flatMap(({ before, after }) =>
        after && !after.folder && (!before || task.files.rewritten.has(after.path))
          ? [[after.path, after.text] as const]
          : [],
      ),
    )
    const heavy = checks.errorPaths().filter((path) => {
      const text = mine.get(path)
      if (!task.fitsReply(text) || (this.rewrites.get(path) ?? 0) >= 2) return false
      const own = checks.errors.filter((e) => checks.blamed(e) === path)
      return (
        own.length >= 4 ||
        this.stubborn.has(path) ||
        (this.missedAt === draft.version && own.length > 0) ||
        (checks.survived.length > 0 && own.some((e) => syntaxError.test(e.message)))
      )
    })
    // A file comes after those it imports, whose declarations may still change.
    const first = heavy.filter(
      (path) =>
        !importedFiles(draft.sources, path).some((used) => used !== path && heavy.includes(used)),
    )
    let room = Math.min(task.replyTokens * 0.7, 8000) / (task.calls.overflows + 1)
    return (first.length ? first : heavy).filter((path, i) => {
      room -= estimateTokens(mine.get(path)!) * 1.2
      return !i || room > 0
    })
  }
  // Whole files, so that the cause can be followed from one to the next. The likeliest come first.
  mendPaths() {
    const { task } = this
    const { draft, checks } = task
    const likely =
      task.mustEdit && !draft.changes.length
        ? (task.o.context.suspects ?? [])
        : [
            ...checks.errorPaths(),
            ...typesIn(checks.errors, draft.sources).map((t) => t.path),
            ...callHints(checks.errors, draft.sources).map((c) => c.path),
          ]
    let room = task.fileRoom(mendFiles)
    return [...new Set([...this.toShow, ...likely])].filter((path) => {
      const text = task.textOf(path)
      const cost = text ? estimateTokens(text) : Infinity
      if (cost > room) return false
      room -= cost
      return true
    })
  }
  // The page said that the app started twice. That needs no model.
  startsTwice() {
    const { task } = this
    const { o, draft } = task
    if (
      !task.mustEdit ||
      task.asked.has('start') ||
      !/holds \d+ large canvases/.test(o.context.errors ?? '')
    )
      return
    task.asked.add('start')
    const start = task.textOf(entry)
    const text = start && !draft.readOnlyPaths.includes(entry) && withoutStrictMode(start)
    if (!text) return
    draft.know([entry])
    return {
      cause: `StrictMode in ${entry} started the app twice, and the canvas of the first start covered the second.`,
      see: [],
      edits: [{ path: entry, match: '', text }],
    }
  }
}
