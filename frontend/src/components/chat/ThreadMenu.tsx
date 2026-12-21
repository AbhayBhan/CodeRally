import { useRef, useState, useEffect } from 'react'
import { Plus, ChevronDown, MessageSquare } from 'lucide-react'

// The conversation picker: the current title opens every conversation in this project, newest
// first, with who is in each and whether Rally is working there.
export function ThreadMenu({
  threads,
  current,
  running,
  here,
  choose,
  start,
}: {
  threads: { id: string; title: string; auto?: boolean }[]
  current: string
  running: (id: string) => boolean
  here: (id: string) => number
  choose: (id: string) => void
  start?: () => Promise<void>
}) {
  const [open, show] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) show(false)
    }
    const key = (e: KeyboardEvent) => e.key === 'Escape' && show(false)
    addEventListener('mousedown', away)
    addEventListener('keydown', key)
    return () => {
      removeEventListener('mousedown', away)
      removeEventListener('keydown', key)
    }
  }, [open])
  const active = threads.find((t) => t.id === current)
  return (
    <div className="thread row" ref={box}>
      <button
        className="thread-pick"
        data-thread={current}
        aria-label="Conversations"
        aria-expanded={open}
        onClick={() => show(!open)}
      >
        <MessageSquare />
        <span className="title">{active?.title ?? 'Conversation'}</span>
        <small>
          {threads.length} {threads.length === 1 ? 'conversation' : 'conversations'}
        </small>
        <ChevronDown />
      </button>
      {open && (
        <div className="thread-menu" role="menu">
          {start && (
            <button
              role="menuitem"
              className="new"
              onClick={() => {
                show(false)
                void start()
              }}
            >
              <Plus />
              New conversation
            </button>
          )}
          {threads.map((t) => (
            <button
              key={t.id}
              role="menuitemradio"
              aria-checked={t.id === current}
              className={t.id === current ? 'on' : ''}
              onClick={() => {
                show(false)
                choose(t.id)
              }}
            >
              {running(t.id) ? (
                <span className="live" title="Rally is working here" />
              ) : (
                <MessageSquare />
              )}
              <span className="title">{t.title}</span>
              {here(t.id) > 0 && <small>{here(t.id)} here</small>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
