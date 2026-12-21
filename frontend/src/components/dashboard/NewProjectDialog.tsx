import { useState } from 'react'
import type { Template } from '@rally/shared'
import { api } from '../../services/api'
import { Modal } from '../ui/Modal'

const choices: { id: Template; title: string; detail: string; workspace?: boolean }[] = [
  {
    id: 'react',
    title: 'React · instant',
    detail: 'TypeScript bundle preview in the browser. No install step.',
  },
  {
    id: 'vite',
    title: 'React + Vite',
    detail: 'Vite dev server in a workspace. Install any npm package.',
    workspace: true,
  },
  {
    id: 'node',
    title: 'Node.js + Express',
    detail: 'API server, static site and node --test tests, with terminals.',
    workspace: true,
  },
]

// Creates a project from a template and opens it.
export function NewProjectDialog({
  close,
  fail,
  workspaces,
}: {
  close: () => void
  fail: (m: string) => void
  workspaces: boolean
}) {
  const [name, rename] = useState('')
  const [template, pick] = useState<Template>('react')
  const [busy, wait] = useState(false)
  return (
    <Modal title="New project" close={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          wait(true)
          try {
            const { id } = await api<{ id: string }>('projects', { name: name.trim(), template })
            location.assign('/p/' + id)
          } catch (err) {
            fail((err as Error).message)
            wait(false)
          }
        }}
      >
        <input
          required
          autoFocus
          maxLength={80}
          aria-label="Project name"
          placeholder="Project name"
          value={name}
          onChange={(e) => rename(e.target.value)}
        />
        <fieldset className="templates">
          <legend>Template</legend>
          {choices
            .filter((c) => workspaces || !c.workspace)
            .map((c) => (
              <label key={c.id} className={template === c.id ? 'picked' : ''}>
                <input
                  type="radio"
                  name="template"
                  checked={template === c.id}
                  onChange={() => pick(c.id)}
                />
                <span>
                  <b>{c.title}</b>
                  <small>{c.detail}</small>
                </span>
              </label>
            ))}
        </fieldset>
        <div className="row end">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button disabled={busy || !name.trim()} className="primary">
            Create project
          </button>
        </div>
      </form>
    </Modal>
  )
}
