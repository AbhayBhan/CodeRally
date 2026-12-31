import { estimateTokens } from '../budget.ts'
import { BuildPlan, appRequest, freshApp } from '../build-plan.ts'
import { reportsProblem } from '../heuristics.ts'
import { focusPaths } from '../memory.ts'
import { Draft, stepSchema } from '../tools.ts'
import { Calls } from './call.ts'
import { DraftChecks } from './draft-checks.ts'
import { Help } from './help.ts'
import { WorkLog } from './log.ts'
import { OpenFiles } from './open-files.ts'
import { Outcome } from './outcome.ts'
import { Reading } from './reading.ts'
import { Repairs } from './repairs.ts'
import { Revisions } from './revisions.ts'
import type { Options } from './types.ts'
import { Workspace } from './workspace.ts'

// Longer files are changed by edits. Writing one again would fill the reply.
const longestRewrite = 600

// Things Rally asks the model for once in a task.
type Once = 'files' | 'details' | 'edits' | 'code' | 'connect' | 'canvas' | 'start' | 'review'

// The state of one task. Each part keeps what belongs to it and reaches the others through the task.
export class Task {
  // The private copy with the edits so far. Undoing a step replaces it, so never hold on to it.
  draft: Draft
  // A repair of an app that was seen broken has to change something, too.
  readonly mustEdit: boolean
  readonly schema: ReturnType<typeof stepSchema>
  // The files the request is about.
  readonly focus: string[]
  // What the team asked for.
  readonly brief: string
  // The request reports that something does not work.
  readonly problem: boolean
  readonly largeBuild: boolean
  readonly build?: BuildPlan
  readonly replyTokens: number

  readonly log: WorkLog
  readonly files: OpenFiles
  readonly reading: Reading
  readonly workspace: Workspace
  readonly checks: DraftChecks
  readonly repairs: Repairs
  readonly revisions: Revisions
  readonly help: Help
  readonly calls: Calls
  readonly outcome: Outcome

  stepNumber = 0
  // Tools the task may still use.
  remaining: number
  // What the model should do differently in its next step. Sent until a step comes back.
  correction: string | undefined
  // Whether the model called the draft complete. Once its errors are fixed, it goes on to review.
  claimed = false
  readonly asked = new Set<Once>()

  constructor(readonly o: Options) {
    this.draft = new Draft(o.base, o.scope)
    this.mustEdit = !!o.context.suspects?.length
    this.schema = stepSchema(o.plan, false, !!o.context.retry?.editGoal || this.mustEdit)
    this.focus = focusPaths(o.context, this.draft.paths)
    this.brief = o.context.resume?.goal ?? o.context.retry?.editGoal ?? o.context.request
    if (o.resume?.length && !o.plan && !o.chat) {
      const skipped = this.draft.restore(o.resume)
      o.activity(
        'Continuing from the unfinished draft · ' +
          (o.resume.length - skipped.length) +
          ' changed files' +
          (skipped.length ? ' · skipped read-only ' + skipped.join(', ') : ''),
      )
    }
    this.remaining = o.tools
    this.replyTokens = o.outputTokens ?? 6000
    this.largeBuild = !o.plan && appRequest(this.brief)
    // A continued build keeps its staged draft instead of planning file groups again.
    this.build =
      this.largeBuild &&
      !o.resume?.length &&
      !o.context.reference &&
      !o.context.revision &&
      !o.context.selection &&
      !o.context.errors &&
      o.calls >= 7 &&
      o.tools >= 15 &&
      freshApp(o.base, o.scope)
        ? new BuildPlan(!!o.resolvePackage, Math.floor(this.replyTokens * 0.6))
        : undefined
    this.problem = !o.plan && !this.build && reportsProblem(this.brief)
    this.log = new WorkLog(this)
    this.files = new OpenFiles(this)
    this.reading = new Reading()
    this.workspace = new Workspace(this)
    this.checks = new DraftChecks(this)
    this.repairs = new Repairs(this)
    this.revisions = new Revisions(this)
    this.help = new Help(this)
    this.calls = new Calls(this)
    this.outcome = new Outcome(this)
  }
  textOf(path: string) {
    return this.draft.sources.find((f) => f.path === path && !f.folder)?.text
  }
  // Room for project text in one request. Small context windows give it at most half.
  fileRoom(tokens: number) {
    return Math.min(tokens, Math.floor(this.o.contextTokens / 2))
  }
  // Whether a model can return this file whole, with room for changes, JSON escapes and its reasoning.
  fitsReply(text = '') {
    return (
      !!text &&
      text.split('\n').length <= longestRewrite &&
      estimateTokens(text) * 1.5 <= this.replyTokens
    )
  }
}
