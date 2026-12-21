import { useEffect, useState } from 'react'
import { Copy, UserMinus, Eye, X } from 'lucide-react'
import type { Invitation } from '@rally/shared'
import { api } from '../../services/api'
import { useLive, type Live } from '../../services/live'
import { Avatar } from '../ui/Avatar'
import { Icon } from '../ui/Icon'
import { Modal } from '../ui/Modal'
import { when } from '../../utils/format'
export function Team({
  live,
  owner,
  close,
  follow,
}: {
  live: Live
  owner: boolean
  close: () => void
  follow: (id: string) => void
}) {
  const { people, project, peer, posts } = useLive(live)
  const [links, set] = useState<Invitation[]>([]),
    [role, choose] = useState<Invitation['role']>('editor'),
    [url, show] = useState(''),
    [copied, copy] = useState(false)
  const load = () =>
    api<Invitation[]>(live.id + '/invites')
      .then(set)
      .catch(live.fail)
  useEffect(() => {
    if (owner) void load()
  }, [owner])
  return (
    <Modal title="Project team" close={close}>
      {owner && (
        <>
          <p>Single-use invite · expires in 24 hours</p>
          <div className="row">
            <select
              value={role}
              aria-label="Invitation role"
              onChange={(e) => choose(e.target.value as Invitation['role'])}
            >
              <option value="editor">Editor</option>
              <option value="viewer">Viewer</option>
            </select>
            <button
              className="primary"
              onClick={async () => {
                const result = await live.act({ type: 'invite', role })
                if (result?.url) {
                  show(result.url)
                  copy(false)
                  void load()
                }
              }}
            >
              Create link
            </button>
          </div>
          {url && (
            <div className="row">
              <input
                aria-label="Invitation URL"
                readOnly
                value={url}
                onFocus={(e) => e.target.select()}
              />
              <Icon
                label={copied ? 'Copied' : 'Copy invite'}
                onClick={() =>
                  navigator.clipboard
                    .writeText(url)
                    .then(() => copy(true))
                    .catch(live.fail)
                }
              >
                <Copy />
              </Icon>
            </div>
          )}
          {links.map((i) => (
            <div className="row" key={i.id}>
              <small>
                {i.role} · expires {when(i.expires)}
              </small>
              <Icon
                label="Revoke invitation"
                onClick={async () => {
                  await live.act({ type: 'revoke', id: i.id })
                  show('')
                  void load()
                }}
              >
                <X />
              </Icon>
            </div>
          ))}
          <hr />
        </>
      )}
      {project!.members.map((m) => {
        const online = people.filter((o) => o.user === m.id)
        return (
          <div className="member" key={m.id}>
            <div className="row">
              <Avatar user={m} />
              <b className="truncate">{m.name}</b>
              {online.length > 0 && <span className="signal ready" />}
              <div className="grow" />
              {owner && m.role !== 'owner' ? (
                <>
                  <select
                    aria-label={'Role for ' + m.name}
                    value={m.role}
                    onChange={(e) =>
                      live.act({ type: 'member', id: m.id, role: e.target.value as Invitation['role'] })
                    }
                  >
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                  </select>
                  <Icon
                    label={'Remove ' + m.name}
                    onClick={() => live.act({ type: 'member', id: m.id, role: null })}
                  >
                    <UserMinus />
                  </Icon>
                </>
              ) : (
                <small>{m.role}</small>
              )}
            </div>
            {online.map((o) => (
              <div key={o.peer} className="row">
                <small>
                  {posts.some((p) => p.status === 'running' && p.actor.id === m.id)
                    ? 'Waiting on AI'
                    : o.editing
                      ? 'Editing'
                      : 'Reading'}{' '}
                  · {project!.items.find((f) => f.id === o.file)?.path ?? 'Workspace'} ·{' '}
                  {project!.threads.find((t) => t.id === o.thread)?.title}
                </small>
                {o.peer !== peer && !o.following && (
                  <button onClick={() => follow(o.peer)}>
                    <Eye />
                    Follow
                  </button>
                )}
              </div>
            ))}
          </div>
        )
      })}
    </Modal>
  )
}
