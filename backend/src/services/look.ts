import { randomUUID } from 'node:crypto'
import timers from 'node:timers/promises'
import { pictureLimit, type Change, type Post, type Progress, type User, type View } from '@rally/shared'
import { isTestFile } from '../agent/test-output.ts'
import { workspaceFor, type Workspace } from '../runtime/workspace.ts'
import { askHelper } from './helper.ts'
import { emit, type Room } from './room.ts'

// Looking at the running app once changes are applied. The member's own open Webview takes the
// pictures. They are never stored or logged, because a page can show secrets.

export type Seen =
  | {
      verdict: 'works' | 'broken'
      // Whether the page itself proves the fault. Otherwise it is the vision model's opinion.
      proven: boolean
      sees: string
      problems: string[]
      errors: string[]
      scene?: string
    }
  // Why nobody looked.
  | { unchecked: string }

// How long the app may take to install and start, and a member's browser to answer. A hidden tab
// answers when the member comes back to it.
const startSeconds = 180
const answerSeconds = 600

const waiting = new Map<string, { peer: string; done: (view?: View) => void }>()
// A browser's answer. Only the connection that was asked may give it.
export function looked(peer: string, id: string, view?: View) {
  const ask = waiting.get(id)
  if (ask?.peer === peer) ask.done(view)
}

// The page is untrusted, so check that a picture really is one.
export function isPicture(url: string) {
  const type = /^data:image\/(jpeg|png);base64,/.exec(url)
  if (!type || url.length > pictureLimit) return false
  const body = url.slice(type[0].length)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return false
  const start = Buffer.from(body.slice(0, 16), 'base64').toString('hex')
  return start.startsWith(type[1] === 'png' ? '89504e470d0a1a0a' : 'ffd8ff')
}

// Whether the changes can show in the app at all.
export function visible(changes: Change[] = []) {
  return changes.some(({ before, after }) => {
    const { path, folder } = (after ?? before)!
    return (
      !folder &&
      !isTestFile(path) &&
      !/\.(?:md|txt)$|(?:^|\/)(?:docs?|\.[^/]+)\/|(?:^|\/)(?:package-lock\.json|LICENSE|\.[^/]+)$/i.test(
        path,
      )
    )
  })
}

const gameLibrary =
  /"(?:three|@react-three\/fiber|phaser|pixi\.js|@babylonjs\/core|babylonjs|playcanvas|p5|kaboom|excalibur)"\s*:/
function ask(r: Room, peer: string, signal: AbortSignal) {
  const manifest = r.sources().find((f) => f.path === 'package.json')?.text ?? ''
  const socket = r.peers.get(peer)?.socket
  const id = randomUUID()
  return new Promise<View | undefined>((resolve, reject) => {
    if (!socket) return resolve(undefined)
    const finish = (settle: () => void) => {
      waiting.delete(id)
      clearTimeout(timer)
      socket.off('close', closed)
      signal.removeEventListener('abort', stopped)
      settle()
    }
    const closed = () => finish(() => resolve(undefined))
    const cancel = () => emit(socket, { type: 'look' })
    const stopped = () => {
      cancel()
      finish(() => reject(signal.reason))
    }
    const timer = setTimeout(() => {
      cancel()
      closed()
    }, answerSeconds * 1000)
    socket.on('close', closed)
    signal.addEventListener('abort', stopped)
    waiting.set(id, { peer, done: (view) => finish(() => resolve(view)) })
    emit(socket, { type: 'look', id, game: gameLibrary.test(manifest) })
  })
}

// Starts the app if needed and waits until it serves a page. Returns the console when it stopped.
async function serving(w: Workspace, user: User, restarts: boolean, signal: AbortSignal) {
  if (!w.ready || !w.state.running) await w.run(user)
  // The workspace takes a moment to notice changed dependencies, then installs them and restarts.
  else await timers.setTimeout(restarts ? 5000 : 1000, undefined, { signal })
  const deadline = Date.now() + startSeconds * 1000
  while (Date.now() < deadline) {
    const { state, running, phase, port, exit } = w.state
    if (state !== 'ready') return { problem: 'the workspace stopped' }
    if (running && phase === 'run' && port) return {}
    if (!running && exit !== undefined) {
      const { console } = await w.logs()
      return exit
        ? { stopped: console?.slice(-1500) ?? '' }
        : { problem: 'the app does not keep running' }
    }
    await timers.setTimeout(500, undefined, { signal })
  }
  return { problem: 'the app did not open a page in time' }
}

