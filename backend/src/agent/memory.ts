import { appRequest } from './build-plan.ts'
import type { Step } from './orchestrator.ts'
import { randomUUID } from 'node:crypto'
import {
  ensure,
  lineChanges,
  type Change,
  type Post,
  type ProjectMemory,
  type User,
} from '@rally/shared'

export function updateMemories(
  current: ProjectMemory[] = [],
  user: User,
  text: string | null,
  edit?: { id: string; version: number },
  source?: string,
) {
  const old = current.find((m) => m.id === edit?.id)
  if (edit) ensure(old && old.version === edit.version, 'Memory changed. Check the latest version.', 409)
  const rest = current.filter((m) => m !== old)
  if (text === null) {
    ensure(old, 'Memory unavailable')
    return rest
  }
  text = text.trim()
  ensure(text && text.length <= 400, 'Use 1–400 characters per memory.')
  ensure(rest.length < 30, 'Project memory is full. Remove an old entry first.')
  ensure(!rest.some((m) => m.text.toLowerCase() === text!.toLowerCase()), 'Already in project memory.')
  return [
    {
      id: old?.id ?? randomUUID(),
      text,
      author: user,
      at: Date.now(),
      source: source ?? old?.source,
      sourcePrompt: old?.sourcePrompt,
      version: (old?.version ?? 0) + 1,
      previous: old
        ? [{ text: old.text, author: old.author, at: old.at }, ...(old.previous ?? [])].slice(0, 3)
        : [],
    },
    ...rest,
  ]
}

// Digests live on their original posts. Status is always read from the live record.
export function digest(p: Post) {
  return [
    p.prompt.slice(0, 240),
    p.plan ? 'Plan' : p.status === 'waiting' ? 'Question' : '',
    p.changes?.length
      ? p.changes.map((c) => (c.after ?? c.before)!.path).join(', ')
      : p.reply.slice(0, 360),
  ]
    .filter(Boolean)
    .join(' · ')
    .slice(0, 650)
}

