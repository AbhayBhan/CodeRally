import { useEffect, useState, type ClipboardEvent } from 'react'
import { Eye, EyeOff, Plus, Trash2 } from 'lucide-react'
import { Icon } from '../ui/Icon'
import { Modal } from '../ui/Modal'
import { api } from '../../services/api'

type Secret = { name: string; value: string }
type Row = Secret & { key: number; shown: boolean }
let nextKey = 0
const row = (s: Secret): Row => ({ ...s, key: nextKey++, shown: false })
const plain = (rows: Row[]) =>
  JSON.stringify(rows.filter((r) => r.name.trim() || r.value).map((r) => [r.name.trim(), r.value]))

// Lines such as NAME=value or export NAME="value", as in a .env file.
function parseEnv(text: string): Secret[] {
  const out: Secret[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (!m) continue
    let value = m[2]
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1)
    out.push({ name: m[1], value })
  }
  return out
}

// Editors manage environment variables for the running app and shells. Values are encrypted on
// the server and never shown to viewers or to Rally.
export function Secrets({
  project,
  running,
  close,
}: {
  project: string
  running: boolean
  close: () => void
}) {
  const [rows, setRows] = useState<Row[]>()
  const [saved, setSaved] = useState('[]')
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    api<{ secrets: Secret[]; error?: string }>(project + '/secrets')
      .then((r) => {
        const list = r.secrets.map(row)
        setRows(list.length ? list : [row({ name: '', value: '' })])
        setSaved(plain(list))
        if (r.error) setError(r.error)
      })
      .catch((e) => setError((e as Error).message))
  }, [project])
  const update = (key: number, patch: Partial<Row>) => {
    setNote('')
    setRows((old) => old?.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  }
  // Pasting several NAME=value lines into a name adds them all.
  function paste(key: number, e: ClipboardEvent<HTMLInputElement>) {
    const parsed = parseEnv(e.clipboardData.getData('text'))
    if (!parsed.length || (parsed.length === 1 && !e.clipboardData.getData('text').includes('='))) return
    e.preventDefault()
    setNote('')
    setRows((old) => {
      const rest = (old ?? []).filter((r) => r.key !== key || r.name || r.value)
      const names = new Set(parsed.map((p) => p.name))
      return [...rest.filter((r) => !names.has(r.name.trim())), ...parsed.map(row)]
    })
  }
  async function save() {
    if (!rows) return
    const secrets = rows
      .filter((r) => r.name.trim() || r.value)
      .map((r) => ({ name: r.name.trim(), value: r.value }))
    setBusy(true)
    setError('')
    try {
      const r = await api<{ names: string[]; applied: boolean }>(project + '/secrets', { secrets })
      setSaved(plain(rows))
      setNote(
        'Saved ' +
          r.names.length +
          (r.names.length === 1 ? ' secret. ' : ' secrets. ') +
          (!r.applied
            ? 'The workspace did not respond, so they apply when it next starts.'
            : running
              ? 'The app restarted with the new values. Open a new shell to use them there.'
              : 'They apply the next time the app runs and in new shells.'),
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const changed = !!rows && plain(rows) !== saved
  return (
    <Modal title="Secrets" close={close} className="secrets">
      <p>
        Environment variables for the running app and shells, such as API keys. Read them in code with{' '}
        <code>process.env.NAME</code>. Values are encrypted, and hidden from viewers, Rally and project
        files. Paste lines from a .env file into a name to add several.
      </p>
      {!rows ? (
        <p>{error || 'Loading secrets…'}</p>
      ) : (
        <div className="secret-list">
          {rows.map((r) => (
            <div className="secret" key={r.key}>
              <input
                aria-label="Secret name"
                placeholder="NAME"
                value={r.name}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => update(r.key, { name: e.target.value })}
                onPaste={(e) => paste(r.key, e)}
              />
              <input
                aria-label={'Value of ' + (r.name || 'secret')}
                placeholder="Value"
                type={r.shown ? 'text' : 'password'}
                value={r.value}
                autoComplete="new-password"
                spellCheck={false}
                onChange={(e) => update(r.key, { value: e.target.value })}
              />
              <Icon
                label={r.shown ? 'Hide value' : 'Show value'}
                onClick={() => update(r.key, { shown: !r.shown })}
              >
                {r.shown ? <EyeOff /> : <Eye />}
              </Icon>
              <Icon
                label={'Remove ' + (r.name || 'secret')}
                onClick={() => {
                  setNote('')
                  setRows(rows.filter((x) => x.key !== r.key))
                }}
              >
                <Trash2 />
              </Icon>
            </div>
          ))}
        </div>
      )}
      {error && rows && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {note && <p role="status">{note}</p>}
      <div className="row">
        <button
          disabled={!rows}
          onClick={() => {
            setNote('')
            setRows([...(rows ?? []), row({ name: '', value: '' })])
          }}
        >
          <Plus />
          Add secret
        </button>
        <span className="grow" />
        <button onClick={close}>{changed ? 'Cancel' : 'Done'}</button>
        <button className="primary" disabled={!changed || busy} onClick={save}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Modal>
  )
}
