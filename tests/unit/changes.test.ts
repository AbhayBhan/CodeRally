import test from 'node:test'
import assert from 'node:assert/strict'
import { limit, merge, reconcile, inverse, validateTree, action, path, type Source } from '@rally/shared'

const before: Source = {
  id: 'one',
  path: 'src/App.tsx',
  folder: false,
  text: 'Title\nEmpty state\nFooter',
}
const after = { ...before, text: 'Title\nEmpty state\nNew footer' }
const changes = [{ before, after }]
test('merges independent edits and undoes only the intended change', () => {
  const manual = { ...before, text: 'Header\nEmpty state\nFooter' }
  const { ready, conflicts } = reconcile([manual], changes)
  assert.equal(conflicts.length, 0)
  assert.equal(ready[0].after?.text, 'Header\nEmpty state\nNew footer')
  const later = { ...ready[0].after!, text: 'Header\nNo tasks yet\nNew footer' }
  assert.equal(reconcile([later], inverse(ready)).ready[0].after?.text, 'Header\nNo tasks yet\nFooter')
})
test('overlapping edits pause and explicit resolutions preserve the stable id', () => {
  assert.equal(merge('abc', 'aXc', 'aYc'), null)
  assert.equal(merge('abc', 'aXbc', 'aYbc'), null)
  const current = { ...before, text: 'Title\nEmpty state\nRewritten' }
  assert.equal(reconcile([current], changes).conflicts.length, 1)
  const result = reconcile([current], changes, {
    revision: 3,
    files: [{ id: before.id, path: before.path, text: 'Combined' }],
  })
  assert.deepEqual(result.ready, [{ before: current, after: { ...current, text: 'Combined' } }])
})
test('moved files retain identity and a concurrent deletion needs review', () => {
  const moved = { ...before, path: 'src/Page.tsx' }
  assert.equal(reconcile([moved], changes).ready[0].after?.path, moved.path)
  assert.equal(reconcile([], changes).conflicts.length, 1)
  assert.equal(reconcile([after], [{ before, after: null }]).conflicts.length, 1)
  assert.equal(reconcile([after], changes).ready.length, 0)
})
test('blocks traversal, unsupported roles, duplicate paths and oversized files', () => {
  for (const candidate of ['/file', 'a/../b', './a', 'a//b', 'node_modules/a', 'a\\b'])
    assert.equal(path.safeParse(candidate).success, false)
  assert.equal(action.safeParse({ type: 'invite', role: 'owner' }).success, false)
  assert.throws(() => validateTree([before, before]))
  assert.throws(() => validateTree([before, { ...before, path: before.path + '/nested' }]))
  assert.throws(() => validateTree([{ ...before, text: '🚀'.repeat(limit.fileBytes / 4 + 1) }]))
})
