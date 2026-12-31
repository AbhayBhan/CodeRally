import { ensure } from '@rally/shared'
import { BadReply } from '../budget.ts'
import { announcesEdits, readsForQuestion, requestsFileRead } from '../heuristics.ts'
import { brokenReply } from '../replies.ts'
import type { Task } from './task.ts'
import { again, inOrder, readTools, type Next, type Phase, type Turn } from './turn.ts'

// A longer request than this has many parts, however it is written.
export const longRequest = 1500

// Decide what the model's step means. Models often end a task too early, ask what they could look up,
// or announce work without doing it, so each rule catches one of these. The order matters.
export const readReply: Phase = (task, turn) =>
  inOrder(
    [
      parse,
      toolsFirst,
      readInsteadOfAsking,
      takeNotes,
      settleDetails,
      announcedWork,
      unfinishedAnswer,
      replyToTeam,
      noteProgress,
      emptyStep,
    ],
    task,
    turn,
  )

// Check the format of the step and start its entry in the log.
async function parse(task: Task, turn: Turn): Promise<Next> {
  const { o, calls } = task
  const response = turn.response as { kind?: string; next?: unknown } | null
  // Some models leave out the notes when they send work. The work itself is still complete.
  const working = ['continue', 'finish'].includes(response?.kind ?? '')
  const parsed = task.schema.safeParse(
    working ? { message: '', suggestion: '', ...(response as object) } : response,
  )
  turn.next = response?.next
  if (
    o.plan &&
    turn.final &&
    task.reading.stalled &&
    (!parsed.success || parsed.data.kind === 'continue' || parsed.data.tools.length)
  )
    return {
      kind: 'blocked',
      stopReason: 'The model did not return a final planning step.',
      reply: 'Rally stopped after inspecting the project. The plan is still pending.',
    }
  if (!parsed.success) {
    // Name the fields, never their values.
    const [issue] = parsed.error.issues
    const problem = new BadReply(
      'it was not a valid step (' + (issue.path.join('.') || 'step') + ': ' + issue.code + ')',
    )
    if (calls.askAgain(problem.detail, turn.callsLeft)) return again
    if (task.draft.changes.length) return await task.outcome.proposal(problem.message)
    throw problem
  }
  const { kind, tools, message, suggestion } = parsed.data
  if (
    ['ask', 'answer', 'plan'].includes(kind) &&
    !tools.length &&
    (!message.trim() || brokenReply(message))
  ) {
    const problem = 'its message was empty or unreadable'
    if (calls.askAgain(problem, turn.callsLeft)) return again
    if (task.draft.changes.length)
      return await task.outcome.proposal('The model did not finish its answer.')
    throw new BadReply(problem)
  }
  calls.usable()
  task.checks.answered = true
  task.correction = undefined
  turn.kind = kind
  turn.tools = tools
  turn.message = message
  turn.suggestion = suggestion
  task.log.begin({
    stage: turn.stage?.type,
    tokens: calls.spent,
    note: message.trim().slice(0, 600) || undefined,
    tools: tools.map(
      (t) =>
        t.tool +
        ('path' in t ? ' ' + t.path : '') +
        ('command' in t ? ' ' + t.command : '') +
        ('query' in t ? ' ' + JSON.stringify(t.query) : '') +
        ('name' in t ? ' ' + t.name : ''),
    ),
  })
}

// A question or an answer that comes with tools is not the end of the work: do those first.
function toolsFirst(_: Task, turn: Turn) {
  if (!turn.tools.length || !['ask', 'answer', 'plan'].includes(turn.kind)) return
  const edits = turn.tools.some((t) => !readTools.has(t.tool))
  if (edits && (turn.kind === 'answer' || turn.callsLeft === 1)) turn.kind = 'finish'
  else if (turn.callsLeft > 1) turn.kind = 'continue'
  else turn.tools = []
}

// It asked the team for files that it can read itself.
function readInsteadOfAsking(task: Task, turn: Turn) {
  const { paths } = task.draft
  if (turn.kind !== 'ask' || turn.tools.length || !requestsFileRead(turn.message, paths)) return
  if (!task.asked.has('files') && paths.length && turn.more) {
    task.asked.add('files')
    task.correction =
      'You can read project files yourself. The files you asked for are in this message. Ask the user only for decisions.'
    turn.tools = readsForQuestion(turn.message, paths).slice(0, task.remaining)
    turn.kind = 'continue'
    turn.message = ''
    return
  }
  // Keep genuine product questions if the model repeats the request.
  turn.message = turn.message
    .split('\n')
    .filter((line) => !requestsFileRead(line, paths))
    .join('\n')
    .trim()
  ensure(
    turn.message.includes('?'),
    'Rally could not finish inspecting the project. No changes applied.',
  )
}

function takeNotes({ draft, outcome }: Task, turn: Turn) {
  const { suggestion } = turn
  if (suggestion.trim() && suggestion.length <= 400 && !brokenReply(suggestion))
    outcome.suggestion = suggestion.trim()
  // An answer with edits already staged ends the task like a finish, so they are checked.
  if (turn.kind === 'answer' && draft.changes.length && !turn.tools.length) turn.kind = 'finish'
  if (turn.kind === 'finish') outcome.noteFinish(turn.message)
}

