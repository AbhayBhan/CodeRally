import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import highlight from 'rehype-highlight'
import { Sparkles, Square, GitCompareArrows, Play } from 'lucide-react'
import { modelLabel, type Post } from '@rally/shared'
import { Avatar } from '../ui/Avatar'
import { Icon } from '../ui/Icon'
import { Progress } from './Progress'
import { when, compact } from '../../utils/format'
import { type Live } from '../../services/live'
import type { Inspect } from '../workspace/Review'

// One message: the request, Rally's streamed reply and activity, and its result.
export function Message({
  live,
  post,
  inspect,
  write,
  follow,
  resume,
}: {
  live: Live
  inspect: (i: Inspect) => void
  write: boolean
  post: Post
  follow: () => void
  resume: () => void
}) {
  const p = live.state.project!
  const user = p.members.find((m) => m.id === post.actor.id) ?? post.actor
  const running = post.status === 'running'
  // After the changes are applied, Rally looks at the running app.
  const busy = running || !!post.progress
  // A task that stopped before finishing keeps its draft until someone continues it.
  const stopped = post.resumable && post.status === 'failed'
  // An edit request can end with an answer. "done" alone would read as if files had changed.
  const answered = (post.mode === 'review' || post.mode === 'auto') && post.status === 'done'
  return (
    <article>
      <div className="row by">
        {post.repair ? (
          <>
            <Sparkles />
            <b>Rally</b>
            <span className="tag">Repair {post.repair.round} of 2</span>
          </>
        ) : (
          <>
            <Avatar user={user} />
            <b>{user.name}</b>
          </>
        )}
        <small>{when(post.at)}</small>
      </div>
      <div className="prompt">{post.prompt}</div>
      {post.mode !== 'comment' && (
        <>
          <details className="context">
            <summary>
              {post.mode === 'chat'
                ? 'Chat'
                : post.mode === 'plan'
                  ? 'Plan'
                  : post.mode === 'auto'
                    ? 'Auto-apply'
                    : 'Review first'}{' '}
              ·{' '}
              {post.mode === 'chat'
                ? 'No changes'
                : post.projectRead
                  ? post.mode === 'plan'
                    ? 'All files readable'
                    : post.files.length + ' editable'
                  : post.files.length + ' files'}{' '}
              · r{post.revision}
            </summary>
            {post.projectRead && post.mode !== 'plan' && (
              <p>Rally can read all project files. The following files were editable.</p>
            )}
            {post.reference && <p>Includes a linked plan or question</p>}
            {post.revisionOf && <p>Includes previous proposal</p>}
            {post.files.map((path) => (
              <div key={path}>{path}</div>
            ))}
            <pre>
              {post.selection}
              {post.errors}
            </pre>
          </details>
          <div className="row by">
            <Sparkles />
            <b className="reply-model" title={post.model}>
              {post.model ? modelLabel(post.model) : 'Rally AI'}
            </b>
            <span className={'tag ' + (stopped ? 'stopped' : post.status)}>
              {stopped
                ? 'Stopped'
                : post.partial && post.status === 'review'
                  ? 'Partial · Review'
                  : post.status === 'waiting'
                    ? 'Waiting for input'
                    : answered
                      ? 'No files changed'
                      : post.status}
            </span>
            {busy && user.id === live.user.id && (
              <Icon
                label={running ? 'Stop request' : 'Stop checking the app'}
                onClick={() => live.act({ type: 'cancel', id: post.id })}
              >
                <Square />
              </Icon>
            )}
          </div>
          <details open={running || post.status === 'failed'}>
            <summary>
              Activity
              {post.calls ? ' · ' + post.calls + (post.calls === 1 ? ' request' : ' requests') : ''}
              {post.retries
                ? ' (incl. ' + post.retries + (post.retries === 1 ? ' retry)' : ' retries)')
                : ''}
              {post.tokens ? ' · ' + post.tokens.toLocaleString() + ' tokens' : ''}
              {post.context
                ? ' · context ' + compact(post.context.used) + ' of ' + compact(post.context.window)
                : ''}
            </summary>
            {post.activity.map((s, i) => (
              <p key={i}>{s}</p>
            ))}
          </details>
          <div className="markdown">
            <Markdown
              remarkPlugins={[remarkGfm]}
              rehypePlugins={[highlight]}
              components={{
                img: () => null,
                a: ({ href, children }) => (
                  <a href={href} rel="noreferrer" target="_blank">
                    {children}
                  </a>
                ),
              }}
            >
              {post.reply}
            </Markdown>
          </div>
          {busy && <Progress post={post} />}
          {write && (post.plan || post.status === 'waiting') && (
            <button className="change" onClick={follow}>
              {post.plan ? 'Implement plan' : 'Answer question'}
            </button>
          )}
          {post.suggestion && !post.suggestionStatus && write && (
            <div className="memory">
              <small>Suggested project memory</small>
              <p>{post.suggestion}</p>
              <button onClick={() => live.act({ type: 'suggestion', id: post.id, accept: true })}>
                Remember
              </button>
              <button onClick={() => live.act({ type: 'suggestion', id: post.id, accept: false })}>
                Dismiss
              </button>
            </div>
          )}
          {!!post.changes?.length && (
            <button className="change" onClick={() => inspect({ post })}>
              <GitCompareArrows />
              {write && ['review', 'conflict'].includes(post.status) ? 'Review' : 'Inspect'}{' '}
              {post.changes.length} {post.changes.length === 1 ? 'file change' : 'file changes'}
            </button>
          )}
          {write && post.resumable && (stopped || post.status === 'review') && (
            <button className="change" onClick={resume}>
              <Play />
              Continue
            </button>
          )}
          {post.reviewer && <small>Reviewed by {post.reviewer.name}</small>}
        </>
      )}
    </article>
  )
}
