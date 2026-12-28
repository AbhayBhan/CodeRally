import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { Collection } from 'mongodb'
import { client, type Change, type Post, type ServerEvent, type View } from '@rally/shared'

Object.assign(process.env, {
  APP_ORIGIN: 'http://localhost:5173',
  PREVIEW_ORIGIN: 'http://localhost:5174',
  COMPILER_URL: 'http://localhost:4000',
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  BEDROCK_API_KEY: 'test',
  BEDROCK_REGION: 'ap-south-1',
  AI_MODELS: 'minimax-m2.5',
  AI_CONCURRENCY: '20',
  AI_PAUSED: 'false',
  AI_TASK_TOKENS: '300000',
  RUNTIME_PROVIDER: 'docker',
})
const { mongo } = await import('../../backend/src/repository/client.ts')
const { accounts, history, posts, usage } = await import('../../backend/src/repository/collections.ts')
const { isPicture, looked, report, visible, onlyColor } =
  await import('../../backend/src/services/look.ts')
const { afterApply } = await import('../../backend/src/services/ai.ts')
const { workspaceFor } = await import('../../backend/src/runtime/workspace.ts')
const { stepRequest } = await import('../../backend/src/agent/bedrock.ts')
const { catalogue, choices } = await import('../../backend/src/agent/models.ts')
type Room = import('../../backend/src/services/room.ts').Room

const jpeg =
  'data:image/jpeg;base64,' + Buffer.from('ffd8ffe000104a46494600010100', 'hex').toString('base64')
const png =
  'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')

test('only real JPEG and PNG pictures of a limited size are accepted from a page', () => {
  assert.ok(isPicture(jpeg))
  assert.ok(isPicture(png))
  assert.ok(!isPicture(jpeg.replace('jpeg', 'png')))
  assert.ok(!isPicture('data:image/svg+xml;base64,PHN2Zz4='))
  assert.ok(!isPicture('data:image/jpeg;base64,PHN2Zz48L3N2Zz4='))
  assert.ok(!isPicture('https://example.com/a.jpg'))
  assert.ok(!isPicture(jpeg + 'A'.repeat(700_000)))
  const id = '11111111-1111-4111-8111-111111111111'
  const view = { pictures: [jpeg], text: 'Hello', errors: [], played: false }
  const parse = (value: unknown) => client.safeParse({ type: 'looked', id, view: value }).success
  assert.ok(parse(view))
  assert.ok(parse(undefined))
  assert.ok(!parse({ ...view, pictures: [jpeg, jpeg, jpeg] }))
  assert.ok(!parse({ ...view, pictures: ['https://example.com/a.jpg'] }))
  assert.ok(!parse({ ...view, text: 'x'.repeat(3001) }))
})

test('pictures go to the vision model only, which nobody can choose', () => {
  const body = (images?: string[]) =>
    stepRequest(catalogue['qwen3-vl'], 'Look.', '{}', 100, { stage: { type: 'see' }, images }).body as {
      messages: { content: unknown }[]
      tool_choice: unknown
    }
  assert.equal(body().messages[1].content, '{}')
  assert.deepEqual(body([jpeg]).messages[1].content, [
    { type: 'text', text: '{}' },
    { type: 'image_url', image_url: { url: jpeg } },
  ])
  assert.ok(!choices.includes('qwen3-vl'))
})

test('changes that cannot show in the app are not looked at', () => {
  const file = (path: string): Change => ({
    before: null,
    after: { id: path, path, folder: false, text: '' },
  })
  assert.ok(visible([file('README.md'), file('src/App.tsx')]))
  assert.ok(visible([file('package.json')]))
  assert.ok(
    !visible([file('README.md'), file('docs/setup.html'), file('src/sum.test.ts'), file('.gitignore')]),
  )
  assert.ok(!visible([file('package-lock.json')]))
  assert.ok(!visible())
})

test('the reply says what was seen, or that nobody looked', () => {
  assert.equal(
    report({ unchecked: 'no Webview was open' }, 0),
    '**Not checked in the running app:** no Webview was open.',
  )
  const seen = { sees: 'A blank page.', problems: ['Nothing is drawn.'], errors: [], proven: true }
  assert.equal(report({ ...seen, verdict: 'works' }, 0), '**Seen in the running app:** A blank page.')
  const broken = report({ ...seen, verdict: 'broken' }, 2)
  assert.match(broken, /not working yet:\*\* A blank page\.\n- Nothing is drawn\./)
  assert.match(broken, /2 repairs did not fix it\./)
  const opinion = report({ ...seen, verdict: 'broken', proven: false }, 2)
  assert.match(opinion, /may not be right:\*\* A blank page\.\n- Nothing is drawn\.$/)
})

