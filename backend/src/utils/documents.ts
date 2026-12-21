import * as Y from 'yjs'
import { edits, ensure, from64, to64, type Source, type Item } from '@rally/shared'
export type Live = { doc: Y.Doc; count: number }
export function restore(snapshot: string, patches: string[] = []): Live {
  const doc = new Y.Doc()
  doc.getText('source')
  for (const update of [snapshot, ...patches]) Y.applyUpdate(doc, from64(update))
  return { doc, count: patches.length }
}
export function encode(doc: Y.Doc) {
  return to64(Y.encodeStateAsUpdate(doc))
}
export function source(item: Item, live?: Live): Source {
  return { ...item, text: live?.doc.getText('source').toString() ?? '' }
}
export function stage(previous: Live | undefined, text: string, update?: string) {
  const doc = previous ? restore(encode(previous.doc)).doc : new Y.Doc()
  const field = doc.getText('source')
  const vector = Y.encodeStateVector(doc)
  if (update) {
    Y.applyUpdate(doc, from64(update))
    ensure(
      !doc.store.pendingDs && !doc.store.pendingStructs,
      'Missing earlier changes. Recover your copy.',
    )
    ensure(
      doc.share.size === 1 &&
        field._map.size === 0 &&
        field
          .toDelta()
          .every(
            (v: { insert: unknown; attributes?: unknown }) =>
              typeof v.insert === 'string' && !v.attributes,
          ),
      'Only plain text edits are supported',
    )
  } else
    doc.transact(() => {
      for (const e of edits(field.toString(), text).reverse()) {
        if (e.end > e.start) field.delete(e.start, e.end - e.start)
        if (e.value) field.insert(e.start, e.value)
      }
    })
  const delta = to64(Y.encodeStateAsUpdate(doc, vector))
  const snapshot = encode(doc)
  ensure(snapshot.length < 3800000, 'File history is full. Save a copy in a new file.')
  return {
    doc,
    delta,
    snapshot,
    count: previous && previous.count < 39 && delta.length < 180000 ? previous.count + 1 : 0,
  }
}
