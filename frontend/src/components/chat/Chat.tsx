import { useRef, useState, useEffect } from 'react'
import {
  ArrowUp,
  Plus,
  Sparkles,
  History as Clock,
  MessageSquare,
  Paperclip,
  X,
  AtSign,
  BookOpen,
} from 'lucide-react'
import { dailyLimits, modelLabel, type Post } from '@rally/shared'
import { Icon } from '../ui/Icon'
import { when } from '../../utils/format'
import type { Ask } from '../ui/AskDialog'
import { color } from '../../utils/colors'
import { type Live, useLive } from '../../services/live'
import { Memory } from './Memory'
import type { Inspect } from '../workspace/Review'
import { ThreadMenu } from './ThreadMenu'
import { IconSelect } from './IconSelect'
import { ContextMeter } from './ContextMeter'
import { DailyLimit } from './DailyLimit'
import { Message } from './Message'
import { approvals, modes, sendKeys } from './options'

// Lock files are left out of the context estimate, as the server leaves them out of requests.
const lockfile = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/

export type Context = {
  reference?: string
  revisionOf?: string
  errors?: string
  selection?: string
  prompt?: string
  include?: string[]
}
type Props = {
  drafts: Record<string, string>
  setDrafts: React.Dispatch<React.SetStateAction<Record<string, string>>>
  live: Live
  write: boolean
  thread: string
  change: (id: string) => void
  ask: (a: Ask) => void
  inspect: (i: Inspect) => void
  context: Context
  setContext: (c: Context) => void
}

