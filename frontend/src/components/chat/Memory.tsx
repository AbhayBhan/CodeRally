import { useState } from 'react'
import { Pencil, Trash2 } from 'lucide-react'
import type { ProjectMemory } from '@rally/shared'
import { Icon } from '../ui/Icon'
import { Modal } from '../ui/Modal'
import { when } from '../../utils/format'
import { type Live, useLive } from '../../services/live'

export function Memory({ live, write, close }: { live: Live; write: boolean; close: () => void }) {
  const { project } = useLive(live)
  const [editing, edit] = useState<ProjectMemory>()
  const [removing, remove] = useState<string>()
  const [text, set] = useState('')
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  function select(m?: ProjectMemory) {
    edit(m)
    set(m?.text ?? '')
    remove(undefined)
    fail('')
  }
  async function save(m?: ProjectMemory, value: string | null = null) {
    wait(true)
    const result = await live.act(
      m
        ? { type: 'memory', id: m.id, version: m.version, text: value }
        : { type: 'remember', text: value! },
    )
    if (result) select()
    else fail(live.state.error)
    wait(false)
  }
  return (
    <Modal title="Project memory" close={close}>
      <p>
        Shared with the team. Rally uses relevant guidance across conversations in this project. Keep
        secrets out.
      </p>
      {write && (
        <small>
          In chat, use /remember followed by guidance, or /forget followed by its exact text. These
          commands use no AI calls.
        </small>
      )}
      {write && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void save(editing, text.trim())
          }}
        >
          <textarea
            aria-label="Memory text"
            value={text}
            onChange={(e) => set(e.target.value)}
            required
            maxLength={400}
            rows={3}
            placeholder="For example, use sentence case for headings."
          />
          <div className="row end">
            {editing && (
              <button type="button" onClick={() => select()}>
                Cancel
              </button>
            )}
            <button className="primary" disabled={busy || !text.trim()}>
              {editing ? 'Save memory' : 'Add memory'}
            </button>
          </div>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {project?.memories?.map((m) => (
        <div className="memory" key={m.id}>
          <div className="row">
            <div className="grow">{m.text}</div>
            {write && (
              <>
                <Icon label="Edit memory" onClick={() => select(m)}>
                  <Pencil />
                </Icon>
                <Icon label="Remove memory" onClick={() => remove(m.id)}>
                  <Trash2 />
                </Icon>
              </>
            )}
          </div>
          <small>
            {m.author.name} · {when(m.at)}
            {m.source ? ' · From chat' : ''}
          </small>
          {m.source && (
            <details>
              <summary>Source message</summary>
              {m.sourcePrompt ?? m.source}
            </details>
          )}
          {!!m.previous?.length && (
            <details>
              <summary>Previous versions</summary>
              {m.previous.map((v, i) => (
                <p key={i}>
                  {v.text}{' '}
                  <small>
                    {v.author.name} · {when(v.at)}
                  </small>
                </p>
              ))}
            </details>
          )}
          {removing === m.id && (
            <div className="row end">
              <button onClick={() => remove(undefined)}>Cancel</button>
              <button disabled={busy} className="danger" onClick={() => save(m)}>
                Remove for everyone
              </button>
            </div>
          )}
        </div>
      ))}
      {!project?.memories?.length && <p className="muted">No shared guidance yet.</p>}
    </Modal>
  )
}
