import type { Change, Source } from '@rally/shared'
import type { CallStage } from '../build-plan.ts'
import type { Check } from '../compile.ts'
import type { AskHelper } from '../helper.ts'
import type { Finding, Investigation } from '../investigate.ts'
import type { TaskContext } from '../memory.ts'
import type { Resolved } from '../packages.ts'

export type CommandOutput = {
  exitCode: number | null
  timedOut: boolean
  output: string
  install?: { command: string; exitCode: number | null; output: string }
  files: { path: string; text: string }[]
  deletes: string[]
  seconds: number
}
export type CommandObservation = Partial<
  Pick<CommandOutput, 'exitCode' | 'timedOut' | 'output' | 'install'>
> & {
  command: string
  changed?: string[]
  rejected?: string[]
  // Why the command was answered without running it.
  note?: string
}
export type Result = {
  // stopped: the task ended on a limit or failed check with an unfinished draft to continue from.
  kind: 'answer' | 'plan' | 'ask' | 'finish' | 'partial' | 'stopped' | 'blocked'
  reply: string
  suggestion?: string
  changes?: Change[]
  compiled?: string
  stopReason?: string
  remainingErrors?: string
  // The full failing check output of a stopped draft.
  checkOutput?: string
}
// What one model call cost, as Bedrock counted it.
export type Spent = { input: number; output: number }
// One step of a task's working log, kept for later turns of the conversation. It stays on the server.
export type Step = {
  note?: string
  // The kind of call, when it was not an ordinary step.
  stage?: string
  tools?: string[]
  saw?: unknown[]
  check?: string
  tokens?: Spent
}
export type Options = {
  plan: boolean
  base: Source[]
  scope: string[]
  context: TaskContext
  calls: number
  tools: number
  repairs: number
  // Send input, the whole state of the task as JSON, and return the step. final marks a step that must
  // end the task. A stage is a call with its own response format. used receives what the call cost.
  call: (
    input: string,
    options: {
      final: boolean
      stage?: CallStage
      act?: boolean
      used: (spent: Spent) => void
    },
  ) => Promise<unknown>
  // Tokens this task may still use.
  tokensLeft?: () => number
  // Ask a small, fast model to make one decision. Everything works without an answer.
  ask?: AskHelper
  // Have a second agent find something out in the code. Undefined when it found nothing.
  investigate?: (
    input: Pick<Investigation, 'question' | 'request' | 'errors' | 'sources'>,
  ) => Promise<Finding | undefined>
  outputTokens?: number
  check: Check
  // False for workspace projects, whose servers cannot be checked by bundling.
  verify?: boolean
  // Answer in one call without tools.
  chat?: boolean
  // Input tokens allowed per model call. Project files may use half of it.
  contextTokens: number
  // Workspace projects only: the current published version of an npm package, and its types package.
  resolvePackage?: (name: string) => Promise<Resolved>
  // Workspace projects only: the app's current status, console output and browser errors.
  readLogs?: () => Promise<unknown>
  // Workspace projects only: run a shell command in a private copy containing these files.
  runCommand?: (files: { path: string; text: string }[], command: string) => Promise<CommandOutput>
  // Workspace projects: the command that checks a draft, such as its typecheck, test and build
  // scripts, or undefined when the draft has none. Replaces bundling.
  verifyCommand?: (sources: Source[]) => string | undefined
  guard: () => void
  activity: (text: string) => void
  // Continue a stopped task: its saved draft, already rebased onto the current files, and the
  // check output it last failed with.
  resume?: Change[]
  resumeErrors?: string
  // True when the task passed its deadline, unlike a user cancellation.
  timedOut?: () => boolean
  // True when the user stopped the task. Nothing is kept then.
  cancelled?: () => boolean
  // Filled with this task's working log: each step's note, tools, what they returned and checks.
  steps?: Step[]
  // Review a passing draft against the request before offering it, and report the verdict.
  review?: boolean
}