// The conversation panel: the conversation picker, messages and the composer.
export function Chat({
  drafts,
  setDrafts: set,
  live,
  write,
  thread,
  change,
  ask,
  inspect,
  context,
  setContext,
}: Props) {
  const { project: p, posts, history, people, models, windows, usage } = useLive(live)
  const modelKey = 'rally/model/' + live.user.id
  const [preferredModel, setPreferredModel] = useState(() => localStorage.getItem(modelKey))
  const model = preferredModel && models.includes(preferredModel) ? preferredModel : models[0]
  const [memory, openMemory] = useState(false)
  const [past, show] = useState(false),
    [mode, choose] = useState<Post['mode']>('review')
  const [busy, wait] = useState(false),
    [attach, select] = useState(false)
  const [loading, load] = useState(false),
    [more, paginate] = useState(false)
  const [excluded, exclude] = useState<string[]>([]),
    [end, done] = useState({ posts: false, history: false })
  const scroll = useRef<HTMLDivElement>(null),
    input = useRef<HTMLTextAreaElement>(null),
    stick = useRef(true)
  const files = p!.items.filter((f) => !f.folder)
  const selected = files.filter((f) => !excluded.includes(f.id))
  const list = posts.filter((p) => p.thread === thread)
  // Rally sends the project files and this conversation with every request. Show the last
  // request's measured size, or an estimate before the first reply, against the model's window.
  const window = (model && windows[model]) || 128_000
  const last = [...list].reverse().find((x) => x.context)?.context
  const measured = last?.used
  // Every model step sends the context again, so a chat spends far more than its window holds.
  const spent = list.reduce((n, x) => n + (x.tokens ?? 0), 0)
  const steps = list.reduce((n, x) => n + (x.calls ?? 0), 0)
  const estimate = Math.ceil(
    (p!.items
      .filter((f) => !f.folder && !lockfile.test(f.path))
      .reduce((n, f) => n + (live.docs.get(f.id)?.getText('source').length ?? 0), 0) +
      list.reduce((n, x) => n + x.prompt.length + x.reply.length, 0)) /
      3.5 +
      4000,
  )
  const used = measured ?? estimate
  const draft = drafts[thread] ?? ''
  function update(v: string) {
    set((d) => ({ ...d, [thread]: v }))
  }
  useEffect(() => {
    stick.current = true
    show(false)
    select(false)
    if (!thread) return
    let current = true
    load(true)
    void live.threadPosts(thread).then((count) => {
      if (current) {
        paginate(count === 30)
        load(false)
      }
    })
    return () => {
      current = false
    }
  }, [thread, live, live.state.peer])
  useEffect(() => {
    if (context.prompt || context.errors || context.selection) {
      show(false)
      choose((current) =>
        (current === 'plan' || current === 'chat') && !context.revisionOf ? current : 'review',
      )
      if (context.include)
        exclude(files.filter((f) => !context.include!.includes(f.path)).map((f) => f.id))
      if (context.prompt) {
        update(context.prompt)
        setContext({ ...context, prompt: undefined })
      }
      input.current?.focus()
    }
  }, [context])
  useEffect(() => {
    const el = scroll.current
    if (el && !past && stick.current) el.scrollTop = el.scrollHeight
  }, [posts, past, thread])
  // A new conversation is titled from its first message, so it needs no name.
  const startThread = async () => {
    const result = await live.act({ type: 'thread' })
    if (result?.id) change(result.id)
  }
  // Continue a stopped task from its saved draft, as a new request in this thread.
  const resume = async (post: Post) => {
    if (busy) return
    wait(true)
    const result = await live.act({
      type: 'send',
      model,
      continueOf: post.id,
      mode: post.mode === 'auto' ? 'auto' : 'review',
      prompt: 'Continue',
      thread,
      files: selected.map((f) => f.id),
    })
    if (result) {
      stick.current = true
      scroll.current?.scrollTo(0, scroll.current.scrollHeight)
    }
    wait(false)
  }
  const send = async () => {
    if (!draft.trim() || busy) return
    const command = mode !== 'comment' && /^\/(remember|forget)\b\s*([\s\S]*)$/i.exec(draft.trim())
    if (command) {
      const value = command[2].trim()
      const target = p?.memories?.find((m) => m.text.toLowerCase() === value.toLowerCase())
      if (command[1].toLowerCase() === 'forget') {
        if (!target) {
          openMemory(true)
          return
        }
        ask({
          title: 'Remove project memory?',
          description: target.text,
          confirm: 'Remove for everyone',
          submit: async () => {
            if (
              !(await live.act({ type: 'memory', id: target.id, version: target.version, text: null }))
            )
              return false
            update('')
          },
        })
      } else {
        if (!value) {
          openMemory(true)
          return
        }
        wait(true)
        if (await live.act({ type: 'remember', text: value })) {
          update('')
          openMemory(true)
        }
        wait(false)
      }
      return
    }
    wait(true)
    const result = await live.act({
      type: 'send',
      model: mode === 'comment' ? undefined : model,
      reference: mode === 'comment' ? undefined : context.reference,
      revisionOf: mode === 'comment' ? undefined : context.revisionOf,
      mode,
      prompt: draft,
      thread,
      files: mode === 'comment' || mode === 'plan' || mode === 'chat' ? [] : selected.map((f) => f.id),
      selection: mode === 'comment' ? undefined : context.selection,
      errors: mode === 'comment' ? undefined : context.errors,
    })
    if (result) {
      update('')
      setContext({})
      select(false)
      stick.current = true
      scroll.current?.scrollTo(0, scroll.current.scrollHeight)
    }
    wait(false)
  }

  return (
    <aside className="panel island assistant">
      <div className="bar">
        <Sparkles />
        <strong>{past ? 'Change history' : 'Rally AI'}</strong>
        <span className="grow" />
        <Icon label="Project memory" onClick={() => openMemory(true)}>
          <BookOpen />
        </Icon>
        {memory && <Memory live={live} write={write} close={() => openMemory(false)} />}
        <Icon
          label={past ? 'Conversations' : 'Change history'}
          aria-pressed={past}
          onClick={() => show(!past)}
        >
          {past ? <MessageSquare /> : <Clock />}
        </Icon>
        {write && (
          <Icon label="New conversation" onClick={() => void startThread()}>
            <Plus />
          </Icon>
        )}
      </div>
      {!past && (
        <ThreadMenu
          threads={p!.threads}
          current={thread}
          running={(id) => posts.some((v) => v.thread === id && v.status === 'running')}
          here={(id) => people.filter((o) => o.thread === id).length}
          choose={change}
          start={write ? startThread : undefined}
        />
      )}
      <div
        className="scroll messages"
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
      >
        {past && !end.history && history.length >= 30 && (
          <button
            onClick={async () => {
              if ((await live.older()) === 0) done({ ...end, history: true })
            }}
          >
            Load earlier changes
          </button>
        )}
        {!past && more && (
          <button
            disabled={loading}
            onClick={async () => {
              load(true)
              paginate((await live.threadPosts(thread, list[0]?.at)) === 30)
              load(false)
            }}
          >
            Load earlier messages
          </button>
        )}
        {past ? (
          history.length ? (
            history.map((entry) => {
              const user = p!.members.find((m) => m.id === entry.actor.id)
              return (
                <button
                  className="record"
                  key={entry.id}
                  style={color(user?.color)}
                  onClick={() => inspect({ entry })}
                >
                  <b>{entry.label}</b>
                  <small>
                    r{entry.revision} · {entry.actor.name} · {when(entry.at)}
                  </small>
                  <small>
                    {entry.changes.length} changed · {entry.thread ? 'AI thread' : 'Manual'}
                    {entry.reviewer ? ' · ' + entry.reviewer.name : ''}
                  </small>
                </button>
              )
            })
          ) : (
            <div className="empty">Saved edits will appear here.</div>
          )
        ) : loading && !list.length ? (
          <p>Loading messages…</p>
        ) : list.length ? (
          list.map((post) => (
            <Message
              key={post.id}
              {...{ live, post, inspect, write }}
              resume={() => void resume(post)}
              follow={() => {
                choose(post.plan ? 'review' : post.mode)
                setContext({ reference: post.id })
                if (post.plan) update('Implement the attached plan.' + (draft ? ' ' + draft : ''))
                input.current?.focus()
              }}
            />
          ))
        ) : (
          <div className="intro">
            <Sparkles />
            <h2>What are we building?</h2>
            <p>Ask about your code or propose changes to this project.</p>
            {write &&
              [
                'Build a task list with completed states',
                'Explain the project structure',
                'Plan a responsive layout',
              ].map((s) => (
                <button
                  key={s}
                  onClick={() => {
                    choose(s.startsWith('Build') ? 'review' : 'plan')
                    update(s)
                    input.current?.focus()
                  }}
                >
                  {s}
                </button>
              ))}
          </div>
        )}
      </div>
      {write && !past && (
        <div className="compose-wrap">
          {attach && mode !== 'plan' && mode !== 'chat' && mode !== 'comment' && (
            <div className="attachments">
              <b>Files Rally may edit</b>
              <p>
                Rally can read all project files and create new ones. Uncheck an existing file to protect
                it from edits.
              </p>
              {files.map((f) => (
                <label key={f.id}>
                  <input
                    type="checkbox"
                    checked={!excluded.includes(f.id)}
                    onChange={(e) =>
                      exclude(
                        e.target.checked ? excluded.filter((id) => id !== f.id) : [...excluded, f.id],
                      )
                    }
                  />
                  {f.path}
                </label>
              ))}
              <p>Rally also uses project memory and relevant thread history.</p>
            </div>
          )}
          {mode !== 'comment' && model && <DailyLimit usage={usage} model={model} />}
          <div className="composer">
            {mode !== 'comment' && (
              <div className="row context">
                {mode === 'chat' ? (
                  <span>Knows the project · Makes no changes</span>
                ) : mode === 'plan' ? (
                  <span>All files · Read only</span>
                ) : (
                  <button
                    title="Rally can read all project files"
                    aria-expanded={attach}
                    onClick={() => select(!attach)}
                  >
                    <Paperclip />
                    {selected.length} editable
                  </button>
                )}
                <ContextMeter
                  used={used}
                  size={window}
                  measured={!!measured}
                  parts={last?.parts}
                  spent={spent}
                  steps={steps}
                  today={dailyLimits(usage, model ?? '', Date.now())}
                  model={model}
                />
                {context.reference && (
                  <span>
                    {list.find((p) => p.id === context.reference)?.plan
                      ? 'Linked plan'
                      : 'Linked question'}
                  </span>
                )}
                {context.revisionOf && <span>Previous proposal</span>}
                {(context.selection || context.errors) && (
                  <details>
                    <summary>{context.errors ? 'Error' : 'Selection'}</summary>
                    <pre>{context.errors ?? context.selection}</pre>
                  </details>
                )}
                {(context.selection || context.errors || context.revisionOf || context.reference) && (
                  <Icon label="Remove context" onClick={() => setContext({})}>
                    <X />
                  </Icon>
                )}
              </div>
            )}
            <textarea
              aria-label="Message"
              disabled={busy}
              value={draft}
              maxLength={6000}
              ref={input}
              onChange={(e) => update(e.target.value)}
              rows={3}
              placeholder={
                mode === 'comment'
                  ? 'Comment to teammates…'
                  : mode === 'chat'
                    ? 'Ask Rally anything. It knows this conversation and the project, and changes nothing…'
                    : mode === 'plan'
                      ? 'Explore, discuss, or plan without editing…'
                      : 'Ask Rally to build or change something…'
              }
              onKeyDown={(e) => {
                // Enter adds a line. Ctrl+Enter, or Cmd+Enter on a Mac, sends.
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  e.stopPropagation()
                  void send()
                }
              }}
            />
            <div className="row controls">
              <IconSelect
                label="Request mode"
                value={mode === 'auto' ? 'review' : mode}
                options={modes}
                onChange={(value) => {
                  choose(value as Post['mode'])
                  if (context.reference || context.revisionOf) setContext({})
                  select(false)
                }}
              />
              {(mode === 'review' || mode === 'auto') && (
                <IconSelect
                  label="Approval mode"
                  value={mode}
                  options={approvals}
                  className={mode === 'auto' ? 'auto' : ''}
                  onChange={(value) => choose(value as 'auto' | 'review')}
                />
              )}
              {mode !== 'comment' && models.length > 0 && (
                <select
                  className="model-picker"
                  aria-label="AI model"
                  title={model && modelLabel(model)}
                  disabled={busy || models.length === 1}
                  value={model}
                  onChange={(e) => {
                    setPreferredModel(e.target.value)
                    localStorage.setItem(modelKey, e.target.value)
                  }}
                >
                  {models.map((name) => {
                    // The notice above covers the model in use.
                    const full =
                      name !== model &&
                      dailyLimits(usage, name, Date.now()).some(
                        (l) => l.scope === 'company' && l.state === 'reached',
                      )
                    return (
                      <option key={name} value={name} disabled={full}>
                        {modelLabel(name) + (full ? ' · limit reached' : '')}
                      </option>
                    )
                  })}
                </select>
              )}
              {mode === 'comment' && (
                <label className="mention">
                  <AtSign />
                  <select
                    aria-label="Mention teammate"
                    value=""
                    onChange={(e) => {
                      update(draft + '@' + e.target.value + ' ')
                      input.current?.focus()
                    }}
                  >
                    <option value="">Mention</option>
                    {p!.members.map((m) => (
                      <option key={m.id}>{m.name}</option>
                    ))}
                  </select>
                </label>
              )}
              <span className="grow" />
              <Icon
                disabled={!draft.trim() || busy}
                label="Send message"
                className="primary"
                onClick={send}
              >
                <ArrowUp />
              </Icon>
            </div>
          </div>
          <small>{sendKeys} to send · Messages are visible to the project team.</small>
        </div>
      )}
    </aside>
  )
}