// A long request says what it wants, and one that reports a problem says all that the team can see. What
// is left open is Rally's to settle, so a question must be asked twice to reach the team.
async function settleDetails(task: Task, turn: Turn): Promise<Next> {
  const { problem, revisions } = task
  if (
    turn.kind !== 'ask' ||
    task.o.plan ||
    turn.tools.length ||
    task.asked.has('details') ||
    !(task.brief.length >= longRequest || problem) ||
    !turn.more
  )
    return
  task.asked.add('details')
  if (problem && !task.draft.changes.length) {
    if (!(await task.help.lookInto())) {
      task.files.reopen()
      task.correction =
        'The team reports a problem and cannot tell you more than what they see. Do not ask them what the code can tell you: start where it shows, follow the values through every function and helper they pass, and open those files now. Then fix the cause. Ask again only for something that only the team knows.'
    }
  } else if (!revisions.distribute(revisions.unchangedFiles(true), 3))
    task.correction =
      'The request is detailed, so do not ask about it. Where it leaves something open, keep what the project does now or choose what fits best, and say in message what you chose. Start with the edits now. Ask again only for something that you cannot do without the team, such as a secret or an account.'
  task.o.activity(
    problem
      ? 'Looking for the cause in the code instead of asking'
      : 'Settling the details itself instead of asking',
  )
  return again
}

// A question that asks nothing and announces edits is a step without its tools.
function announcedWork({ o }: Task, turn: Turn) {
  if (
    turn.kind === 'ask' &&
    !o.plan &&
    !turn.tools.length &&
    !turn.message.includes('?') &&
    announcesEdits(turn.message)
  )
    turn.kind = 'continue'
}

// An answer after edits that changed nothing may describe work that does not exist, and one
// that only announces edits has not made them.
async function unfinishedAnswer(task: Task, turn: Turn): Promise<Next> {
  const { o } = task
  if (turn.kind !== 'answer' || task.asked.has('edits') || !turn.more) return
  // Wording varies too much for a pattern to catch every reply that stops partway.
  const unfinished =
    task.reading.attempted ||
    (!o.plan &&
      (announcesEdits(turn.message) ||
        (
          await o.ask?.('ending', {
            request: task.brief.slice(-4000),
            reply: turn.message.slice(0, 4000),
          })
        )?.outcome === 'unfinished'))
  o.guard()
  if (!unfinished) return
  await askForEdits(task)
  return again
}

// Ask once for the edits after a step that ended the task without changing any file.
export async function askForEdits(task: Task) {
  const { revisions } = task
  if (revisions.distribute(revisions.unchangedFiles(true), 3)) return
  task.asked.add('edits')
  task.correction =
    'That step ended the task, but no file has changed: staged is empty, and edits from earlier requests are already part of the files. Return finish with the actual edits now. Use answer only if no edit is needed, and explain why.'
  task.o.activity('No file changed. Asking for a concrete change once.')
  if (task.problem) await task.help.lookInto()
}

// An answer, a question or a plan ends the task.
async function replyToTeam(task: Task, turn: Turn): Promise<Next> {
  const { kind, message } = turn
  if (kind !== 'answer' && kind !== 'ask' && kind !== 'plan') return
  if (task.draft.changes.length) {
    await task.checks.compile()
    if (!task.checks.errors.length) {
      const partial = await task.outcome.proposal('A question remains.')
      return { ...partial, reply: message + '\n\n' + partial.reply }
    }
    task.o.activity('Uncompilable draft discarded pending clarification')
  }
  return {
    kind,
    reply: (kind === 'answer' && task.reading.attempted ? '**No files changed.** ' : '') + message,
    suggestion: task.outcome.suggestion,
  }
}

// The first note is the plan, and the later ones say how far it is.
function noteProgress({ o, outcome }: Task, { kind, message }: Turn) {
  if (kind !== 'continue' || !message.trim() || brokenReply(message)) return
  const first = !outcome.progressNote
  outcome.progressNote = message.trim().slice(0, 600)
  o.activity((first ? 'Plan · ' : 'Progress · ') + outcome.progressNote)
}

// Some models announce the plan in a separate turn. Keep the current
// draft and observations, and allow a correction within the normal limits.
async function emptyStep(task: Task, turn: Turn): Promise<Next> {
  const { o, outcome, reading } = task
  if (turn.kind !== 'continue' || turn.tools.length || turn.stage) return
  if (turn.callsLeft === 1) return await outcome.proposal('Agent call limit reached.')
  // A second empty step: check the draft instead of stopping blind, so it is offered as a
  // partial draft when it passes, or stopped with its real errors when it fails.
  if (reading.empties && task.draft.changes.length)
    return await outcome.proposal('The model stopped sending actions.')
  if (reading.empties >= 2)
    return {
      kind: 'blocked',
      stopReason: 'The model stopped sending actions.',
      reply:
        (o.plan
          ? 'Rally stopped before the plan was finished.'
          : '**No files changed.** Rally stopped without making an edit, so your request is still open.') +
        (outcome.progressNote ? '\n\nIts last note, not verified: ' + outcome.progressNote : ''),
    }
  ensure(task.remaining > 0, 'Tool limit reached.')
  reading.empties++
  task.log.jot(
    'sent no tools, so nothing changed' +
      (turn.message.trim() ? '. Its plan: ' + turn.message.trim().slice(0, 160) : ''),
  )
  task.correction = o.plan
    ? 'The last continue step contained no tools. Request a read or search if needed, or return the completed plan, answer or question now.'
    : 'The last continue step contained no tools, so nothing happened. Send the next tool batch now, using finish for final edits. Do not repeat the plan or announce future work.'
  o.activity('The model returned no actions. Asking again.')
  if (reading.empties > 1) task.files.reopen()
  await task.help.lookInto()
  return again
}
