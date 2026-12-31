import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Change, Post, Source, User } from '@rally/shared'
import type { Room } from '../../backend/src/services/room.ts'

Object.assign(process.env, {
  APP_ORIGIN: 'http://localhost:5173',
  PREVIEW_ORIGIN: 'http://localhost:5174',
  COMPILER_URL: 'http://localhost:4000',
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  BEDROCK_API_KEY: 'test',
  RUNTIME_PROVIDER: 'docker',
})
const { approve } = await import('../../backend/src/services/actions.ts')
const { posts } = await import('../../backend/src/repository/collections.ts')
const { Workspace } = await import('../../backend/src/runtime/workspace.ts')
const { fingerprint } = await import('../../backend/src/agent/compile.ts')
const { starter } = await import('../../backend/src/services/starter.ts')

test('Apply runs the checks of a workspace project again when its files changed meanwhile', async (t) => {
  const user: User = { id: 'editor', name: 'Editor' }
  const base = starter('vite')
  const app = base.find((f) => f.path === 'src/App.tsx')!
  const after = { ...app, text: app.text + '// changed\n' }
  const merged = (files: Source[]) => files.map((f) => (f.id === app.id ? after : f))
  const post = {
    id: 'proposal',
    actor: user,
    status: 'review',
    prompt: 'Change it',
    activity: [],
    changes: [{ before: app, after }],
    compiled: fingerprint(merged(base)),
  } as unknown as Post
  let files = base
  const commits: Change[][] = []
  const r = {
    id: 'project',
    data: { revision: 1, items: base },
    jobs: new Map(),
    sources: () => files,
    present: (p: Post) => p,
    check() {},
    run: (fn: () => Promise<unknown>) => fn(),
    commit: async (changes: Change[]) => void commits.push(changes),
  } as unknown as Room
  t.mock.method(posts, 'findOne', async () => ({ data: post }))
  const ran: { command: string; app?: string; css?: string }[] = []
  let exitCode = 0
  t.mock.method(Workspace.prototype, 'exec', async (sent: Source[], command: string) => {
    const text = (path: string) => sent.find((f) => f.path === path)?.text
    ran.push({ command, app: text('src/App.tsx'), css: text('src/style.css') })
    const output = exitCode ? "src/App.tsx(3,1): error TS2304: Cannot find name 'gone'." : 'ok'
    return { exitCode, timedOut: false, output, files: [], deletes: [], seconds: 1 }
  })
  const apply = () => approve(r, user, { type: 'review', id: post.id, apply: true }, async () => user)

  // Nothing changed since Rally checked it, so there is nothing to run.
  await apply()
  assert.equal(ran.length, 0)
  assert.equal(commits.length, 1)

  // A teammate edited another file. The two together are checked.
  files = base.map((f) => (f.path === 'src/style.css' ? { ...f, text: 'body {}' } : f))
  await apply()
  assert.deepEqual(ran, [
    { command: 'npm run typecheck && npm test && npm run build', app: after.text, css: 'body {}' },
  ])
  assert.equal(commits.length, 2)

  exitCode = 2
  await assert.rejects(apply(), /together they fail: src\/App\.tsx:3 .*Cannot find name 'gone'/)
  assert.equal(commits.length, 2)
})
