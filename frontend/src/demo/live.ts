// Vite selects this adapter only when serving the local demo: a project that lives in memory.
import * as Y from 'yjs'
import { to64, reconcile, type Action, type Post, type Reply } from '@rally/shared'
import { sourceZip, sourceZipName } from '@rally/shared/archive'
import { Live as ConnectedLive } from '../services/live.ts'
import { app, maya, now, sam, sample, sources, unavailable, user } from './data.ts'
export { useLive } from '../services/live.ts'

export class Live extends ConnectedLive {
  override async start() {
    for (const f of sources) {
      if (f.folder) continue
      const doc = new Y.Doc()
      doc.getText('source').insert(0, f.text)
      this.docs.set(f.id, doc)
    }
    const relative = (offset: number) =>
      to64(
        Y.encodeRelativePosition(
          Y.createRelativePositionFromTypeIndex(this.docs.get('app')!.getText('source'), offset),
        ),
      )
    const before = sources.find((f) => f.id === 'app')!
    const proposal: Post = {
      id: 'break',
      thread: 'focus',
      actor: maya,
      at: now - 120000,
      mode: 'review',
      revision: 8,
      status: 'review',
      prompt: 'Can we add a short break after each focus session?',
      reply:
        'I added a **5-minute break** that starts when the focus timer finishes. Reset takes you back to a fresh 25-minute session.\n\nThe change is ready for review in `App.tsx`.',
      activity: ['Read the timer component', 'Prepared a change to src/App.tsx'],
      files: [before.path, 'src/components/Timer.tsx'],
      changes: [
        {
          before,
          after: {
            ...before,
            text: app
              .replace(
                'function reset() {',
                'const [onBreak, setOnBreak] = useState(false)\n\n  function reset() {\n    setOnBreak(false)',
              )
              .replace('Focus session', "{onBreak ? 'Short break' : 'Focus session'}")
              .replace('minutes={FOCUS_MINUTES}', 'minutes={onBreak ? 5 : FOCUS_MINUTES}')
              .replace(
                'onFinish={() => setRunning(false)}',
                'onFinish={() => {\n          setOnBreak(!onBreak)\n          setRunning(!onBreak)\n          setSession(session + 1)\n        }}',
              ),
          },
        },
      ],
    }
    this.patch({
      peer: 'local',
      models: ['minimax-m2.5', 'glm-5', 'qwen3-coder-next', 'qwen3-coder-30b', 'devstral-2'],
      status: 'Saved',
      project: {
        id: this.id,
        name: sample.name,
        updated: now,
        revision: 8,
        members: [user, maya, sam],
        items: sources.map(({ text, ...item }) => item),
        threads: [
          { id: 'focus', title: 'Focus & break modes' },
          { id: 'layout', title: 'Timer layout' },
        ],
        build: { state: 'ready', id: 'sample', revision: 8, errors: [] },
      },
      people: [
        { user: user.id, peer: 'local', file: 'app', thread: 'focus', editing: false },
        {
          user: maya.id,
          peer: 'maya',
          file: 'app',
          thread: 'focus',
          editing: true,
          anchor: relative(app.indexOf('25')),
          head: relative(app.indexOf('25') + 2),
          line: 1,
        },
        { user: sam.id, peer: 'sam', file: 'style', thread: 'layout', editing: false },
      ],
      posts: [
        {
          id: 'design',
          thread: 'layout',
          actor: sam,
          at: now - 900000,
          prompt: 'The timer now fits a phone screen. Try the mobile preview.',
          mode: 'comment',
          revision: 8,
          status: 'comment',
          reply: '',
          activity: [],
          files: [],
        },
        proposal,
      ],
      history: [
        {
          id: 'initial',
          revision: 8,
          at: now - 900000,
          actor: sam,
          thread: 'layout',
          label: 'Add responsive timer layout',
          changes: [{ before: null, after: sources.find((f) => f.id === 'style')! }],
        },
      ],
    })
  }
  override async threadPosts() {
    return 0
  }
  override async older() {
    return 0
  }
  override async sourceArchive() {
    const project = this.state.project!
    const bytes = sourceZip(project.items.map((file) => ({ ...file, text: this.text(file.id) })))
    return { blob: new Blob([bytes], { type: 'application/zip' }), name: sourceZipName(project.name) }
  }
  override async act(a: Action): Promise<Reply | undefined> {
    const project = this.state.project!
    if (a.type === 'build') {
      this.patch({
        project: {
          ...project,
          build: { ...project.build, id: crypto.randomUUID(), state: a.run ? 'ready' : 'stopped' },
        },
      })
      return {}
    }
    if (a.type === 'review') {
      const post = this.state.posts.find((p) => p.id === a.id)!
      if (a.apply) {
        const { ready, conflicts } = reconcile(
          sources.map((f) => ({ ...f, text: this.text(f.id) })),
          post.changes!,
          a.resolution,
        )
        if (conflicts.length) return { conflicts }
        for (const change of ready) {
          if (!change.after) continue
          const field = this.docs.get(change.after.id)!.getText('source')
          field.delete(0, field.length)
          field.insert(0, change.after.text)
        }
      }
      this.patch({
        posts: this.state.posts.map((p) =>
          p === post ? { ...post, status: a.apply ? 'applied' : 'rejected', reviewer: user } : p,
        ),
      })
      return {}
    }
    this.fail(Error(unavailable))
  }
}
