import type { User } from './accounts.ts'
import type { Change } from './project.ts'

// What the model is doing in the current step of a running task.
export type Progress = { phase: 'thinking' | 'writing'; path?: string }

// A message in a conversation: a request to Rally, its reply and its result, or a comment.
export type Post = {
  id: string
  thread: string
  actor: User
  at: number
  prompt: string
  reply: string
  model?: string
  // chat answers from the conversation alone, without reading or changing files.
  mode: 'review' | 'auto' | 'plan' | 'chat' | 'comment'
  projectRead?: boolean
  scope?: string[]
  reference?: string
  plan?: boolean
  suggestion?: string
  suggestionStatus?: 'saved' | 'dismissed'
  digest?: string
  compiled?: string
  partial?: boolean
  // A task that stopped before finishing keeps its draft in changes; Continue resumes from it.
  resumable?: boolean
  // The request a continued task works toward, when its prompt is only "continue".
  goal?: string
  // A stopped task's last failing check output, so Continue starts from the actual errors.
  remaining?: string
  // What the task did, for Rally's memory of the conversation: changed files with short diffs,
  // commands and check results.
  summary?: string
  // Server only: the task's working log, each step's note, tools, results and checks. Later
  // turns of the conversation carry it. Never sent to browsers.
  steps?: unknown[]
  calls?: number
  retries?: number
  status:
    | 'running'
    | 'waiting'
    | 'comment'
    | 'review'
    | 'conflict'
    | 'applied'
    | 'rejected'
    | 'cancelled'
    | 'failed'
    | 'done'
  files: string[]
  revisionOf?: string
  selection?: string
  errors?: string
  activity: string[]
  // Set only while a model call runs. Never stored.
  progress?: Progress
  changes?: Change[]
  reviewer?: User
  revision: number
  tokens?: number
  // Largest single request in this task: input tokens sent, the model's window and cached input,
  // and the share of that request taken by each part, in tokens.
  context?: {
    used: number
    window: number
    cached?: number
    parts?: { instructions: number; files: number; conversation: number; work: number; other: number }
  }
}