// The vision model often misreads colors, such as white text on a dark button, and says so with confidence
// even when told not to judge them. What is missing or covered it sees far better.
const color =
  /\b(?:colou?r(?:s|ed)?|shades?|dark(?:er)?|light(?:er)?|black|white|gr[ae]y|red|green|blue|yellow|orange|purple|pink|brown)\b/i
const presence =
  /\b(?:missing|visible|blank|empty|cover(?:s|ed)?|cut off|overlap\w*|unreadable|hidden|absent|shown|screen|no|nothing)\b/i
export const onlyColor = (problem: string) => color.test(problem) && !presence.test(problem)

export async function lookAt(
  r: Room,
  post: Post,
  viewer: User,
  {
    signal,
    progress,
    spent,
  }: {
    signal: AbortSignal
    progress: (phase: Progress['phase']) => void
    spent: (tokens: { input: number; output: number }) => void
  },
): Promise<Seen> {
  // Without an open editor there is nobody to show the page to.
  const peers = [...r.peers].filter(([, p]) => p.user.id === viewer.id).map(([id]) => id)
  if (!peers.length) return { unchecked: 'the project was not open in a browser' }
  const w = workspaceFor(r)
  progress('starting')
  const restarts = !!post.changes?.some((c) => (c.after ?? c.before)!.path.endsWith('package.json'))
  const { problem, stopped } = await serving(w, viewer, restarts, signal)
  if (problem) return { unchecked: problem }
  if (stopped !== undefined)
    return {
      verdict: 'broken',
      proven: true,
      sees: 'The app stopped right after it started.',
      problems: [],
      errors: [stopped],
    }
  progress('looking')
  let view: View | undefined
  // The newest connection first: it is the tab most likely in use.
  for (const peer of peers.toReversed()) if ((view = await ask(r, peer, signal))) break
  const images = view?.pictures.filter(isPicture)
  if (!view || !images?.length) return { unchecked: 'no Webview was open' }
  const errors = view.errors.map((e) => w.hide(e))
  const described = await askHelper(post.actor.id, 'see', {}, { signal, seconds: 45, spent, images })
  const answer =
    described &&
    (await askHelper(
      post.actor.id,
      'judge',
      {
        request: (post.repair?.request ?? post.goal ?? post.prompt).slice(0, 3000),
        pictures: described.pictures,
        text: w.hide(view.text).slice(0, 1000),
        errors: errors.map((e) => e.slice(0, 300)),
      },
      { signal, seconds: 45, spent },
    ))
  if (!answer) return { unchecked: 'the picture could not be read' }
  const faults = answer.problems
    .map((p) => p.trim().slice(0, 300))
    .filter((p) => p && !onlyColor(p))
    .slice(0, 4)
  const proven = !!view.fault
  return {
    // A complaint about colors alone is no complaint.
    verdict: proven || faults.length || !answer.problems.length ? answer.verdict : 'works',
    proven,
    sees: answer.sees.trim().slice(0, 600),
    problems: faults,
    errors,
    scene: view.scene && w.hide(view.scene),
  }
}

// What the reply says about the app itself.
export function report(seen: Seen, repairs: number) {
  if ('unchecked' in seen) return `**Not checked in the running app:** ${seen.unchecked}.`
  if (seen.verdict === 'works')
    return (
      `**Seen in the running app:** ${seen.sees}` +
      (seen.proven && seen.errors.length
        ? `\n- The browser reported an error: ${seen.errors[0].split('\n')[0].slice(0, 200)}`
        : '')
    )
  return [
    `**Seen in the running app, ${seen.proven ? 'not working yet' : 'may not be right'}:** ${seen.sees}`,
    ...seen.problems.map((p) => '- ' + p),
    ...(repairs && seen.proven
      ? [`\n${repairs === 1 ? 'One repair' : repairs + ' repairs'} did not fix it.`]
      : []),
  ].join('\n')
}