function rank<T>(items: T[], text: (item: T) => string, query: string) {
  const words = new Set(
    query
      .toLowerCase()
      .match(/[\p{L}\p{N}_-]{3,}/gu)
      ?.slice(0, 50),
  )
  return items
    .map((item) => {
      const value = text(item).toLowerCase()
      return { item, score: [...words].filter((w) => value.includes(w)).length }
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item)
}

// Only carry a failed attempt into a follow-up by its author. Never replay
// discarded code, old edit permissions or a previous model's instructions.
const followUp =
  /\b(?:retry|again|still|continue|resume|same (?:problem|issue|error)|didn['’]?t work|not working|try once more)\b/i
const retryOnly = /^(?:please\s+)?(?:try again|retry|try once more)(?:\s+please)?[.!?\s]*$/i
const feedbackOnly =
  /^(?:(?:it|that)\s+)?(?:still\s+)?(?:not working(?: correctly)?|didn['’]?t work|broken|same (?:problem|issue|error))[.!?\s]*$/i
function retryContext(post: Post, recent: Post[]) {
  if (!followUp.test(post.prompt)) return
  const attempts = []
  const thread = recent.filter((p) => p.thread === post.thread && p.mode !== 'comment')
  for (const p of thread) {
    if (p.actor.id !== post.actor.id || p.status !== 'failed' || attempts.length === 3) break
    attempts.push(p)
  }
  const last = attempts[0]
  if (!last) return
  const paths = new Set<string>()
  for (const attempt of attempts) {
    for (const event of attempt.activity) {
      const match = /^(?:Edited|Replaced|Created|Deleted) (.+)$/.exec(event)
      if (match) paths.add(match[1])
    }
  }
  // A bare retry after failed writes refers to this author's edit, not an
  // earlier discussion. Never turn a new question into a mutation request.
  let editGoal: string | undefined
  if (
    (paths.size ||
      attempts.some((p) =>
        /response was interrupted|reached its output limit/i.test(p.activity.at(-1) ?? ''),
      )) &&
    retryOnly.test(post.prompt) &&
    post.mode !== 'plan' &&
    !post.reference &&
    !post.revisionOf &&
    attempts.every((a) => a.mode !== 'plan')
  ) {
    const task = attempts.find((p) => !retryOnly.test(p.prompt))
    const previous = thread[attempts.length]
    if (task && !feedbackOnly.test(task.prompt)) {
      if (paths.size || appRequest(task.prompt)) editGoal = task.prompt
    } else if (paths.size && previous?.actor.id === post.actor.id && previous.status === 'applied')
      editGoal = previous.prompt
  }
  const firstRead = last.activity.find((event) => event.startsWith('Read '))
  if (!paths.size && firstRead) paths.add(firstRead.slice(5))
  // Concrete reports can predate a terse follow-up or a build that compiled
  // but did not fix the reported behavior. Keep only same-file user feedback.
  const relatedReports = editGoal
    ? thread
        .slice(attempts.length, attempts.length + 10)
        .filter(
          (p) =>
            p.actor.id === post.actor.id &&
            (p.status === 'failed' || p.status === 'applied') &&
            p.prompt !== editGoal &&
            !retryOnly.test(p.prompt) &&
            !feedbackOnly.test(p.prompt) &&
            p.activity.some((event) => {
              const path = /^(?:Edited|Replaced|Deleted|Created) (.+)$/.exec(event)?.[1]
              return path && paths.has(path)
            }),
        )
        .slice(0, 2)
        .map((p) => p.prompt.slice(0, 500))
    : undefined
  return {
    editGoal,
    relatedReports,
    requests: attempts.reverse().map((p) => p.prompt.slice(0, 500)),
    reason: last.activity.at(-1)?.slice(0, 200),
    paths: [...paths].slice(0, 4),
    revision: last.revision,
    applied: false,
  }
}

// A past task's log for later requests: its notes, tools, command results and checks. The file text
// it read is left out, because the files have changed since and projectFiles holds them as they are.
function pastSteps(steps: unknown[] = []) {
  const kept = (steps as Step[]).map(({ note, tools, saw, check }) => {
    const commands = (saw as Record<string, any>[] | undefined)?.flatMap((s) =>
      s.tool === 'run_command' && s.command
        ? [
            {
              command: String(s.command).slice(0, 200),
              exitCode: s.result?.exitCode,
              output: String(s.result?.output ?? s.error ?? '').slice(-600) || undefined,
            },
          ]
        : [],
    )
    return {
      note,
      tools,
      commands: commands?.length ? commands : undefined,
      check: check?.slice(0, 600),
    }
  })
  return kept.length ? kept : undefined
}

export type TaskContext = {
  request: string
  selection?: string
  errors?: string
  reference?: unknown
  revision?: unknown
  // Workspace projects: the app's status, console and browser errors, and secret names.
  app?: unknown
  secrets?: string[]
  // Continuing a stopped task: its goal, why it stopped, its last progress note and remaining
  // check errors. Its draft is already staged.
  resume?: {
    goal: string
    // What the user said when continuing, if more than "continue".
    message?: string
    stoppedBecause?: string
    lastProgress?: string
    remainingErrors?: string
    reset?: string[]
    note: string
  }
} & Partial<ReturnType<typeof memoryContext>>

// Match exact filenames and component names locally. A short follow-up can
// also point to a path from the last attempt or the last applied proposal.
export function focusPaths(context: TaskContext, paths: string[]) {
  const { request, retry, recent } = context
  const text = request.toLowerCase()
  const words = new Set(text.match(/[\p{L}\p{N}_-]+/gu))
  const previous = recent?.at(-1)
  const scores = paths.map((path) => {
    const name = path.split('/').at(-1)!.toLowerCase()
    const stem = name.replace(/\.[^.]+$/, '')
    let score = 0
    if (text.includes(path.toLowerCase())) score = 5
    else if (text.includes(name)) score = 4
    else if (stem.length >= 4 && words.has(stem)) score = 3
    else if (retry?.paths.includes(path)) score = 2
    else if (followUp.test(request) && previous?.status === 'applied' && previous.reply?.includes(path))
      score = 1
    return { path, score }
  })
  const best = Math.max(0, ...scores.map((s) => s.score))
  return scores
    .filter((s) => best && s.score === best)
    .slice(0, 2)
    .map((s) => s.path)
}

// The conversation is sent in full, oldest first, like a chat transcript: every earlier turn in
// this thread with its request, reply and outcome, including team comments and failed attempts.
// When a request nears the context limit, fitRequest drops the oldest turns first, after the
// short digests of turns beyond the transcript window.
const transcriptTurns = 120
export function memoryContext(post: Post, recent: Post[], memories: ProjectMemory[] = []) {
  const thread = recent.filter((p) => p.thread === post.thread && p.status !== 'running')
  const notes = rank(memories, (m) => m.text, post.prompt)
    .slice(0, 10)
    .map((m) => m.text)
  const older = thread
    .slice(transcriptTurns)
    .filter((p) => p.mode !== 'comment' && !['cancelled', 'failed', 'rejected'].includes(p.status))
  const earlier = rank(older, (p) => p.digest ?? p.prompt, post.prompt)
    .slice(0, 20)
    .reverse()
  const retry = retryContext(post, recent)
  return {
    retry,
    projectGuidance: notes,
    earlier: retry?.editGoal
      ? []
      : earlier.map((p) => ({ status: p.status, summary: p.digest ?? digest(p) })),
    recent: thread
      .slice(0, retry?.editGoal ? 1 : transcriptTurns)
      .reverse()
      .map((p) => {
        // Unapplied attempts keep their outcome but never replay discarded text.
        const discarded = ['failed', 'cancelled', 'rejected'].includes(p.status)
        return {
          by: p.actor.name,
          mode: p.mode === 'comment' ? 'team comment' : p.mode,
          request: p.prompt.slice(0, 6000),
          reply: discarded ? undefined : p.reply.slice(0, 8000) || undefined,
          status: p.status,
          outcome: discarded ? p.activity.at(-1)?.slice(0, 300) : undefined,
          // What the task did: changed files with short diffs, commands and check results.
          work: p.summary,
          // Completed turns carry what they did. Failed attempts carry their outcome.
          steps: discarded ? undefined : pastSteps(p.steps),
        }
      }),
  }
}

// A bare request to continue the last stopped task.
export const continueOnly =
  /^(?:please\s+)?(?:continue|keep going|go on|carry on|resume|finish (?:it|the task|up))(?:\s+(?:please|from (?:there|where you (?:left off|stopped))))?[.!?\s]*$/i

// A compact record of a task's work for later turns: each changed file with its added and removed
// lines, the commands it ran and its last check. Capped so a long chat stays affordable.
export function workSummary(changes: Change[] = [], activity: string[] = [], limit = 1600) {
  const lines: string[] = []
  for (const { before, after } of changes) {
    const file = (after ?? before)!
    if (file.folder || /(^|\/)package-lock\.json$/.test(file.path)) continue
    if (!before) {
      lines.push('created ' + file.path + ' (' + after!.text.split('\n').length + ' lines)')
      continue
    }
    if (!after) {
      lines.push('deleted ' + file.path)
      continue
    }
    const { removed, added } = lineChanges(before.text, after.text)
    const quote = (lines: string[], sign: string, n: number) =>
      lines
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, n)
        .map((l) => sign + JSON.stringify(l.slice(0, 100)))
    const shown = [...quote(removed, '-', 2), ...quote(added, '+', 3)].join(' ')
    lines.push(
      (before.path !== after.path ? 'moved ' + before.path + ' to ' : 'edited ') +
        file.path +
        ' (+' +
        added.length +
        ' -' +
        removed.length +
        ' lines)' +
        (shown ? ': ' + shown : ''),
    )
  }
  for (const event of activity)
    if (
      /^Ran `/.test(event) ||
      /^(?:Checks (?:passed|failed)|Compilation failed|Private bundle compiled)/.test(event)
    )
      lines.push(event.split('\n')[0].slice(0, 200))
  let text = ''
  for (const line of lines) {
    if (text.length + line.length + 1 > limit) {
      text += (text ? '\n' : '') + '…'
      break
    }
    text += (text ? '\n' : '') + line
  }
  return text || undefined
}
