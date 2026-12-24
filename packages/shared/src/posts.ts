import type { User } from './accounts.ts'
import type { Change } from './project.ts'

// What is happening right now: the model's current step in a running task, or, once its changes are
// applied, Rally starting the app and looking at it.
export type Progress = { phase: 'thinking' | 'writing' | 'starting' | 'looking'; path?: string }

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
  // A repair that Rally started itself, after it saw the running app was broken: which attempt it is,
  // what the user had asked for, and the tokens that request used before.
  // the files the work so far changed, by ID, and what earlier repairs took for the cause.
  repair?: { round: number; request: string; spent: number; files?: string[]; tried?: string[] }
  selection?: string
  errors?: string
  activity: string[]
  // Set only while it happens. Never stored.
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
