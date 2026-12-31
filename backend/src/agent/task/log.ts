import { bytes } from '@rally/shared'
import { trimResults } from '../budget.ts'
import type { Task } from './task.ts'
import type { Step } from './types.ts'

// A task's log stays under this many characters; the oldest steps go first.
const stepLogChars = 150_000
// One tool result sent to the model, in characters of JSON. Longer results are cut.
const resultChars = 24_000
// All results of one step.
const resultBytes = 36_000

type Observation = { tool: string; path?: string; [key: string]: unknown }

// What the task did: a line per step for the model, the results of the last step, and the full working
// log for later turns of the conversation.
export class WorkLog {
  // Everything this task did, one line per step. It replaces the earlier messages, which are never sent
  // again, so it has to say what changed, what each command returned and what the checks found.
  readonly journal: string[]
  // What the last step's tools returned. The next message sends it once.
  results: Observation[] = []
  omitted = 0
  // The entry of the current step.
  private step: Step | undefined
  private logged = 0
  constructor(private readonly task: Task) {
    this.journal = task.o.context.resume?.log?.slice(-12) ?? []
  }
  jot(line: string) {
    this.journal.push(line.replace(/\s+/g, ' ').slice(0, 360))
    if (this.journal.length > 40) this.journal.splice(1, 1)
  }
  // Start the entry of a new step, whose message has sent the last results.
  begin(step: Step) {
    this.results = []
    this.omitted = 0
    this.step = step
    this.record(step)
  }
  remember(value: Observation) {
    const { results } = this
    const item = JSON.stringify(value)
    results.push(
      item.length > resultChars
        ? {
            tool: value.tool,
            path: value.path,
            start: value.start,
            end: value.end,
            query: value.query,
            command: value.command,
            excerpt: item.slice(0, resultChars - 500),
            truncated: true,
          }
        : value,
    )
    while (results.length > 1 && bytes(JSON.stringify(results)) > resultBytes) {
      trimResults(results, this.task.focus)
      this.omitted++
    }
    this.saw(value)
  }
  record(entry: Step) {
    const { steps } = this.task.o
    if (!steps) return
    steps.push(entry)
    this.logged += JSON.stringify(entry).length
    while (steps.length > 1 && this.logged > stepLogChars)
      this.logged -= JSON.stringify(steps.shift()).length
  }
  // The working log: what each step said, called, saw and checked. Writes keep only their path and
  // whether they changed anything; long results are cut.
  private saw(value: Observation) {
    if (!this.task.o.steps) return
    const write = ['create_file', 'write_file', 'edit_file', 'delete_file'].includes(value.tool)
    const kept = write
      ? {
          tool: value.tool,
          path: value.path,
          ...(value.error
            ? { error: value.error }
            : (value.result as { unchanged?: boolean })?.unchanged
              ? { unchanged: true }
              : { staged: true }),
        }
      : JSON.stringify(value).length <= 6000
        ? value
        : {
            tool: value.tool,
            path: value.path,
            command: value.command,
            excerpt: JSON.stringify(value.result ?? value).slice(0, 6000),
            truncated: true,
          }
    if (!this.step) this.record((this.step = { note: 'Before the first step', saw: [] }))
    this.step.saw ??= []
    this.step.saw.push(kept)
    this.logged += JSON.stringify(kept).length
  }
}
