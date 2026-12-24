import { useRef, useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { modelLabel, type Limit, type Post } from '@rally/shared'
import { compact } from '../../utils/format'

// The context meter: how full the model's window was on the largest request of the last task,
// what filled it, and what this chat has spent. Hover or click for details.
export function ContextMeter({
  used,
  size,
  measured,
  parts,
  spent,
  steps,
  today,
  model,
}: {
  used: number
  size: number
  measured: boolean
  parts?: NonNullable<Post['context']>['parts']
  spent: number
  steps: number
  today: Limit[]
  model?: string
}) {
  const [at, place] = useState<DOMRect | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const show = () => place(trigger.current?.getBoundingClientRect() ?? null)
  // The panel is placed once when it opens, so close it when the window resizes. The composer
  // does not move when the message list scrolls.
  useEffect(() => {
    if (!at) return
    const close = () => place(null)
    addEventListener('resize', close)
    return () => removeEventListener('resize', close)
  }, [at])
  const percent = Math.min(100, (used / size) * 100)
  const rows: [string, number][] = parts
    ? [
        ['Project files', parts.files],
        ["This task's work", parts.work],
        ['Conversation', parts.conversation],
        ['Instructions', parts.instructions],
        ['Other', parts.other],
      ]
    : []
  return (
    <span className="meter-wrap" onMouseEnter={show} onMouseLeave={() => place(null)}>
      <button
        ref={trigger}
        type="button"
        className="context-meter"
        aria-label="Context window details"
        aria-expanded={!!at}
        onClick={() => (at ? place(null) : show())}
        onBlur={() => place(null)}
      >
        <span className="window">
          <i style={{ width: Math.max(2, percent) + '%' }} />
          {(measured ? '' : '~') + compact(used)} / {compact(size)}
        </span>
        {spent > 0 && <span className="spent"> {compact(spent)} spent</span>}
      </button>
      {at &&
        // Rendered at the top level: panels clip or transform fixed elements inside them.
        createPortal(
          <div
            className="meter-pop"
            role="tooltip"
            style={{
              left: Math.max(8, Math.min(at.left, innerWidth - 296)),
              bottom: innerHeight - at.top + 8,
            }}
          >
            <b>Context window</b>
            <p>
              {measured
                ? 'The largest request in the last task held '
                : 'The next request should hold about '}
              {used.toLocaleString()} of {size.toLocaleString()} tokens ({percent.toFixed(1)}%).
            </p>
            {rows.length > 0 && (
              <>
                <div className="meter-bar">
                  {rows.map(([label, n], i) => (
                    <i key={label} className={'p' + i} style={{ width: (n / used) * 100 + '%' }} />
                  ))}
                </div>
                <ul>
                  {rows.map(([label, n], i) => (
                    <li key={label}>
                      <i className={'p' + i} />
                      {label}
                      <span>{compact(n)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {spent > 0 && (
              <p>
                Spent in this chat: {spent.toLocaleString()} tokens over {steps} model steps. Every step
                sends the context again, so spending grows much faster than the window.
              </p>
            )}
            {today.length > 0 && (
              <>
                <b>Used today</b>
                <ul>
                  {today.map((limit) => (
                    <li key={limit.scope}>
                      {limit.scope === 'you'
                        ? 'You'
                        : limit.scope === 'company'
                          ? modelLabel(model ?? '') + ', your company'
                          : 'All models, everyone'}
                      <span>
                        {compact(limit.used)} / {compact(limit.cap)}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>,
          document.body,
        )}
    </span>
  )
}
