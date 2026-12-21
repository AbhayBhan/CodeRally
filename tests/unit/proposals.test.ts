import { test } from 'node:test'
import assert from 'node:assert/strict'
import { changesFor } from '../../backend/src/agent/proposals.ts'
import { reconcile, type Source } from '@rally/shared'
const app: Source = { id: 'app', path: 'src/App.tsx', folder: false, text: 'Hello' }
const secret: Source = { id: 'private', path: 'notes.txt', folder: false, text: 'Excluded' }
const propose = (files: unknown[]) =>
  changesFor(JSON.stringify({ files }), [app, secret], { files: [app.path] })

test('invalid edits reject the entire proposal without altering the base', () => {
  assert.throws(() =>
    propose([
      { path: app.path, text: 'Hi' },
      { path: secret.path, text: null },
    ]),
  )
  assert.throws(() => propose([{ path: '../file.ts', text: 'invalid' }]))
  assert.throws(() =>
    propose([
      { path: app.path, text: 'Hi' },
      { path: app.path, text: 'Hello' },
    ]),
  )
  assert.equal(app.text, 'Hello')
})
test('multi-file proposals retain existing ids and normalize line endings', () => {
  const edits = propose([
    { path: app.path, text: 'Hi\r\n' },
    { path: 'src/style.css', text: 'body{}' },
  ])
  assert.equal(edits[0].after?.text, 'Hi\n')
  assert.equal(edits[0].after?.id, app.id)
  assert.equal(edits[1].before, null)
  assert.ok(edits[1].after?.id)
})
test('resolving a new-file collision explicitly keeps the current file identity', () => {
  const proposed = propose([{ path: 'src/new.ts', text: 'AI' }])
  const current = { ...app, path: 'src/new.ts', id: 'human' }
  assert.equal(reconcile([current], proposed).conflicts.length, 1)
  const resolved = reconcile([current], proposed, {
    revision: 3,
    files: [{ id: proposed[0].after!.id, path: current.path, text: 'combined' }],
  })
  assert.deepEqual(resolved.ready, [{ before: current, after: { ...current, text: 'combined' } }])
})
