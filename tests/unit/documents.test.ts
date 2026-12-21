import test from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { from64, to64 } from '@rally/shared'
import { stage, restore, encode } from '../../backend/src/utils/documents.ts'
test('offline peers converge after concurrent edits, replay and reconnect', () => {
  const base = stage(undefined, 'hello')
  const a = restore(base.snapshot),
    b = restore(base.snapshot)
  const vector = Y.encodeStateVector(base.doc)
  a.doc.getText('source').insert(0, 'A ')
  b.doc.getText('source').insert(5, ' B')
  const edits = [a, b].map((peer) => to64(Y.encodeStateAsUpdate(peer.doc, vector)))
  const one = stage(base, '', edits[0]),
    two = stage(one, '', edits[1])
  const cold = restore(base.snapshot, [one.delta, two.delta])
  assert.equal(cold.doc.getText('source').toString(), 'A hello B')
  Y.applyUpdate(a.doc, from64(two.delta))
  assert.equal(encode(a.doc), encode(cold.doc))
  assert.equal(stage(two, '', edits[0]).snapshot, two.snapshot)
})
test('AI edits use the same Yjs updates and preserve relative cursors', () => {
  const file = stage(undefined, 'one two')
  const text = file.doc.getText('source')
  const cursor = Y.createRelativePositionFromTypeIndex(text, 4)
  const next = stage(file, 'zero one two')
  Y.applyUpdate(file.doc, from64(next.delta))
  assert.equal(Y.createAbsolutePositionFromRelativePosition(cursor, file.doc)?.index, 9)
  assert.equal(text.toString(), 'zero one two')
})
test('unexpected document roots never mutate a committed snapshot', () => {
  const base = stage(undefined, 'original')
  const other = new Y.Doc()
  other.getMap('metadata').set('role', 'owner')
  assert.throws(() => stage(base, '', encode(other)))
  assert.equal(encode(base.doc), base.snapshot)
})
