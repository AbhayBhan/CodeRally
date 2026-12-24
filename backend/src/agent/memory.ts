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
  type Source,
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

// The files that an app seen broken most likely owes it to: named by an error, then by what was seen,
// then the ones that put the page together.
export function suspects(
  files: Pick<Source, 'path' | 'text' | 'folder'>[],
  seen: string,
  errors: string,
) {
  const words = new Set(seen.toLowerCase().match(/[a-z]{4,}/g))
  const score = ({ path, text }: { path: string; text: string }) => {
    const name = path.split('/').at(-1)!
    const parts = name
      .replace(/\.[^.]+$/, '')
      .split(/(?=[A-Z])|[-_.]/)
      .map((part) => part.toLowerCase())
    return (
      (errors.includes(name) ? 8 : 0) +
      (parts.some((part) => words.has(part)) ? 4 : 0) +
      (/<canvas|\.render\(|<Canvas|createRoot|export default/.test(text) ? 2 : 0)
    )
  }
  return files
    .filter((f) => !f.folder && /\.(?:[cm]?[jt]sx?|css|html|vue|svelte)$/.test(f.path))
    .sort((a, b) => score(b) - score(a))
    .map((f) => f.path)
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

// A past task's log for later requests, one short line for each step: its note, what it did, how its
// commands ended and what the checks found. The files have changed since, so no code is kept.
export function stepLines(steps: unknown[] = [], limit = 10) {
  const lines = (steps as Step[]).flatMap(({ note, tools, saw, check }) => {
    const commands = ((saw ?? []) as Record<string, any>[]).flatMap((s) =>
      s.tool === 'run_command' && s.command && s.result?.exitCode !== undefined
        ? [
            `\`${String(s.command).slice(0, 100)}\` exit ${s.result.exitCode}: ` +
              String(s.result.output ?? '')
                .trim()
                .slice(-200),
          ]
        : [],
    )
    const parts = [
      tools
        ?.filter((t) => !t.startsWith('run_command'))
        .join(', ')
        .slice(0, 200),
      ...commands,
      check && 'checks: ' + check.slice(0, 240),
      note?.slice(0, 200),
    ]
    const line = parts.filter(Boolean).join(' — ').replace(/\s+/g, ' ')
    return line ? [line] : []
  })
  return lines.length ? lines.slice(-limit) : undefined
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
  // A repair after looking at the running app: the files the broken result came from, likeliest first.
  suspects?: string[]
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
    // What the stopped attempt did, one line per step.
    log?: string[]
  }
} & Partial<ReturnType<typeof memoryContext>>

// Match exact filenames and component names locally. A short follow-up can
// also point to a path from the last attempt or the last applied proposal.
export function focusPaths(context: TaskContext, paths: string[]) {
  const { request, retry, recent, suspects } = context
  if (suspects?.length) return suspects.filter((path) => paths.includes(path)).slice(0, 12)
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
  // A request that names files gets all of them, in the order it names them.
  const place = (path: string) => {
    const at = [path.toLowerCase(), path.split('/').at(-1)!.toLowerCase()].map((n) => text.indexOf(n))
    return Math.min(...at.map((n) => (n < 0 ? Infinity : n)))
  }
  return best >= 4
    ? scores
        .filter((s) => s.score >= 4)
        .sort((a, b) => place(a.path) - place(b.path))
        .slice(0, 8)
        .map((s) => s.path)
    : scores
        .filter((s) => best && s.score === best)
        .slice(0, 2)
        .map((s) => s.path)
}

// The conversation goes along with every step, so only its last turns keep their full text, oldest
// first: request, reply, outcome and what Rally did. Older turns are shortened to one line each, and
// still older ones to the digests that fit this request best. Chat answers from the conversation
// itself, so it keeps more.
const fullTurns = { chat: 8, task: 3 }
const shortTurns = 12
export function memoryContext(post: Post, recent: Post[], memories: ProjectMemory[] = []) {
  const thread = recent.filter((p) => p.thread === post.thread && p.status !== 'running')
  const notes = rank(memories, (m) => m.text, post.prompt)
    .slice(0, 10)
    .map((m) => m.text)
  const full = post.mode === 'chat' ? fullTurns.chat : fullTurns.task
  const settled = (p: Post) =>
    p.mode !== 'comment' && !['cancelled', 'failed', 'rejected'].includes(p.status)
  const older = rank(
    thread.slice(full + shortTurns).filter(settled),
    (p) => p.digest ?? p.prompt,
    post.prompt,
  )
    .slice(0, 8)
    .reverse()
  const retry = retryContext(post, recent)
  const line = (p: Post) => ({
    status: p.status,
    summary: (p.digest ?? digest(p)).slice(0, 300),
  })
  return {
    retry,
    projectGuidance: notes,
    earlier: retry?.editGoal
      ? []
      : [...older, ...thread.slice(full, full + shortTurns).reverse()].map(line),
    recent: thread
      .slice(0, retry?.editGoal ? 1 : full)
      .map((p, i) => {
        // Unapplied attempts keep their outcome but never replay discarded text.
        const discarded = ['failed', 'cancelled', 'rejected'].includes(p.status)
        // The last turn matters most: a follow-up usually refers to it.
        const room = post.mode === 'chat' ? 5000 : i ? 1200 : 3500
        return {
          by: p.repair ? 'Rally, after looking at the running app' : p.actor.name,
          mode: p.mode === 'comment' ? 'team comment' : p.mode,
          request: p.prompt.slice(0, room),
          reply: discarded ? undefined : p.reply.slice(0, room) || undefined,
          status: p.status,
          outcome: discarded ? p.activity.at(-1)?.slice(0, 300) : undefined,
          // What the task did: changed files with short diffs, commands and check results.
          work: p.summary?.slice(0, i ? 700 : 1600),
          steps: discarded || i > (post.mode === 'chat' ? 3 : 0) ? undefined : stepLines(p.steps),
        }
      })
      .reverse(),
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
