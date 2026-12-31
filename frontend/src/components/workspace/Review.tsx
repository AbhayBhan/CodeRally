import { useState } from 'react'
import { diffLines } from 'diff'
import { inverse, reconcile, type Change, type Post, type History, type Resolution } from '@rally/shared'
import { Modal } from '../ui/Modal'
import { when } from '../../utils/format'
import { useLive, type Live } from '../../services/live'
import { Check, Undo2, MessageCircle } from 'lucide-react'
export function Diff({ changes }: { changes: Change[] }) {
  return (
    <>
      {changes.map(({ before, after }) => {
        const parts = diffLines(before?.text ?? '', after?.text ?? '', {
          timeout: 60,
          maxEditLength: 2500,
        })
        return (
          <details key={(before ?? after)!.id} open={changes.length === 1}>
            <summary>
              {before?.path ?? 'New'} → {after?.path ?? 'Deleted'}
            </summary>
            {!parts ? (
              <div className="split">
                <pre>{before?.text}</pre>
                <pre>{after?.text}</pre>
              </div>
            ) : (
              <pre className="diff">
                {parts.map((s, i) => (
                  <span className={s.added ? 'added' : s.removed ? 'removed' : ''} key={i}>
                    {s.value}
                  </span>
                ))}
              </pre>
            )}
          </details>
        )
      })}
    </>
  )
}
export type Inspect = { post: Post } | { entry: History }
export function Review({
  live,
  inspect,
  close,
  write,
  thread,
  revise,
}: {
  live: Live
  inspect: Inspect
  close: () => void
  write: boolean
  thread: (id: string) => void
  revise: (post: Post) => void
}) {
  const { project: p, posts } = useLive(live)
  const post =
    'post' in inspect ? (posts.find((v) => v.id === inspect.post.id) ?? inspect.post) : undefined
  const entry = 'entry' in inspect ? inspect.entry : undefined
  const changes = entry?.changes ?? post?.changes ?? []
  const [undo, preview] = useState(false),
    [busy, set] = useState(false)
  const [fixes, fix] = useState<Resolution>({ files: [], revision: p!.revision })
  const current = p!.items.map((f) => ({ ...f, text: live.text(f.id) }))
  const incoming = undo ? inverse(changes) : changes
  const { conflicts, ready } = reconcile(current, incoming)
  const pending = post && ['conflict', 'review'].includes(post.status)
  const apply = async (yes: boolean) => {
    set(true)
    const resolution = conflicts.length ? fixes : { revision: p!.revision, files: [] }
    const result = await live.act(
      entry
        ? { type: 'undo', id: entry.id, resolution }
        : { type: 'review', id: post!.id, apply: yes, resolution },
    )
    set(false)
    if (result && !result.conflicts) close()
  }
  const author = entry ?? post!
  return (
    <Modal
      title={undo ? 'Preview undo' : entry ? 'Change details' : 'Review changes'}
      wide
      close={close}
    >
      <p>
        {author.actor.name} · {when(author.at)}{' '}
        {author.reviewer && ' · Reviewed by ' + author.reviewer.name}
      </p>
      <p>{entry?.label ?? post?.prompt}</p>
      {pending || undo ? (
        <>
          <Diff changes={ready} />
          {conflicts.map(({ before, after }) => {
            const original = (before ?? after)!
            const now =
              current.find((f) => f.id === original.id) ?? current.find((f) => f.path === after?.path)
            const chosen = fixes.files.find((f) => f.id === original.id)
            const choose = (text: string | null, path = after?.path ?? original.path) =>
              fix({
                revision: p!.revision,
                files: [
                  ...(fixes.revision === p!.revision ? fixes.files : []).filter(
                    (f) => f.id !== original.id,
                  ),
                  { id: original.id, text, path },
                ],
              })
            return (
              <section className="conflict" key={original.id}>
                <h3>Conflict · {original.path}</h3>
                <div className="split">
                  <div>
                    Current<pre>{now?.text ?? '(deleted)'}</pre>
                  </div>
                  <div>
                    Proposed<pre>{after?.text ?? '(delete)'}</pre>
                  </div>
                </div>
                <div className="row">
                  <button onClick={() => choose(now?.id === original.id ? now.text : null, now?.path)}>
                    Keep current
                  </button>
                  <button onClick={() => choose(after?.text ?? null)}>Use proposal</button>
                </div>
                {chosen && (
                  <>
                    {chosen.text === null ? (
                      <p>{now?.id === original.id ? 'Delete file' : 'Skip change'}</p>
                    ) : (
                      <>
                        <input
                          aria-label="Resolved path"
                          value={chosen.path}
                          onChange={(e) => choose(chosen.text, e.target.value)}
                        />
                        <textarea
                          aria-label="Resolved source"
                          rows={7}
                          value={chosen.text}
                          onChange={(e) => choose(e.target.value, chosen.path)}
                        />
                      </>
                    )}
                  </>
                )}
              </section>
            )
          })}
          {fixes.files.length > 0 && fixes.revision !== p!.revision && (
            <button onClick={() => fix({ files: [], revision: p!.revision })}>
              Project changed · Reset resolutions
            </button>
          )}
        </>
      ) : (
        <Diff changes={changes} />
      )}
      <div className="row review-actions">
        {author.thread && (
          <button onClick={() => thread(author.thread!)}>
            <MessageCircle />
            Thread
          </button>
        )}
        <span className="grow" />
        {write && pending && (
          <>
            <button disabled={busy} onClick={() => apply(false)}>
              Reject
            </button>
            <button onClick={() => revise(post)}>Request revision</button>
          </>
        )}
        {write && entry && !undo && (
          <button onClick={() => preview(true)}>
            <Undo2 />
            Preview undo
          </button>
        )}
        {write && (undo || pending) && (
          <button
            className="primary"
            disabled={
              busy ||
              (fixes.files.length > 0 && fixes.revision !== p!.revision) ||
              conflicts.some((c) => !fixes.files.some((f) => f.id === (c.before ?? c.after)!.id))
            }
            onClick={() => apply(true)}
          >
            <Check />
            {busy ? 'Working…' : undo ? 'Restore' : 'Apply changes'}
          </button>
        )}
      </div>
    </Modal>
  )
}
