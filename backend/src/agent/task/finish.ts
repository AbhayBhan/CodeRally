import { entry } from '@rally/shared'
import { blankCanvas, promisesMore, severalParts, unconnected } from '../heuristics.ts'
import { focusPaths } from '../memory.ts'
import { askForEdits, longRequest } from './reply.ts'
import { changedLines, review } from './review.ts'
import type { Task } from './task.ts'
import { again, inOrder, type Next, type Phase, type Turn } from './turn.ts'

const app = 'src/App.tsx'
// A draft with fewer changed lines than this is reviewed only when the request has several parts.
const smallEdit = 120

// The model says it is done. Each of these looks for one way in which that may not be true and sends the
// task on when it is not. A draft that gets past all of them is offered to the team.
export const finish: Phase = async (task, turn) => {
  task.claimed = true
  const next = await inOrder(
    [
      nothingChanged,
      onlyPackages,
      workRemains,
      filesLeft,
      longFilesLeft,
      failsChecks,
      notConnected,
      emptyScreen,
      failsReview,
    ],
    task,
    turn,
  )
  return next ?? (await task.outcome.proposal())
}

// A finish that changed nothing is not done, whatever its message says. Ask once for the edits,
// then report plainly that no file changed.
async function nothingChanged(task: Task, turn: Turn): Promise<Next> {
  if (task.draft.changes.length) return
  if (!task.asked.has('edits') && turn.more) {
    await askForEdits(task)
    return again
  }
  const { ran } = task.workspace
  const commandsRun = ran.length ? '\n\nCommands run in a private copy: ' + ran.join(', ') + '.' : ''
  // Running commands can be the whole request, such as checking for updates.
  if (ran.length && !task.reading.attempted)
    return { kind: 'answer', reply: '**No files changed.** ' + turn.message.trim() + commandsRun }
  return {
    kind: 'blocked',
    stopReason: 'Rally finished without changing any file.',
    reply:
      '**No files changed.** Rally ended this task without making an edit, so your request is still open. Try again, or name the file or behavior to change.' +
      commandsRun,
  }
}

// Installing a package is rarely the whole task. Ask once for the code that uses it.
function onlyPackages(task: Task, turn: Turn): Next {
  const only = task.draft.changes.every((c) =>
    /^package(-lock)?\.json$/.test((c.after ?? c.before)!.path),
  )
  if (!only || task.asked.has('code') || !turn.more) return
  task.asked.add('code')
  task.correction =
    'Your finish only changed package.json or the lockfile. If the request also needs code that uses these packages, return finish with those edits now. If no code is needed, finish again without tools and explain why in message.'
  task.o.activity('Only package.json changed. Asking once for the code that uses the packages.')
  return again
}

// A finish whose note says more work follows is an intermediate batch. Keep its edits and ask
// for the rest before checking the draft, at most three times.
function workRemains(task: Task, turn: Turn): Next {
  const { outcome } = task
  if (outcome.unfinished >= 3 || !turn.more || !promisesMore(outcome.finishNote)) return
  outcome.unfinished++
  task.correction =
    'Your last finish said work remains: "' +
    outcome.finishNote.slice(0, 300) +
    '". Its edits are staged. Do the remaining parts of the request now. Use finish only when every requested part is done, and name in message any part you will not do and why.'
  task.o.activity('The model said work remains. Asking it to finish the request.')
  return again
}

// The files changed say more than the message about them. Ask for the rest as long as that helps.
function filesLeft(task: Task, turn: Turn): Next {
  if (!turn.more) return
  const { revisions } = task
  const left = revisions.unchangedFiles()
  if (revisions.distribute(left)) return again
  if (!left.length || left.length >= revisions.leftBefore) return
  revisions.leftBefore = left.length
  task.correction =
    'The request names these files, but your work so far does not change them, whatever your message says: ' +
    left.join(', ') +
    '. Only the files in staged have changed. Make their edits now. If one needs no change, say so in message and finish.'
  for (const path of left.slice(0, 6).toReversed()) task.files.inspect(path, true)
  task.o.activity(`Not changed yet: ${left.join(', ')}. Asking Rally to finish them.`)
  return again
}

