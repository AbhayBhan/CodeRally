import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Post, Source } from '@rally/shared'
import { presentPost } from '../../backend/src/agent/replies.ts'

const css: Source = { id: 'css', folder: false, path: 'src/style.css', text: 'body{}' }
function block(text: string | null = 'body{color:green}', path = css.path) {
  return '```json\n' + JSON.stringify({ files: [{ path, text }] }) + '\n```'
}
const post: Post = {
  id: 'message',
  thread: 'thread',
  actor: { id: 'user', name: 'Test' },
  at: 1,
  prompt: 'restyle',
  mode: 'review',
  revision: 1,
  status: 'done',
  files: [css.path],
  reply: 'Tests passed.\n' + block() + '\n' + block() + '\u202f'.repeat(120),
  activity: ['Validated 0 file changes · No tests run'],
  changes: [],
}
const present = (data: Partial<Post> = {}, revision = 1) =>
  presentPost({ ...post, ...data }, revision, () => [css])
test('duplicate legacy CSS becomes a reviewable diff without modifying the record or project', () => {
  const view = present()
  assert.equal(view.status, 'review')
  assert.deepEqual(view.changes, [{ before: css, after: { ...css, text: 'body{color:green}' } }])
  assert.doesNotMatch(view.reply, /Tests passed|\s{80}|```/)
  assert.equal(css.text, 'body{}')
  assert.equal(post.status, 'done')
  assert.deepEqual(post.changes, [])
})
test('stale, conflicting, incomplete and out-of-scope recoveries never create edits', () => {
  assert.equal(present({}, 2).status, 'failed')
  for (const data of [
    { mode: 'auto' as const },
    { files: [] },
    { reply: block() + block('body{color:red}') },
    { reply: block() + block().slice(0, -5) },
    { reply: block(null).repeat(2) },
    { reply: block('new', 'src/new.css').repeat(2) },
  ]) {
    const view = present(data)
    assert.equal(view.status, 'failed')
    assert.deepEqual(view.changes, [])
  }
})
test('already applied posts describe only their recorded edits', () => {
  const app = { ...css, id: 'app', path: 'src/App.tsx' }
  const changes = [{ before: app, after: { ...app, text: 'updated' } }]
  const view = present({
    status: 'applied',
    reply: block().slice(0, -7),
    changes,
    activity: ['Validated 1 file changes · No tests run'],
  })
  assert.equal(view.status, 'applied')
  assert.match(view.reply, /App.tsx/)
  assert.doesNotMatch(view.reply, /style.css/)
  assert.deepEqual(view.changes, changes)
})
test('a single JSON example in a normal answer stays intact', () => {
  const reply = 'For example\n' + block()
  assert.equal(present({ reply }).reply, reply)
})
