import { type Post, type Source, type Change } from '@rally/shared'
import { changesFor } from './proposals.ts'

// Earlier model replies sometimes included an escaped copy of a file proposal,
// even if the actual structured result contained no edits.
const patchStart = /\{\s*"files"\s*:\s*\[\s*\{\s*"(?:path|text)"\s*:/
const repeatedWhitespace = /\s{80,}/u
export function brokenReply(text: string) {
  return patchStart.test(text) || repeatedWhitespace.test(text)
}

function paths(changes: Change[]) {
  return changes.map((c) => '`' + (c.after ?? c.before)!.path + '`').join(', ')
}

function recoverFiles(post: Post, sources: Source[]) {
  const blocks = Array.from(post.reply.matchAll(/```json[ \t]*\r?\n([\s\S]*?)\r?\n```/gi))
  // Only recover complete, identical proposals for existing files from the original
  // selection. No creating, deleting, guessing missing text, or merging partial sets.
  if (blocks.length < 2 || blocks.length !== post.reply.split(patchStart).length - 1) return []
  const raw = blocks[0][1].trim()
  if (!blocks.every((b) => b[1].trim() === raw)) return []
  try {
    const changes = changesFor(raw, sources, post)
    if (changes.some((c) => !c.before || !c.after)) return []
    return changes
  } catch {
    return []
  }
}

// Read-only projection for legacy records. The same check runs again on approval.
export function presentPost(post: Post, revision: number, sources: () => Source[]): Post {
  if (
    post.mode === 'comment' ||
    !post.activity.some((a) => /^Validated \d+ file changes · No tests run$/.test(a)) ||
    !patchStart.test(post.reply)
  )
    return post
  // Leave ordinary examples in answers alone.
  if (
    !post.changes?.length &&
    !repeatedWhitespace.test(post.reply) &&
    post.reply.split(patchStart).length < 3
  )
    return post
  const activity = post.activity.filter((a) => !a.startsWith('Validated '))
  if (post.changes?.length) {
    const action = post.status === 'applied' ? 'Applied' : 'Proposed'
    return {
      ...post,
      reply:
        action +
        ' changes to ' +
        paths(post.changes) +
        '. The original reply included extra file content outside the proposal.',
      activity: [...activity, 'Showing only the recorded file changes. No tests were run.'],
    }
  }
  if (post.status !== 'done') return post
  if (post.mode === 'review' && post.revision === revision) {
    const changes = recoverFiles(post, sources())
    if (changes.length)
      return {
        ...post,
        changes,
        status: 'review',
        reply:
          'Recovered a proposed edit to ' +
          paths(changes) +
          ' from duplicate file content in the original reply.',
        activity: [...activity, 'Recovered for review only. No tests were run.'],
      }
  }
  return {
    ...post,
    status: 'failed',
    reply: 'The original reply contained misplaced file edits. No files changed.',
    activity: [...activity, 'Ask again using the latest project files.'],
  }
}
