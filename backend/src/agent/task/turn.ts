import type { z } from 'zod'
import type { Stage } from '../build-plan.ts'
import type { stepSchema, Draft, Tool } from '../tools.ts'
import type { Task } from './task.ts'
import type { Result } from './types.ts'

// A phase of a step, or one rule within a phase. It ends the step with again, ends the task with a
// result, or returns nothing, and then the next one takes over.
export const again = 'again'
export type Next = typeof again | Result | undefined
export type Phase = (task: Task, turn: Turn) => Next | void | Promise<Next | void>

export async function inOrder(phases: Phase[], task: Task, turn: Turn): Promise<Next> {
  for (const phase of phases) {
    const next = await phase(task, turn)
    if (next) return next
  }
}

// Tools that never change the draft.
export const readTools = new Set<string>([
  'read_file',
  'list_files',
  'search_files',
  'get_diff',
  'read_logs',
])

// One step of a task: a call to the model, its reply and what came of it. Each phase fills in its part.
export class Turn {
  readonly callsLeft: number
  // A step that has to end the task. Plan mode must answer once it starts repeating itself. An edit
  // keeps its tools until the last step.
  readonly final: boolean
  // How many tokens the reply should hold at most.
  target = 1
  // Set for a call with its own message and response format.
  stage?: Stage
  response: unknown
  kind: z.infer<ReturnType<typeof stepSchema>>['kind'] = 'continue'
  message = ''
  suggestion = ''
  tools: Tool[] = []
  // What the model says is left to do. Undefined when it did not say.
  next: unknown
  batch?: Batch
  constructor(
    private readonly task: Task,
    n: number,
  ) {
    this.callsLeft = task.o.calls - n
    this.final = this.callsLeft === 1 || (task.o.plan && task.reading.stalled)
  }
  // Whether another step can follow that may use tools.
  get more() {
    return this.callsLeft > 1 && this.task.remaining > 0
  }
  // A small call that fixes errors. It gives way to other ways of fixing them.
  get fixing() {
    return this.stage?.type === 'repair' || this.stage?.type === 'rewrite'
  }
}

// What the tools of a step did.
export type Batch = {
  // Every tool only read or searched.
  inspection: boolean
  // The draft before the first of them.
  checkpoint: Draft
  // The files that the step's message showed whole.
  seenWhole: Set<string>
  progress: Set<string>
  failureKey?: string
  discarded: boolean
  // Whether this step did more than re-read files, searches or diffs already in context.
  fresh: boolean
  // Set when an edit in this batch was skipped; a finish then waits for the resent edit.
  skippedEdit: boolean
  wrote: boolean
  // What this step did, for the log.
  did: string[]
}