const longFilesLeft: Phase = ({ revisions }, turn) =>
  turn.more && revisions.editTooLong() ? again : undefined

async function failsChecks(task: Task): Promise<Next> {
  await task.checks.compile()
  if (task.checks.errors.length) return again
  if (task.o.verify !== false) task.outcome.passed = task.draft.fork()
}

// New files compile on their own even when nothing uses them. When the page loads none of them,
// the feature is not visible at all, so ask once to connect it.
function notConnected(task: Task, turn: Turn): Next {
  if (task.o.verify === false || task.asked.has('connect') || !turn.more) return
  const created = task.draft.changes.flatMap((c) =>
    !c.before && c.after && !c.after.folder ? [c.after.path] : [],
  )
  const loose = unconnected(task.draft.sources, created)
  // Every file of a build was planned for a purpose.
  if (!loose.length || !(task.build || loose.length === created.length)) return
  task.asked.add('connect')
  task.correction =
    'The draft compiles, but the page never loads these new files, because no import leads to them from ' +
    entry +
    ': ' +
    loose.join(', ') +
    '. Import and render them where they belong, usually from src/App.tsx, then finish. If the request only asked for the files, finish again without tools.'
  if (task.build) reviseAgain(task, [app])
  task.o.activity('The page does not use the new files yet. Asking Rally to connect them.')
  return again
}

function emptyScreen(task: Task, turn: Turn): Next {
  if (task.o.verify === false || task.asked.has('canvas') || !turn.more) return
  const blank = blankCanvas(task.draft.sources)
  if (!blank || !task.draft.paths.includes(blank.path)) return
  task.asked.add('canvas')
  task.correction = `The screen would stay empty: ${blank.path} ${blank.problem}`
  task.files.inspect(blank.path, true)
  if (task.build) reviseAgain(task, [blank.path])
  task.o.activity('The scene would not show. Asking Rally to draw it.')
  return again
}

// Check a larger draft against the request, once. Items it does not implement go back to the model,
// and the verdict replaces the model's own account in the reply.
async function failsReview(task: Task, turn: Turn): Promise<Next> {
  const { outcome, brief } = task
  if (
    !task.o.review ||
    // Looking at the app again says more about this repair than its code.
    task.mustEdit ||
    task.asked.has('review') ||
    turn.callsLeft <= 1 ||
    !(
      task.build ||
      changedLines(task) >= smallEdit ||
      brief.length >= longRequest ||
      severalParts(brief)
    )
  )
    return
  task.asked.add('review')
  outcome.verdict = await review(task)
  const gaps = outcome.verdict?.filter((i) => i.status === 'missing' || i.status === 'partly') ?? []
  if (!gaps.length || turn.callsLeft <= 2 || !task.remaining) return
  outcome.redone = new Set(gaps.map((g) => g.item))
  outcome.reviewed = task.draft.version
  task.correction =
    'A review of your draft against the request found these items not done: ' +
    gaps.map((g) => g.item + (g.note ? ' (' + g.note + ')' : '')).join('; ') +
    '. Implement them now with small edits. If one is already done or cannot be done here, say so in message and finish.'
  task.files.clear()
  // The files it names are the ones to change, so asking for them would only cost a step.
  const about = gaps.map((g) => g.item + ' ' + g.note).join('\n')
  const affected = focusPaths({ request: about }, task.draft.paths).slice(0, 4)
  for (const path of affected.toReversed()) task.files.inspect(path, true)
  // Files this task wrote are written again with what is missing. Others are changed by edits.
  const wrote = task.draft.changes.flatMap((c) =>
    c.after && (!c.before || task.files.rewritten.has(c.after.path)) && task.fitsReply(c.after.text)
      ? [c.after.path]
      : [],
  )
  if (affected.length && affected.every((path) => wrote.includes(path))) reviseAgain(task, affected)
  task.o.activity(
    'Review against the request · ' +
      gaps.length +
      (gaps.length === 1 ? ' item' : ' items') +
      ' not done yet. Asking Rally to finish them.',
  )
  return again
}

// Have whole files written again with what the correction says is missing.
function reviseAgain({ revisions, correction }: Task, paths: string[]) {
  revisions.waiting = paths
  revisions.missing = correction
}