// A room with one applied change, a running app and a browser that answers with the given view.
function stage(t: TestContext, answer: (id: string) => View | undefined, patch: Partial<Post> = {}) {
  const user = { id: 'one', name: 'One' }
  const file = { id: 'app', path: 'src/App.tsx', folder: false, text: 'new' }
  const files = [file, { id: 'cfg', path: 'rally.json', folder: false, text: '{}' }]
  let post = {
    id: 'post',
    thread: 'thread',
    actor: user,
    prompt: 'Build a game',
    reply: 'Prepared changes.',
    mode: 'auto',
    status: 'applied',
    model: 'minimax-m2.5',
    changes: [{ before: null, after: { ...file } }],
    activity: [],
    tokens: 60_000,
    ...patch,
  } as unknown as Post
  const added: Post[] = []
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    send(text: string) {
      const event = JSON.parse(text) as ServerEvent
      if (event.type !== 'look' || !event.id) return
      const { id } = event
      // Another connection cannot answer for this one.
      looked('other', id, { pictures: [], text: 'forged', errors: [], played: false })
      looked('peer', id, answer(id))
    },
  })
  const r = {
    id: 'look-' + Math.random(),
    data: {
      revision: 1,
      threads: [{ id: 'thread' }],
      items: files,
      members: [{ ...user, role: 'owner' }],
    },
    sources: () => files,
    present: (p: Post) => p,
    peers: new Map([['peer', { socket, user }]]),
    jobs: new Map(),
    check() {},
    run: (operation: () => Promise<unknown>) => operation(),
    put: async (next: Post) => {
      if (next.id === 'post') post = next
      else if (!added.some((p) => p.id === next.id)) added.push(structuredClone(next))
    },
    showUsage: async () => {},
    broadcast() {},
  } as unknown as Room
  const w = workspaceFor(r)
  Object.assign(w, {
    state: { state: 'ready', running: true, phase: 'run', ports: [5173], port: 5173 },
    events: { readyState: 1 },
    hidden: [{ name: 'KEY', value: 'hunter22' }],
  })
  t.mock.method(accounts, 'findOne', async () => null)
  t.mock.method(usage, 'findOneAndUpdate', async () => ({ tokens: 1, requests: 1 }))
  t.mock.method(usage, 'updateMany', async () => ({}))
  t.mock.method(posts, 'findOne', async () => ({ data: post }))
  const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => [] }
  t.mock.method(posts, 'find', () => cursor)
  t.mock.method(history, 'find', () => cursor)
  t.mock.method(Collection.prototype, 'updateOne', async () => ({ matchedCount: 1 }))
  t.mock.method(mongo, 'withSession', async (use: (session: unknown) => Promise<unknown>) =>
    use({ withTransaction: (run: () => Promise<unknown>) => run() }),
  )
  return { r, user, files, added, reply: () => post.reply, post: () => post }
}
// The vision model's answer. Every other call fails, because the repair itself is not under test.
function vision(t: TestContext, value: { verdict: string; sees: string; problems: string[] }) {
  const sent: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (!body.model.includes('qwen3-vl')) return new Response('no', { status: 400 })
    const pictures = Array.isArray(body.messages[1].content)
    sent.push(JSON.stringify(body.messages))
    // First the pictures are described, without the request, then the description is judged.
    const answer = pictures ? { pictures: [{ scene: value.sees, things: [] }] } : { ...value, parts: [] }
    const delta = {
      tool_calls: [{ index: 0, function: { name: 'rally_step', arguments: JSON.stringify(answer) } }],
    }
    const lines = [
      { choices: [{ delta, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 1000, total_tokens: 1100 } },
    ]
    return new Response(lines.map((l) => 'data: ' + JSON.stringify(l) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  return sent
}
const view = (): View => ({
  pictures: [jpeg],
  text: 'Key hunter22',
  errors: ['x is undefined, hunter22'],
  fault: 'error',
  played: false,
  scene: 'Camera at (0, 2, 5). hunter22',
})

test('Rally says what it saw in the running app, without the secrets on the page', async (t) => {
  const s = stage(t, view)
  const sent = vision(t, { verdict: 'works', sees: 'A race track with a red car.', problems: ['Dull.'] })
  await afterApply(s.r, 'post', s.user)
  assert.equal(
    s.reply(),
    'Prepared changes.\n\n**Seen in the running app:** A race track with a red car.\n- The browser reported an error: x is undefined, [secret KEY]',
  )
  assert.equal(s.post().tokens, 62_200)
  assert.equal(sent.length, 2)
  assert.doesNotMatch(sent[0], /Build a game/)
  assert.match(sent[1], /Build a game/)
  assert.match(sent[1], /secret KEY/)
  assert.doesNotMatch(sent.join(), /hunter22/)
  // Pictures are never stored.
  assert.doesNotMatch(JSON.stringify(s.post()), /base64/)
  assert.equal(s.added.length, 0)
  assert.equal(s.r.jobs.size, 0)
})

test('without a Webview the reply says the app was not checked', async (t) => {
  const s = stage(t, () => undefined)
  const sent = vision(t, { verdict: 'works', sees: '', problems: [] })
  await afterApply(s.r, 'post', s.user)
  assert.match(s.reply(), /\*\*Not checked in the running app:\*\* no Webview was open\.$/)
  assert.equal(sent.length, 0)
  // A page that sends something else than a picture counts the same.
  const fake = stage(t, () => ({ ...view(), pictures: ['data:image/png;base64,PHN2Zz4='] }))
  await afterApply(fake.r, 'post', fake.user)
  assert.match(fake.reply(), /Not checked in the running app/)
  assert.equal(sent.length, 0)
})

test('an app seen broken is repaired in a new message, twice at most and within one allowance', async (t) => {
  const answer = { verdict: 'broken', sees: 'A blank page.', problems: ['Nothing is drawn.'] }
  const run = async (patch: Partial<Post> = {}, edit?: (files: { text: string }[]) => void) => {
    const s = stage(t, view, patch)
    vision(t, answer)
    edit?.(s.files)
    await afterApply(s.r, 'post', s.user)
    for (const job of s.r.jobs.values()) job.abort.abort()
    for (let i = 0; i < 10; i++) await setImmediate()
    return s
  }
  const first = await run()
  assert.match(first.reply(), /not working yet:\*\* A blank page\.\n- Nothing is drawn\.$/)
  assert.equal(first.added.length, 1)
  const [repair] = first.added
  assert.deepEqual(repair.repair, {
    round: 1,
    request: 'Build a game',
    spent: 62_200,
    files: ['app'],
    tried: [],
  })
  assert.equal(repair.mode, 'auto')
  // A model that is no longer offered cannot repair its own change, so the default one does.
  assert.equal((await run({ model: 'devstral-2' })).added[0]?.model, 'minimax-m2.5')
  // The first request could not list a file that did not exist yet.
  assert.deepEqual(repair.scope, ['app'])
  assert.match(repair.prompt, /A blank page\.\n- Nothing is drawn\./)
  assert.match(repair.errors!, /x is undefined, \[secret KEY\]/)
  assert.match(repair.errors!, /page held at that moment:\nCamera at \(0, 2, 5\)\. \[secret KEY\]/)
  // The second one knows every file so far and what the first took for the cause.
  const [second] = (
    await run({
      reply:
        'Prepared changes to `src/App.tsx`, `src/hud.ts`. The title was hidden. `npm run build` passed. `npm test` found no test files.',
      repair: { ...repair.repair!, files: ['earlier'] },
    })
  ).added
  assert.deepEqual(second.repair!.files, ['earlier', 'app'])
  assert.deepEqual(second.repair!.tried, ['The title was hidden.'])
  assert.match(
    second.prompt,
    /An earlier repair is in the code and did not solve it: The title was hidden/,
  )
  // Two repairs are enough.
  const again = { round: 2, request: 'Build a game', spent: 100_000 }
  const last = await run({ repair: again })
  assert.match(last.reply(), /2 repairs did not fix it\.$/)
  assert.equal(last.added.length, 0)
  // Too little is left of the request's allowance.
  assert.equal((await run({ repair: { ...again, round: 1, spent: 10_000_000 } })).added.length, 0)
  // Without a fault that the page proves, the picture may have been misread: say so and change nothing.
  const opinion = stage(t, () => ({ ...view(), errors: [], fault: undefined }))
  vision(t, answer)
  await afterApply(opinion.r, 'post', opinion.user)
  assert.match(opinion.reply(), /may not be right:\*\* A blank page\.\n- Nothing is drawn\.$/)
  assert.equal(opinion.added.length, 0)
  // A teammate changed the file while Rally was looking.
  assert.equal((await run({}, (files) => (files[0].text = 'theirs'))).added.length, 0)
})

test('someone who applied nothing visible, or whose changes are not in, is not kept waiting', async (t) => {
  const s = stage(t, view, { status: 'review' })
  const sent = vision(t, { verdict: 'works', sees: 'x', problems: [] })
  await afterApply(s.r, 'post', s.user)
  const readme = { id: 'r', path: 'README.md', folder: false, text: '' }
  const docs = stage(t, view, { changes: [{ before: null, after: readme }] })
  await afterApply(docs.r, 'post', docs.user)
  assert.equal(s.reply() + docs.reply(), 'Prepared changes.Prepared changes.')
  assert.equal(sent.length, 0)
})

test('a complaint about colors alone is dropped, because the vision model misreads them', async (t) => {
  assert.ok(onlyColor('Button is green but not dark green and text is not white; it appears black.'))
  assert.ok(!onlyColor('Darker green leaves are missing.'))
  assert.ok(!onlyColor('The entire screen is black.'))
  const s = stage(t, () => ({ ...view(), errors: [], fault: undefined }))
  vision(t, {
    verdict: 'broken',
    sees: 'A heading and a button.',
    problems: ['Button text is black, not white.'],
  })
  await afterApply(s.r, 'post', s.user)
  assert.match(s.reply(), /\*\*Seen in the running app:\*\* A heading and a button\.$/)
  assert.equal(s.added.length, 0)
})
