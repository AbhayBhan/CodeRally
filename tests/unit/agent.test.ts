import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inverse, reconcile, type Post, type Source, type Change } from '@rally/shared'
import { runAgent } from '../../backend/src/agent/orchestrator.ts'
import { BadReply } from '../../backend/src/agent/budget.ts'
import {
  announcesEdits,
  errorGroups,
  importHint,
  unconnected,
} from '../../backend/src/agent/heuristics.ts'
import { failureText } from '../../backend/src/agent/test-output.ts'
import { applyChecked } from '../../backend/src/agent/apply.ts'
import { fingerprint } from '../../backend/src/agent/compile.ts'
import { materialize } from '../../backend/src/agent/tree.ts'
import { Draft } from '../../backend/src/agent/tools.ts'
import { memoryContext, updateMemories } from '../../backend/src/agent/memory.ts'
import type { Room } from '../../backend/src/services/room.ts'
import { starter } from '../../backend/src/services/starter.ts'
import { compile } from '../../compiler/src/compile.ts'

const base = starter()
const actor = { id: 'owner', name: 'Owner' }
const post: Post = {
  id: 'one',
  mode: 'review',
  actor,
  at: 0,
  prompt: 'Change a heading',
  files: [],
  revision: 1,
  status: 'review',
  activity: [],
  thread: 'first',
  reply: '',
}
const app = base.find((f) => f.path === 'src/App.tsx')!
const read = { tool: 'read_file' as const, path: app.path, start: 0, end: 0 }
const edit = {
  tool: 'edit_file' as const,
  path: app.path,
  match: 'Hello, Rally.',
  text: 'Updated title',
}
// Makes the page load a new file.
const connect = (file: string) => ({ ...edit, match: 'import', text: `import '${file}'\nimport` })
const step = (kind: string, tools: unknown[] = [], message = '', suggestion = '') => ({
  kind,
  tools,
  message,
  suggestion,
})
const options = {
  base,
  scope: base.map((f) => f.id),
  plan: false,
  calls: 8,
  tools: 40,
  repairs: 2,
  contextTokens: 120_000,
  context: { request: post.prompt },
  guard() {},
  activity(_text: string) {},
  async check(sources: Source[]) {
    const result = await compile(sources.filter((f) => !f.folder))
    return 'errors' in result ? result.errors : []
  },
}
test('private multi-file extraction, diagnostic repair, one diff and reversible folders', async () => {
  const events: string[] = []
  const path = 'src/components/hero/Hero.tsx'
  const script = [
    step(
      'continue',
      [read, { tool: 'search_files', query: 'Hello' }],
      'Extract Hero and update its import',
    ),
    step('finish', [
      { tool: 'create_file', path, text: 'export default function Hero(){return <h1>New title</h1>}' },
      {
        tool: 'write_file',
        path: app.path,
        text: "import Hero from './components/hero/Heros'\nexport default function App(){return <Hero/>}",
      },
    ]),
    step('finish', [{ ...edit, match: 'hero/Heros', text: 'hero/Hero' }]),
  ]
  const result = await runAgent({
    ...options,
    activity: (t) => events.push(t),
    call: async (input) => {
      if (script.length === 3) assert.match(input, /Hello, Rally/)
      if (script.length === 1) assert.match(input, /Cannot import/)
      return script.shift()
    },
  })
  assert.equal(result.changes?.length, 2)
  assert.match(result.reply, /Hero.tsx/)
  assert.equal(events.filter((e) => e.startsWith('Compiling')).length, 2)
  assert.match(app.text, /Hello, Rally/)
  const changes = [...result.changes!]
  const final = [...materialize(base, changes).values()]
  assert.equal(result.compiled, fingerprint(final))
  assert.equal(changes.length, 4)
  const reverted = reconcile(final, inverse(changes))
  assert.deepEqual([...materialize(final, reverted.ready).values()], base)
})
test('plan mode enforces read-only requests, clarification and plan completion', async () => {
  for (const tool of [edit, { tool: 'compile' }, { tool: 'create_file', path: 'new.ts', text: '' }]) {
    await assert.rejects(
      runAgent({ ...options, plan: true, call: async () => step('continue', [tool]) }),
      /could not be used/,
    )
  }
  for (const kind of ['ask', 'plan']) {
    const script = [step('continue', [read]), step(kind, [], 'Choose a layout', 'Use a dark theme')]
    const result = await runAgent({
      ...options,
      plan: true,
      call: async () => script.shift(),
      check: async () => assert.fail(),
    })
    assert.equal(result.kind, kind)
    assert.equal(result.changes, undefined)
    assert.equal(result.suggestion, 'Use a dark theme')
  }
})
test('project reads are independent of edit selection and stay inside the draft', async () => {
  const dependency = {
    id: 'other',
    folder: false,
    path: 'src/theme.ts',
    text: 'export const theme = "green"',
  }
  const draft = new Draft([...base, dependency], options.scope)
  assert.ok(draft.paths.includes(dependency.path))
  assert.deepEqual(draft.readOnlyPaths, [dependency.path])
  assert.match(JSON.stringify(draft.run({ ...read, path: dependency.path })), /green/)
  assert.match(JSON.stringify(draft.run({ tool: 'search_files', query: 'green' })), /theme.ts/)
  for (const tool of [
    { ...edit, match: 'green', text: 'blue' },
    { tool: 'write_file', text: 'overwrite' },
    { tool: 'create_file', text: 'replace' },
    { tool: 'delete_file' },
  ] as const)
    assert.throws(() => draft.run({ ...tool, path: dependency.path }), /Read-only/)
  assert.throws(() => draft.run({ ...read, path: '../outside.ts' }))
  assert.throws(() => draft.run({ ...read, path: 'another-project.ts' }))
  assert.throws(() => draft.run({ ...read, path: 'src' }))
  assert.throws(() => draft.run({ tool: 'create_file', path: '../bad', text: '' }))
  assert.throws(() => draft.run(edit), /Read/)
  draft.run(read)
  assert.throws(() => draft.run({ ...edit, match: ' ' }), /ambiguous/)
  assert.deepEqual(draft.changes, [])
  const script = [
    step('continue', [read]),
    step('finish', [edit]),
    step('ask', [], 'May I edit src/theme.ts?'),
  ]
  const result = await runAgent({
    ...options,
    base: [...base, dependency],
    call: async (input) => {
      const state = JSON.parse(input)
      if (script.length === 3) assert.deepEqual(state.readOnlyPaths, [dependency.path])
      if (script.length === 1) assert.equal(state.diagnostics[0].path, dependency.path)
      return script.shift()
    },
    check: async () => [{ path: dependency.path, message: 'Syntax error' }],
  })
  assert.equal(result.kind, 'ask')
  assert.equal(result.changes, undefined)
})
test('a request to show project files becomes real reads in Plan and Edit even with no files checked', async () => {
  const question = 'Should navigation scroll to sections?'
  const handoff =
    'Could you also show me your current src/style.css and src/App.tsx files? Use read_file tool for those.'
  for (const plan of [true, false]) {
    const events: string[] = []
    let turns = 0
    const result = await runAgent({
      ...options,
      scope: [],
      plan,
      activity: (s) => events.push(s),
      calls: 2,
      check: async () => assert.fail(),
      call: async (input) => {
        const data = JSON.parse(input)
        if (++turns === 1) {
          assert.ok(data.paths.includes(app.path))
          assert.match(input, /Hello, Rally/)
          assert.match(input, /min-height/)
          return step('ask', [], question + '\n\n' + handoff)
        }
        assert.match(data.correction, /read project files yourself/)
        assert.deepEqual(data.results.map((r: { path: string }) => r.path).sort(), [
          'src/App.tsx',
          'src/style.css',
        ])
        return step('ask', [], plan ? question + '\n\n' + handoff : question)
      },
    })
    assert.equal(turns, 2)
    assert.deepEqual(events.sort(), ['Reused src/App.tsx', 'Reused src/style.css'])
    assert.equal(result.reply, question)
    assert.equal(result.kind, 'ask')
    assert.equal(result.changes, undefined)
  }
})
test('genuine preferences do not require extra tool or model calls', async () => {
  const result = await runAgent({
    ...options,
    calls: 1,
    plan: true,
    scope: [],
    call: async () => step('ask', [], 'Which projects should I feature?'),
  })
  assert.equal(result.reply, 'Which projects should I feature?')
})
test('cancel, repeated calls, exhausted tool and repair budgets stop without publication', async () => {
  let stop = false
  await assert.rejects(
    runAgent({
      ...options,
      guard() {
        if (stop) throw Error('cancelled')
      },
      call: async () => {
        stop = true
        return step('finish', [edit])
      },
    }),
    /cancelled/,
  )
  await assert.rejects(runAgent({ ...options, call: async () => step('continue', [read]) }), /repeated/)
  await assert.rejects(
    runAgent({ ...options, tools: 1, call: async () => step('continue', [read, read]) }),
    /Tool limit/,
  )
  await assert.rejects(
    runAgent({ ...options, calls: 1, call: async () => step('continue', [read]) }),
    /call limit/,
  )
  // A draft that still fails after the allowed repairs is kept for Continue, never published.
  const script = [step('continue', [read]), step('finish', [edit])]
  const stopped = await runAgent({
    ...options,
    repairs: 0,
    call: async () => script.shift(),
    check: async () => [{ message: 'broken' }],
  })
  assert.equal(stopped.kind, 'stopped')
  assert.equal(stopped.compiled, undefined)
  assert.match(stopped.reply, /allowed repairs/)
  assert.match(stopped.reply, /does not pass checks yet: broken/)
  assert.match(stopped.changes![0].after!.text, /Updated title/)
  assert.match(app.text, /Hello, Rally/)
})
test('approved memory has version checks and bounded history, thread retrieval survives changes to edit permissions', () => {
  const first = updateMemories([], actor, 'Use a blue header')
  const next = updateMemories(first, actor, 'Use a red header', first[0])
  assert.equal(next[0].previous?.[0].text, first[0].text)
  assert.throws(() => updateMemories(next, actor, null, first[0]), /changed/)
  assert.deepEqual(updateMemories(next, actor, null, next[0]), [])
  const older = [
    ...Array(130).fill({ ...post, prompt: 'Footer layout' }),
    { ...post, digest: 'heading decision' },
  ]
  const context = memoryContext(
    post,
    [
      { ...post, thread: 'other', reply: 'hidden' },
      { ...post, scope: ['unselected'], reply: 'previous decision' },
      ...older,
    ],
    next,
  )
  // The newest 120 turns arrive in full, oldest first. Older turns arrive as digests.
  assert.equal(context.recent.length, 120)
  assert.equal(context.recent.at(-1)!.reply, 'previous decision')
  assert.match(JSON.stringify(context.earlier), /heading decision/)
  assert.doesNotMatch(JSON.stringify(context), /hidden|blue/)
  assert.equal(context.projectGuidance[0], 'Use a red header')
})
test('changed dependencies force a recompile outside the queue and a fresh access check', async () => {
  const after = { ...app, text: app.text.replace('Hello, Rally.', 'Updated title') }
  const changes = [{ before: app, after }]
  const proposal = { ...post, changes, compiled: fingerprint([...materialize(base, changes).values()]) }
  let current = [...base],
    queue = false,
    access = true,
    commits = 0,
    checks = 0
  const r = {
    data: { revision: 2 },
    sources: () => current,
    check() {
      if (!access) throw Error('revoked')
    },
    async run(fn: () => Promise<unknown>) {
      queue = true
      try {
        return await fn()
      } finally {
        queue = false
      }
    },
    async commit(c: Change[]) {
      commits++
      assert.equal(c[0].after?.text, after.text)
    },
    async put(p: Post) {
      assert.equal(p.status, 'conflict')
    },
  } as unknown as Room
  const check = async () => {
    assert.equal(queue, false)
    checks++
    return []
  }
  await applyChecked(r, async () => proposal, check)
  assert.equal(checks, 0)
  current = current.map((f) => (f.path.endsWith('.css') ? { ...f, text: 'body {}' } : f))
  await applyChecked(r, async () => proposal, check)
  assert.equal(checks, 1)
  await assert.rejects(
    applyChecked(
      r,
      async () => proposal,
      async () => [{ message: 'bad' }],
    ),
    /failed compilation/,
  )
  await assert.rejects(
    applyChecked(
      r,
      async () => proposal,
      async () => {
        access = false
        return []
      },
    ),
    /revoked/,
  )
  access = true
  current = current.map((f) => (f.id === app.id ? { ...f, text: 'different' } : f))
  assert.ok((await applyChecked(r, async () => proposal, check)).conflicts?.length)
  assert.equal(commits, 2)
})

test('task budget removes old context before sending and refuses unaffordable requests', async () => {
  const { fitRequest } = await import('../../backend/src/agent/budget.ts')
  const input = JSON.stringify({
    request: 'Fix title',
    earlier: ['old'.repeat(2000)],
    results: ['current'],
  })
  const make = (prompt: string) => ({ body: { prompt } })
  const { request, cost } = fitRequest(input, make, 1500, 500)
  assert.deepEqual(JSON.parse(request.body.prompt), {
    request: 'Fix title',
    earlier: [],
    results: ['current'],
  })
  assert.ok(cost <= 1500)
  assert.throws(() => fitRequest(input, make, 600, 500), /limit reached/)
  assert.throws(() => fitRequest(input, make, 100_000, 500, 600), /limit reached/)
  const focused = JSON.stringify({
    focus: [app.path],
    results: [{ path: app.path }, { path: 'other.ts', text: 'x'.repeat(1000) }, { tool: 'compile' }],
  })
  const trimmed = fitRequest(focused, make, 1200, 500)
  assert.deepEqual(JSON.parse(trimmed.request.body.prompt).results, [
    { path: app.path },
    { tool: 'compile' },
  ])
})

test('a rejected tool discards the entire batch before an empty finish can publish it', async () => {
  const script = [
    step('continue', [read]),
    step('finish', [edit, { tool: 'create_file', path: '../invalid', text: 'x' }]),
    step('finish'),
    step('finish'),
  ]
  const result = await runAgent({
    ...options,
    call: async (input) => {
      if (script.length === 2) {
        const next = JSON.parse(input)
        assert.deepEqual(next.staged, [])
        assert.match(input, /whole batch was discarded/)
        assert.doesNotMatch(input, /Updated title/)
      }
      return script.shift()
    },
    check: async () => assert.fail('no private build expected'),
  })
  assert.equal(result.kind, 'blocked')
  assert.equal(result.changes, undefined)
})

test('a model can announce a plan after reading the starter and then submit a compiled edit', async () => {
  const files = base.filter((f) => !f.folder)
  const events: string[] = []
  const script = [
    step(
      'continue',
      files.map((f) => ({ ...read, path: f.path })),
    ),
    step('continue', [], 'Create the portfolio components and update App.tsx.'),
    step('finish', [edit]),
  ]
  const result = await runAgent({
    ...options,
    calls: 3,
    tools: files.length + 1,
    activity: (s) => events.push(s),
    call: async (input, { turns }) => {
      const ctx = JSON.parse(input)
      if (script.length === 1) {
        assert.match(ctx.correction, /no tools/)
        // Its own earlier steps are in the conversation, with what each one returned.
        assert.equal(turns.length, 2)
        assert.match(JSON.stringify(turns[1].step), /portfolio/)
        assert.equal(JSON.parse(turns[1].input).results.length, files.length)
        assert.equal(ctx.toolsLeft, 1)
        assert.equal(ctx.callsLeft, 1)
        assert.deepEqual(ctx.staged, [])
      }
      return script.shift()
    },
  })
  assert.equal(result.changes?.length, 1)
  assert.match(result.changes![0].after!.text, /Updated title/)
  assert.ok(result.compiled)
  assert.equal(events.filter((s) => s.includes('Retrying once')).length, 1)
})

test('empty continuations have one retry per task, even with intervening reads', async () => {
  const script = [step('continue', []), step('continue', [read]), step('continue', [])]
  await assert.rejects(
    runAgent({
      ...options,
      call: async (input) => {
        if (script.length === 1) assert.equal(JSON.parse(input).correction, undefined)
        return script.shift()
      },
      check: async () => assert.fail(),
    }),
    /another empty step/,
  )
  assert.equal(script.length, 0)
  let calls = 0
  await assert.rejects(
    runAgent({
      ...options,
      calls: 1,
      call: async () => {
        calls++
        return step('continue', [])
      },
    }),
    /call limit/,
  )
  assert.equal(calls, 1)
})

test('a planning retry still has only read access and may finish with a plan', async () => {
  const script = [step('continue', [], 'Inspect layout'), step('plan', [], 'Reuse the existing layout.')]
  const result = await runAgent({
    ...options,
    plan: true,
    call: async (input) => {
      if (script.length === 1) assert.match(JSON.parse(input).correction, /completed plan/)
      return script.shift()
    },
    check: async () => assert.fail(),
  })
  assert.equal(result.kind, 'plan')
  assert.equal(result.changes, undefined)
  const bad = [step('continue', []), step('continue', [edit])]
  await assert.rejects(
    runAgent({ ...options, plan: true, call: async () => bad.shift() }),
    /could not be used/,
  )
})

test('portfolio reads survive a missing path, overlapping batches and a later reread', async () => {
  const navbar = {
    id: 'nav',
    folder: false,
    path: 'src/components/Navbar.tsx',
    text: 'export const Navbar = () => <nav>Home</nav>',
  }
  const navRead = { ...read, path: navbar.path }
  const css = { ...read, path: 'src/style.css' }
  const missing = { ...read, path: 'src/components/Navbar.css' }
  const events: string[] = []
  const script = [
    step('continue', [navRead, read, missing, css]),
    step('continue', [navRead, read, css, { ...read, path: 'src/main.tsx' }]),
    step('continue', [navRead]),
    step('finish', [navRead, edit]),
  ]
  const result = await runAgent({
    ...options,
    base: [...base, navbar],
    calls: 4,
    activity: (text) => events.push(text),
    call: async (input) => {
      const state = JSON.parse(input)
      if (script.length === 3) {
        assert.match(
          state.results.find((r: { path: string }) => r.path === missing.path).error,
          /unavailable/,
        )
      }
      if (script.length === 1) {
        assert.match(state.nextStep, /Use what they returned/)
      }
      return script.shift()
    },
  })
  assert.ok(result.compiled)
  assert.equal(result.changes?.length, 1)
  assert.match(result.changes![0].after!.text, /Updated title/)
  assert.ok(events.some((s) => s.includes('Skipped read_file ' + missing.path)))
  assert.ok(!events.some((s) => s.includes('Batch discarded')))
})

test('a read-only batch with a missing file still authorizes editing the file it inspected', async () => {
  const script = [step('continue', [read, { ...read, path: 'not-here.css' }]), step('finish', [edit])]
  const result = await runAgent({ ...options, calls: 2, call: async () => script.shift() })
  assert.ok(result.compiled)
  assert.equal(result.changes?.[0].before?.id, app.id)
})

test('failed mixed batches roll back reads and writes and do not poison later inspection', async () => {
  const script = [
    step('continue', [read, edit, { ...read, path: 'not-here.css' }]),
    step('continue', [read]),
    step('continue', [read]),
    step('finish', [edit]),
  ]
  const result = await runAgent({
    ...options,
    call: async (input) => {
      if (script.length === 3) {
        assert.deepEqual(JSON.parse(input).staged, [])
        assert.doesNotMatch(input, /Updated title/)
        assert.match(input, /whole batch was discarded/)
      }
      return script.shift()
    },
  })
  assert.ok(result.compiled)
  assert.equal(result.changes?.length, 1)
})

test('unchanged inspection loops stop with the tool and path after one corrective turn', async () => {
  let calls = 0
  await assert.rejects(
    runAgent({
      ...options,
      call: async (input) => {
        calls++
        if (calls === 3) assert.match(JSON.parse(input).nextStep, /Use what they returned/)
        return step('continue', [read])
      },
    }),
    /repeated.*read_file src\/App\.tsx/,
  )
  assert.equal(calls, 3)
})

test('Plan finalizes from the existing source after a repeated read', async () => {
  let calls = 0
  const result = await runAgent({
    ...options,
    plan: true,
    async call(input, { final }) {
      calls++
      if (calls < 3) {
        assert.equal(final, false)
        return step('continue', [read])
      }
      assert.equal(final, true)
      assert.match(JSON.parse(input).nextStep, /deliver the plan/)
      return step('plan', [], 'Change the heading in src/App.tsx and check the preview.')
    },
    check: async () => assert.fail('Plan never checks edits'),
  })
  assert.equal(calls, 3)
  assert.equal(result.kind, 'plan')
  assert.match(result.reply, /Change the heading/)
  assert.equal(result.changes, undefined)
})

test('a focused navbar edit can finish in a single request with the current source', async () => {
  const nav = { ...app, id: 'nav', path: 'src/components/Navbar.tsx' }
  let calls = 0
  const result = await runAgent({
    ...options,
    base: [...base, nav],
    scope: [nav.id],
    context: { request: 'Fix the navbar when scrolling' },
    async call(input) {
      calls++
      const state = JSON.parse(input)
      assert.deepEqual(state.focus, [nav.path])
      assert.equal(state.projectFiles.find((f: { path: string }) => f.path === nav.path).text, nav.text)
      assert.equal(state.toolsLeft, options.tools)
      return step('finish', [{ ...edit, path: nav.path }])
    },
  })
  assert.equal(calls, 1)
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.[0].before?.id, nav.id)
})

test('retry uses bounded failed history from this author and thread and refreshes read-only files', async () => {
  const failed: Post = {
    ...post,
    status: 'failed',
    prompt: 'Fix the title',
    activity: ['Read src/main.tsx', 'Edited src/App.tsx', 'Agent call limit reached.'],
    reply: 'discarded text',
    scope: [app.id],
  }
  const retry = { ...post, prompt: 'try again please?', revision: 2 }
  assert.equal(memoryContext(retry, [{ ...failed, thread: 'other' }]).retry, undefined)
  assert.equal(memoryContext(retry, [{ ...failed, actor: { ...actor, id: 'other' } }]).retry, undefined)
  assert.equal(memoryContext(retry, [{ ...failed, status: 'cancelled' }, failed]).retry, undefined)
  assert.equal(memoryContext(post, [failed]).retry, undefined)
  const history = memoryContext(retry, [{ ...failed, prompt: 'Still broken' }, failed])
  assert.deepEqual(history.retry?.requests, ['Fix the title', 'Still broken'])
  assert.equal(history.retry?.applied, false)
  assert.deepEqual(history.retry?.paths, [app.path])
  const current = base.map((f) => (f === app ? { ...f, text: 'current source' } : f))
  const result = await runAgent({
    ...options,
    base: current,
    scope: [],
    context: { request: retry.prompt, ...history },
    async call(input) {
      assert.match(input, /current source/)
      assert.doesNotMatch(input, /discarded text|Hello, Rally/)
      assert.ok(JSON.parse(input).readOnlyPaths.includes(app.path))
      return step('ask', [], 'May I edit this component?')
    },
  })
  assert.equal(result.kind, 'ask')
})

test('only the last edit request has to end the task, after compiler repair', async () => {
  const script = [
    step('continue', [read]),
    step('finish', [{ ...edit, text: '{' }]),
    step('finish', [{ ...edit, match: '<h1>{</h1>', text: '<h1>Fixed</h1>' }]),
  ]
  const result = await runAgent({
    ...options,
    calls: 3,
    async call(input, { final }) {
      assert.equal(final, script.length === 1)
      if (script.length === 1) assert.ok(JSON.parse(input).diagnostics.length)
      return script.shift()
    },
  })
  assert.equal(result.kind, 'finish')
  assert.ok(result.compiled)
})

test('a staged edit at the call limit compiles once and always needs an explicit reviewer', async () => {
  const script = [step('continue', [read]), step('continue', [edit]), step('continue', [read])]
  let checks = 0
  const result = await runAgent({
    ...options,
    calls: 3,
    call: async () => script.shift(),
    async check(sources) {
      checks++
      return options.check(sources)
    },
  })
  assert.equal(result.kind, 'partial')
  assert.match(result.reply, /incomplete/)
  assert.equal(checks, 1)
  const proposal: Post = {
    ...post,
    mode: 'auto',
    partial: true,
    changes: result.changes,
    compiled: result.compiled,
  }
  let commits = 0
  const room = {
    data: { revision: 1 },
    sources: () => base,
    check() {},
    async run(fn: () => Promise<unknown>) {
      return fn()
    },
    async commit() {
      commits++
    },
  } as unknown as Room
  await assert.rejects(
    applyChecked(room, async () => proposal, options.check),
    /manual review/,
  )
  assert.equal(commits, 0)
  await applyChecked(room, async () => proposal, options.check, actor)
  assert.equal(commits, 1)
  assert.match(app.text, /Hello, Rally/)
})

test('budget recovery excludes broken drafts, cancelled requests and rolled-back batches', async () => {
  const { BudgetLimit } = await import('../../backend/src/agent/budget.ts')
  const first = step('continue', [read, edit])
  for (const failure of [new BudgetLimit('Quota reached'), new Error('cancelled')]) {
    let calls = 0
    const result = runAgent({
      ...options,
      cancelled: () => !(failure instanceof BudgetLimit),
      call: async () => {
        if (!calls++) return first
        throw failure
      },
    })
    if (failure instanceof BudgetLimit) assert.equal((await result).kind, 'partial')
    else await assert.rejects(result, /cancelled/)
  }
  // A broken draft at the call limit is kept for Continue, not offered for review.
  const broken = await runAgent({
    ...options,
    calls: 1,
    call: async () => first,
    check: async () => [{ message: 'broken' }],
  })
  assert.equal(broken.kind, 'stopped')
  assert.equal(broken.remainingErrors, 'broken')
  assert.equal(broken.checkOutput, 'broken')
  assert.match(broken.reply, /Press Continue/)
  const script = [
    first,
    step('continue', [
      { ...edit, match: edit.text, text: 'rolled back' },
      { ...read, path: 'missing.ts' },
    ]),
  ]
  const partial = await runAgent({ ...options, calls: 2, call: async () => script.shift() })
  assert.match(partial.changes![0].after!.text, /Updated title/)
  assert.doesNotMatch(partial.changes![0].after!.text, /rolled back/)
  const limited = await runAgent({ ...options, tools: 2, call: async () => first })
  assert.equal(limited.kind, 'partial')
})

test('a retry carries the failed goal and recovers from an empty finish', async () => {
  const navbar = { ...app, id: 'nav', path: 'src/components/Navbar.tsx' }
  const prior: Post = {
    ...post,
    status: 'failed',
    prompt: 'Fix the scrolling navbar',
    activity: ['Edited ' + navbar.path, 'Agent call limit reached.'],
  }
  const next = { ...post, prompt: 'Try again please' }
  let calls = 0
  const result = await runAgent({
    ...options,
    base: [...base, navbar],
    scope: [navbar.id],
    context: { request: next.prompt, ...memoryContext(next, [prior]) },
    async call(input) {
      const state = JSON.parse(input)
      assert.deepEqual(state.staged, [])
      if (++calls === 1) {
        assert.equal(state.retry.editGoal, prior.prompt)
        assert.ok(state.projectFiles.some((f: { path: string }) => f.path === navbar.path))
        return step('finish')
      }
      assert.match(state.correction, /no file has changed/)
      return step('finish', [{ ...edit, path: navbar.path }])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(calls, 2)
  assert.equal(result.changes?.[0].after?.path, navbar.path)
})

test('an edit that changes nothing is asked for once, then reported as not done', async () => {
  // Reproduces "I replaced the broken scene": the file was rewritten with identical text.
  const claims = 'I replaced the broken scene with a cleaner layout.'
  const rewrite = { tool: 'write_file', path: app.path, text: app.text }
  for (const steps of [
    [step('finish'), step('finish')],
    [step('finish', [rewrite], claims), step('finish', [], claims)],
    [step('finish', [], 'I am leaving the current draft in place.'), step('finish', [], 'Done.')],
  ]) {
    const events: string[] = []
    const inputs: string[] = []
    const log: { saw?: unknown[] }[] = []
    const rewrites = steps[0].tools.length
    const result = await runAgent({
      ...options,
      context: { request: 'Fix src/App.tsx' },
      steps: log,
      activity: (s) => events.push(s),
      async call(input) {
        inputs.push(input)
        return steps.shift()
      },
      async check() {
        return assert.fail('empty draft reached the compiler')
      },
    })
    assert.equal(inputs.length, 2)
    assert.match(JSON.parse(inputs[1]).correction, /no file has changed/)
    assert.equal(result.kind, 'blocked')
    assert.equal(result.changes, undefined)
    assert.match(result.reply, /No files changed/)
    assert.doesNotMatch(result.reply, /replaced|leaving|Done/)
    assert.ok(!events.some((e) => e.startsWith('Replaced')))
    if (rewrites) {
      assert.ok(events.includes('No change to src/App.tsx · identical text'))
      assert.match(inputs[1], /Identical to the current file/)
      assert.deepEqual(log[0].saw, [{ tool: 'write_file', path: app.path, unchanged: true }])
    }
  }
})

test('an answer after an edit that changed nothing says so, while a plain answer stands', async () => {
  const rewrite = { tool: 'write_file', path: app.path, text: app.text }
  const script = [
    step('continue', [rewrite]),
    step('answer', [], 'I rebuilt the page.'),
    step('answer', [], 'The heading already matches the request.'),
  ]
  const result = await runAgent({ ...options, call: async () => script.shift() })
  assert.equal(script.length, 0)
  assert.equal(result.kind, 'answer')
  assert.equal(result.reply, '**No files changed.** The heading already matches the request.')
  const plain = await runAgent({ ...options, call: async () => step('answer', [], 'It counts clicks.') })
  assert.equal(plain.reply, 'It counts clicks.')
})

test('an answer after staged edits is checked and offered like a finish', async () => {
  const script = [step('continue', [edit]), step('answer', [], 'Updated the title.')]
  const result = await runAgent({ ...options, call: async () => script.shift() })
  assert.equal(result.kind, 'finish')
  assert.ok(result.compiled)
  assert.match(result.reply, /Updated the title\./)
})

test('clarification after a valid edit preserves the question and compiled work only for manual review', async () => {
  const script = [
    step('continue', [read, edit]),
    step('ask', [], 'Should the heading also be centered?'),
  ]
  let builds = 0
  const result = await runAgent({
    ...options,
    call: async () => script.shift(),
    check: async (sources) => {
      builds++
      return options.check(sources)
    },
  })
  assert.equal(result.kind, 'partial')
  assert.equal(builds, 1)
  assert.match(result.reply, /Should the heading also be centered/)
  assert.match(result.changes![0].after!.text, /Updated title/)
  assert.match(app.text, /Hello, Rally/)
})

test('files too large for the opening message are named but read only on request', async () => {
  const large = { ...app, id: 'large', path: 'src/large.ts', text: 'x'.repeat(30_000) }
  let calls = 0
  const result = await runAgent({
    ...options,
    contextTokens: 12_000,
    base: [...base, large],
    context: { request: 'Explain src/large.ts' },
    async call(input) {
      if (++calls === 1) {
        assert.ok(JSON.parse(input).paths.includes(large.path))
        assert.doesNotMatch(input, /xxxxxxxxxx/)
        return step('continue', [{ ...read, path: large.path }])
      }
      assert.equal(JSON.parse(input).results[0].result.text, large.text)
      return step('answer', [], 'It is one long line.')
    },
  })
  assert.equal(result.kind, 'answer')
})

test('a bare retry of failed edits follows the last relevant task and preserves question and author boundaries', () => {
  const task: Post = { ...post, status: 'applied', prompt: 'Highlight the active section on scroll' }
  const feedback: Post = {
    ...post,
    status: 'failed',
    prompt: 'Not working correctly.',
    activity: ['Edited src/App.tsx', 'Call limit reached'],
  }
  const failed: Post = { ...feedback, prompt: 'try again please?' }
  const retry = { ...post, prompt: 'Try again please' }
  const history = [failed, feedback, task]
  assert.equal(memoryContext(retry, history).retry?.editGoal, task.prompt)
  assert.equal(
    memoryContext({ ...retry, prompt: 'Why did it fail again?' }, history).retry?.editGoal,
    undefined,
  )
  assert.equal(memoryContext({ ...retry, mode: 'plan' }, history).retry?.editGoal, undefined)
  assert.equal(
    memoryContext(retry, [failed, feedback, { ...task, actor: { ...actor, id: 'other' } }]).retry
      ?.editGoal,
    undefined,
  )
  assert.equal(
    memoryContext(retry, [{ ...feedback, activity: ['Read src/App.tsx'] }, task]).retry?.editGoal,
    undefined,
  )
})

test('older feedback on a retry is scoped to the requester, thread and touched files', () => {
  const retry = { ...post, prompt: 'Please retry' }
  const latest: Post = {
    ...post,
    status: 'failed',
    prompt: 'Fix the header',
    activity: ['Edited src/App.tsx'],
  }
  const prior: Post = {
    ...post,
    status: 'applied',
    prompt: 'Header should stay visible',
    activity: ['Replaced src/App.tsx'],
  }
  const context = memoryContext(retry, [
    latest,
    { ...prior, thread: 'other', prompt: 'Other thread' },
    { ...prior, actor: { ...actor, id: 'other' }, prompt: 'Other author' },
    { ...prior, activity: ['Edited src/Footer.tsx'], prompt: 'Other component' },
    { ...prior, status: 'rejected', prompt: 'Rejected' },
    prior,
  ])
  assert.deepEqual(context.retry?.relatedReports, [prior.prompt])
  assert.equal(context.retry?.editGoal, latest.prompt)
})

test('a compiled retry with related feedback completes without a further paid review', async () => {
  const retry = { ...post, prompt: 'try again please' }
  const failed: Post = {
    ...post,
    status: 'failed',
    prompt: 'Fix the heading',
    activity: ['Edited src/App.tsx'],
  }
  const prior: Post = { ...failed, status: 'applied', prompt: 'The heading should be shorter.' }
  const context = { request: retry.prompt, ...memoryContext(retry, [failed, prior]) }
  let calls = 0
  const result = await runAgent({
    ...options,
    context,
    async call(input) {
      calls++
      assert.deepEqual(JSON.parse(input).retry.relatedReports, [prior.prompt])
      return step('finish', [{ ...edit, text: 'Hi' }])
    },
  })
  assert.equal(calls, 1)
  assert.equal(result.kind, 'finish')
  assert.ok(result.compiled)
  assert.match(result.changes![0].after!.text, /<h1>Hi<\/h1>/)
})

const appBrief =
  'Build a project management application. ' + 'Create a dashboard with shared state. '.repeat(40)
const outline = {
  contract: 'Use a named Home and label',
  shared: 'Shared controls',
  main: 'Home and workspace',
  remaining: 'Navigation and styles',
  packages: [] as string[],
}
const sampleFiles: Record<string, string> = {
  'src/data.ts': "export const label = 'Current project'",
  'src/pages/Home.tsx': "import {label} from '../data'; export function Home(){return <h1>{label}</h1>}",
  'src/App.tsx': "import {Home} from './pages/Home'; export default function App(){return <Home/>}",
  'src/style.css': 'h1{color:#123456}',
}
const groupResponse = (paths: string[]) => ({
  files: Object.fromEntries(paths.map((p) => [p, sampleFiles[p] ?? 'export {}'])),
})

test('a new app plans the complete brief and resumes the current file group after truncation', async () => {
  const { OutputLimit } = await import('../../backend/src/agent/budget.ts')
  const events: string[] = []
  let calls = 0
  const result = await runAgent({
    ...options,
    context: { request: appBrief },
    activity: (s) => events.push(s),
    async call(input, { stage }) {
      const state = JSON.parse(input)
      assert.equal(state.request, appBrief)
      calls++
      assert.ok(stage && stage.type !== 'chat' && stage.type !== 'review')
      if (stage.type === 'outline') {
        assert.equal(state.modules.length, 5)
        assert.equal(state.projectFiles.length, 3)
        return outline
      }
      assert.deepEqual(state.currentGroup.paths, stage.paths)
      if (calls === 3) throw new OutputLimit()
      if (calls === 4) {
        assert.match(state.currentGroup.goal, /Shared controls/)
        assert.match(state.correction, /cut off/)
        assert.match(input, /export const label/)
        assert.ok(state.batchTargetTokens < 3000)
      }
      return groupResponse(stage.paths)
    },
  })
  assert.equal(calls, 7)
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 10)
  assert.equal(events.filter((s) => s.startsWith('Compiling')).length, 1)
  assert.match(app.text, /Hello, Rally/)
})

test('file groups cannot overwrite earlier work and the agent can repair a failed import', async () => {
  let calls = 0
  const result = await runAgent({
    ...options,
    context: { request: appBrief },
    async call(input, { stage }) {
      calls++
      if (stage?.type === 'outline') return outline
      if (stage?.type === 'files') {
        if (calls === 3) return groupResponse(['src/data.ts'])
        if (calls === 4) assert.match(input, /Invalid files/)
        const group = groupResponse(stage.paths)
        if (group.files[app.path])
          group.files[app.path] = sampleFiles[app.path].replace('./pages/Home', './Missing')
        return group
      }
      assert.equal(stage?.type, 'repair')
      assert.match(input, /Cannot import/)
      assert.match(JSON.parse(input).diagnostics[0].sourceLine, /Missing/)
      assert.ok(input.length < 1000)
      return { edits: [{ path: app.path, match: './Missing', text: './pages/Home' }] }
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(calls, 8)
  for (const path of ['src/data.ts', app.path])
    assert.equal(result.changes?.find((c) => c.after?.path === path)?.after?.text, sampleFiles[path])
})

test('the starter workflow cannot bypass plan mode, write scope or the existing project', async () => {
  for (const override of [
    { plan: true },
    { scope: [] },
    { base: base.map((f) => (f === app ? { ...app, text: 'custom' } : f)) },
  ]) {
    const result = await runAgent({
      ...options,
      ...override,
      context: { request: appBrief },
      async call(_input, { stage }) {
        assert.equal(stage, undefined)
        return step('ask', [], 'Which layout?')
      },
    })
    assert.equal(result.kind, 'ask')
  }
})

test('the file plan respects questions, explicit paths and attached context', async () => {
  const question = 'How would you ' + appBrief
  const failed: Post = {
    ...post,
    status: 'failed',
    prompt: question,
    activity: ['The response was interrupted or too long.'],
  }
  assert.equal(memoryContext({ ...post, prompt: 'Try again' }, [failed]).retry?.editGoal, undefined)
  for (const context of [
    { request: question },
    { request: appBrief + ' Keep all components in src/App.tsx.' },
    { request: appBrief, reference: { reply: 'Keep the existing files.' } },
    { request: appBrief, selection: 'current selection' },
  ]) {
    const result = await runAgent({
      ...options,
      context,
      async call(_input, { stage }) {
        assert.equal(stage, undefined)
        return step('answer', [], 'Here is the approach.')
      },
    })
    assert.equal(result.kind, 'answer')
  }
})

test('the stylesheet receives the actual header and sidebar hierarchy, including dynamic classes', async () => {
  const shell =
    '<div className="layout"><header/><div className="body"><aside className={`sidebar ${true ? "expanded" : ""}`}/><main/></div></div>'
  let checked = false
  await runAgent({
    ...options,
    context: { request: appBrief },
    async call(input, { stage }) {
      assert.ok(stage && stage.type !== 'chat' && stage.type !== 'review')
      if (stage.type === 'outline') return outline
      const group = groupResponse(stage.paths)
      if (group.files['src/pages/Home.tsx']) {
        const names = Array.from({ length: 150 }, (_, i) => 'icon-' + i)
        group.files['src/pages/Home.tsx'] =
          'export const Home = () => <>' +
          [...names, 'stats-grid'].map((name) => '<div className="' + name + '"/>').join('') +
          '</>'
      }
      if (group.files[app.path])
        group.files[app.path] = 'export default function App(){return ' + shell + '}'
      if (group.files['src/style.css']) {
        const [style] = JSON.parse(input).results
        assert.equal(
          style.appMarkup,
          '<div class="layout"><header/><div class="body"><aside class="sidebar"/><main/></div></div>',
        )
        assert.match(style.classNames, /sidebar/)
        assert.match(style.classNames, /stats-grid/)
        assert.ok(style.classNames.split(' ').length <= 14)
        checked = true
      }
      return group
    },
  })
  assert.ok(checked)
})

test('an ordinary edit can stage multiple batches even when all source files have been read', async () => {
  let calls = 0
  const result = await runAgent({
    ...options,
    async call(_input, { final }) {
      switch (++calls) {
        case 1:
          return step(
            'continue',
            base.filter((f) => !f.folder).map((f) => ({ ...read, path: f.path })),
          )
        case 2:
          assert.equal(final, false)
          return step('continue', [edit])
        case 3:
          return step('finish', [{ tool: 'write_file', path: 'src/style.css', text: 'body{margin:0}' }])
        default:
          return assert.fail()
      }
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 2)
})

test('retry after an interrupted generation carries the full build brief before the first write', async () => {
  const failed: Post = {
    ...post,
    status: 'failed',
    prompt: appBrief,
    activity: ['Read src/App.tsx', 'The response was interrupted or too long. Try a smaller request.'],
  }
  const retry = { ...post, prompt: 'try again please?' }
  const context = { request: retry.prompt, ...memoryContext(retry, [failed]) }
  assert.equal(context.retry?.editGoal, appBrief)
  assert.equal(memoryContext({ ...retry, mode: 'plan' }, [failed]).retry?.editGoal, undefined)
  const result = await runAgent({
    ...options,
    context,
    async call(input, { stage }) {
      assert.equal(JSON.parse(input).request, appBrief)
      assert.ok(stage && stage.type !== 'chat' && stage.type !== 'review')
      if (stage.type === 'outline') return outline
      return groupResponse(stage.paths)
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 10)
})

test('repeated output limits preserve a valid earlier group for review only', async () => {
  const { OutputLimit } = await import('../../backend/src/agent/budget.ts')
  let calls = 0
  const result = await runAgent({
    ...options,
    context: { request: appBrief },
    async call(_input, { stage }) {
      calls++
      assert.ok(stage && stage.type !== 'chat' && stage.type !== 'review')
      if (stage.type === 'outline') return outline
      if (calls > 2) throw new OutputLimit()
      return groupResponse(stage.paths)
    },
  })
  // Two smaller retries, then the finished group is kept.
  assert.equal(calls, 5)
  assert.equal(result.kind, 'partial')
  assert.equal(result.changes?.length, 3)
  assert.ok(result.compiled)
  assert.equal(
    result.changes?.some((c) => c.after?.path === app.path),
    false,
  )
})

test('a general stream interruption never silently repeats a paid generation', async () => {
  let calls = 0
  await assert.rejects(
    runAgent({
      ...options,
      context: { request: appBrief },
      async call() {
        calls++
        throw Error('stream interrupted')
      },
    }),
    /stream interrupted/,
  )
  assert.equal(calls, 1)
})

// Workspace projects: packages come from the registry through the server, never from model guesses.
const vite = starter('vite')
const workspaceOptions = {
  ...options,
  base: vite,
  scope: vite.map((f) => f.id),
  verify: false,
  async check() {
    return assert.fail('workspace drafts are not bundled')
  },
}
test('add_package pins the registry version in package.json for workspace projects', async () => {
  const looked: string[] = []
  const events: string[] = []
  const result = await runAgent({
    ...workspaceOptions,
    context: { request: 'Use Ant Design for the button' },
    activity: (s) => events.push(s),
    async resolvePackage(name) {
      looked.push(name)
      return '6.7.4'
    },
    async call(input) {
      if (/only changed package.json/.test(input))
        return step('finish', [], 'The request only asked for the package.')
      return step('finish', [{ tool: 'add_package', name: 'antd' }])
    },
  })
  assert.deepEqual(looked, ['antd'])
  assert.equal(result.kind, 'finish')
  const manifest = JSON.parse(result.changes!.find((c) => c.after?.path === 'package.json')!.after!.text)
  assert.equal(manifest.dependencies.antd, '^6.7.4')
  assert.equal(manifest.dependencies.react, '19.2.3')
  assert.match(result.reply, /Not compiled or run/)
  assert.ok(events.includes('Added package antd'))
})

test('a deprecated @types stub is skipped without discarding the rest of the batch', async () => {
  const { Deprecated } = await import('../../backend/src/agent/packages.ts')
  const events: string[] = []
  const result = await runAgent({
    ...workspaceOptions,
    context: { request: 'Add a Recharts chart' },
    activity: (s) => events.push(s),
    async resolvePackage(name) {
      if (name === '@types/recharts')
        throw new Deprecated(name + ' is deprecated: recharts provides its own type definitions')
      return '3.2.1'
    },
    async call() {
      return step('finish', [
        { tool: 'add_package', name: 'recharts' },
        { tool: 'add_package', name: '@types/recharts' },
        { tool: 'create_file', path: 'src/Chart.tsx', text: 'export const Chart = () => null\n' },
      ])
    },
  })
  assert.equal(result.kind, 'finish')
  const manifest = JSON.parse(result.changes!.find((c) => c.after?.path === 'package.json')!.after!.text)
  assert.equal(manifest.dependencies.recharts, '^3.2.1')
  assert.equal(manifest.dependencies['@types/recharts'], undefined)
  assert.ok(result.changes!.some((c) => c.after?.path === 'src/Chart.tsx'))
  assert.ok(events.includes('Skipped package @types/recharts · deprecated type stubs'))
  assert.ok(!events.some((e) => e.startsWith('Batch discarded')))
})

test('a passing npm test that ran no tests is recognised, and requests for tests are detected', async () => {
  const { ranNoTests, asksForTests } = await import('../../backend/src/agent/test-output.ts')
  assert.ok(
    ranNoTests('\n\x1b[2minclude: \x1b[22m**/*.test.ts\nNo test files found, exiting with code 0\n'),
  )
  assert.ok(ranNoTests('ℹ tests 0\nℹ suites 0\nℹ pass 0\n'))
  assert.ok(!ranNoTests(' ✓ src/budget.test.ts (6 tests) 4ms\n Test Files  1 passed (1)\n'))
  assert.ok(!ranNoTests('ℹ tests 4\nℹ pass 4\n'))
  assert.ok(asksForTests('Put the calculations in a pure module and cover them with Vitest tests.'))
  assert.ok(asksForTests('Add a unit test for the parser'))
  assert.ok(!asksForTests('Show the latest expenses first and add a contest banner'))
})

test('rereading a file changed in this task returns its current text', async () => {
  const events: string[] = []
  const inputs: string[] = []
  const result = await runAgent({
    ...workspaceOptions,
    context: { request: 'Rename the title and add a helper' },
    activity: (s) => events.push(s),
    async call(input) {
      inputs.push(input)
      if (inputs.length === 1)
        return step('continue', [
          edit,
          { tool: 'create_file', path: 'src/helper.ts', text: 'export const one = 1\n' },
        ])
      if (inputs.length === 2)
        return step('continue', [read, { ...read, path: 'src/helper.ts', start: 1, end: 1 }])
      return step('finish', [])
    },
  })
  assert.equal(result.kind, 'finish')
  const [page, helper] = JSON.parse(inputs[2]).results
  assert.match(page.result.text, /Updated title/)
  assert.equal(helper.result.text, 'export const one = 1')
  assert.ok(events.includes('Read src/App.tsx'))
})

test('write_file and create_file both create new paths and replace existing files only after a full read', () => {
  const draft = new Draft(
    [{ id: 'a', path: 'src/App.tsx', folder: false, text: 'export default 1\n' }],
    ['a'],
  )
  draft.run({ tool: 'write_file', path: 'src/new.test.ts', text: 'one\n' })
  draft.run({ tool: 'create_file', path: 'src/lib/other.ts', text: 'export const x = 1\n' })
  // A file this task created can be written again with either tool.
  draft.run({ tool: 'create_file', path: 'src/new.test.ts', text: 'two\n' })
  for (const tool of ['create_file', 'write_file'] as const)
    assert.throws(
      () => draft.run({ tool, path: 'src/App.tsx', text: 'unread' }),
      /Read the entire file before replacing it/,
    )
  draft.run({ tool: 'read_file', path: 'src/App.tsx', start: 0, end: 0 })
  draft.run({ tool: 'create_file', path: 'src/App.tsx', text: 'export default 2\n' })
  assert.deepEqual(draft.changes.map((c) => [c.after?.path, c.after?.text]).sort(), [
    ['src/App.tsx', 'export default 2\n'],
    ['src/lib/other.ts', 'export const x = 1\n'],
    ['src/new.test.ts', 'two\n'],
  ])
})

test('write_file on a new path keeps the batch and is reported as created', async () => {
  const events: string[] = []
  const result = await runAgent({
    ...workspaceOptions,
    context: { request: 'Add a test file' },
    activity: (s) => events.push(s),
    async call() {
      return step('finish', [
        {
          tool: 'create_file',
          path: 'src/sum.ts',
          text: 'export const sum = (a: number, b: number) => a + b\n',
        },
        { tool: 'write_file', path: 'src/sum.test.ts', text: 'import { sum } from "./sum"\n' },
      ])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.deepEqual(result.changes!.map((c) => c.after?.path).sort(), ['src/sum.test.ts', 'src/sum.ts'])
  assert.ok(events.includes('Created src/sum.test.ts'))
  assert.ok(!events.some((e) => e.startsWith('Batch discarded')))
})

test('ranged reads of project files return text, and a file read in ranges can still be replaced', async () => {
  const events: string[] = []
  const script = [
    step('continue', [{ tool: 'read_file', path: 'src/style.css', start: 2, end: 4 }]),
    step('finish', [
      {
        tool: 'write_file',
        path: 'src/App.tsx',
        text: 'export default function App() { return null }\n',
      },
    ]),
  ]
  const result = await runAgent({
    ...workspaceOptions,
    context: { request: 'Rewrite the app heading' },
    activity: (s) => events.push(s),
    call: async () => script.shift(),
  })
  assert.equal(result.kind, 'finish')
  // A line range of an unchanged project file is read for real: models loop on a note.
  assert.ok(events.includes('Read src/style.css'))
  assert.ok(events.includes('Replaced src/App.tsx'))
})

test('instant projects refuse package installs and let the model explain instead', async () => {
  let calls = 0
  const result = await runAgent({
    ...options,
    context: { request: 'Use Ant Design' },
    async call(input) {
      calls++
      if (calls === 1) return step('continue', [{ tool: 'add_package', name: 'antd' }])
      assert.match(input, /cannot install npm packages/)
      return step('answer', [], 'This project needs a React + Vite workspace for Ant Design.')
    },
  })
  assert.equal(calls, 2)
  assert.equal(result.kind, 'answer')
  assert.equal(result.changes, undefined)
})

test('a new Vite app plans packages, adds them once and shares them with every file group', async () => {
  const groups: string[][] = []
  const result = await runAgent({
    ...workspaceOptions,
    base: [...vite, { id: 'lock', path: 'package-lock.json', folder: false, text: '{}\n' }],
    scope: [...vite.map((f) => f.id), 'lock'],
    context: { request: appBrief + ' Use Ant Design.' },
    async resolvePackage(name) {
      if (name === 'not-a-real-package')
        throw new (await import('@rally/shared')).Problem('No npm package is named ' + name + '.')
      return name === 'antd' ? '6.7.4' : '6.1.0'
    },
    async call(input, { stage }) {
      assert.ok(stage && stage.type !== 'chat' && stage.type !== 'review')
      if (stage.type === 'outline')
        return { ...outline, packages: ['antd', '@ant-design/icons', 'antd', 'not-a-real-package'] }
      const state = JSON.parse(input)
      assert.deepEqual(state.packages, ['antd@^6.7.4', '@ant-design/icons@^6.1.0'])
      groups.push(stage.paths)
      return groupResponse(stage.paths)
    },
  })
  assert.equal(groups.length, 5)
  assert.equal(result.kind, 'finish')
  const manifest = JSON.parse(result.changes!.find((c) => c.after?.path === 'package.json')!.after!.text)
  assert.deepEqual(Object.keys(manifest.dependencies), [
    '@ant-design/icons',
    'antd',
    'react',
    'react-dom',
  ])
})

test('package names are validated and package.json edits keep other fields', async () => {
  const { latestVersion, withDependency } = await import('../../backend/src/agent/packages.ts')
  for (const bad of ['Antd', 'https://evil.example/x.tgz', '../x', 'antd@6', 'git+ssh://x'])
    await assert.rejects(latestVersion(bad), /plain npm package name/)
  const next = JSON.parse(
    withDependency('{"name":"a","devDependencies":{"vite":"^7.0.0","antd":"^5"}}', 'antd', '6.7.4'),
  )
  assert.deepEqual(next, {
    name: 'a',
    devDependencies: { vite: '^7.0.0' },
    dependencies: { antd: '^6.7.4' },
  })
  assert.throws(() => withDependency('not json', 'antd', '1.0.0'), /not valid JSON/)
  const draft = new Draft(
    vite,
    vite.filter((f) => f.path !== 'package.json').map((f) => f.id),
  )
  assert.throws(() => draft.addPackage('antd', '6.7.4'), /read-only/)
})

test('run_command results join the draft and read-only files stay unchanged', async () => {
  const sent: string[][] = []
  const events: string[] = []
  const lock = '{"lockfileVersion":3}\n'
  const result = await runAgent({
    ...workspaceOptions,
    scope: vite.filter((f) => f.path !== 'vite.config.ts').map((f) => f.id),
    context: { request: 'Install dayjs' },
    activity: (s) => events.push(s),
    async runCommand(files, command) {
      sent.push(files.map((f) => f.path))
      assert.equal(command, 'npm install dayjs')
      const pkg = files.find((f) => f.path === 'package.json')!.text
      return {
        exitCode: 0,
        timedOut: false,
        output: 'added 1 package',
        seconds: 2,
        files: [
          {
            path: 'package.json',
            text: pkg.replace('"react": "19.2.3"', '"dayjs": "^1.11.13",\n    "react": "19.2.3"'),
          },
          { path: 'package-lock.json', text: lock },
          { path: 'vite.config.ts', text: 'changed by the command' },
        ],
        deletes: [],
      }
    },
    async call(input, { turns }) {
      if (!turns.length) return step('continue', [{ tool: 'run_command', command: 'npm install dayjs' }])
      if (turns.length > 1) return step('finish')
      const [ran] = JSON.parse(input).results
      assert.deepEqual(ran.result.changed, ['package.json', 'package-lock.json'])
      assert.deepEqual(ran.result.rejected, ['vite.config.ts'])
      return step('finish')
    },
  })
  assert.equal(sent.length, 1)
  assert.ok(sent[0].includes('src/App.tsx'))
  assert.equal(result.kind, 'finish')
  assert.deepEqual(result.changes!.map((c) => c.after!.path).sort(), [
    'package-lock.json',
    'package.json',
  ])
  assert.ok(
    events.some((e) =>
      /^Ran `npm install dayjs` · exit 0 · 2 s · changed package.json, package-lock.json$/.test(e),
    ),
  )
})

test('a repeated terminal diagnostic stops the task after one correction', async () => {
  const diagnostic = { tool: 'run_command', command: 'npm run typecheck' }
  let runs = 0
  await assert.rejects(
    runAgent({
      ...workspaceOptions,
      context: { request: 'Fix the error in the terminal' },
      async runCommand() {
        runs++
        return { exitCode: 1, timedOut: false, output: 'TS1005', seconds: 1, files: [], deletes: [] }
      },
      async call(input) {
        if (runs === 2) assert.match(JSON.parse(input).nextStep, /You repeated earlier steps/)
        return step('continue', [diagnostic])
      },
    }),
    /repeated prior steps.*run_command/,
  )
  assert.equal(runs, 3)
})

test('an oversized command is refused with the way to make the edit', async () => {
  const script = [
    step('continue', [{ tool: 'run_command', command: 'python - ' + 'x'.repeat(5000) }]),
    step('finish', [edit]),
  ]
  const result = await runAgent({
    ...workspaceOptions,
    runCommand: async () => assert.fail('the command must not run'),
    async call(input) {
      if (script.length === 1) assert.match(input, /4,000 characters.*edit_file/)
      return script.shift()
    },
  })
  assert.equal(result.kind, 'finish')
})

test('instant projects have no command runner', async () => {
  let calls = 0
  const result = await runAgent({
    ...options,
    context: { request: 'Run the tests' },
    async call(input) {
      calls++
      if (calls === 1) return step('continue', [{ tool: 'run_command', command: 'npm test' }])
      assert.match(input, /no workspace for commands/)
      return step('answer', [], 'This project has no workspace.')
    },
  })
  assert.equal(result.kind, 'answer')
})

test('workspace drafts are checked with their own scripts and repaired', async () => {
  let builds = 0
  const events: string[] = []
  const result = await runAgent({
    ...workspaceOptions,
    verify: true,
    verifyCommand: () => 'npm run typecheck && npm test && npm run build',
    context: { request: 'Change the heading' },
    activity: (s) => events.push(s),
    async check(sources: Source[]) {
      builds++
      const app = sources.find((f) => f.path === 'src/App.tsx')!.text
      return app.includes('<h1>Broken')
        ? [{ message: 'npm run typecheck failed:\nsrc/App.tsx(9,7): error TS1005' }]
        : []
    },
    async call(input) {
      const state = JSON.parse(input)
      if (!state.results?.length) return step('continue', [{ ...read }])
      if (!state.diagnostics) return step('finish', [{ ...edit, text: 'Broken' }])
      return step('finish', [{ tool: 'edit_file', path: 'src/App.tsx', match: 'Broken', text: 'Fixed' }])
    },
  })
  assert.equal(builds, 2)
  assert.equal(result.kind, 'finish')
  assert.match(result.reply, /`npm run typecheck && npm test && npm run build` passed in a private copy/)
  assert.ok(events.includes('Checking a private copy · npm run typecheck && npm test && npm run build'))
  assert.ok(events.some((e) => e.startsWith('Checks failed')))
})

// Reproduces the "update everything in packages" request: installs change nothing, so the task
// reports what it checked instead of failing with "No changes were applied".
test('a task whose commands show nothing needs changing reports that no files changed', async () => {
  const run = async () => ({
    exitCode: 0,
    timedOut: false,
    output: 'up to date',
    seconds: 1,
    files: [],
    deletes: [],
  })
  const silent = [
    step('continue', [{ tool: 'run_command', command: 'npm install' }]),
    step('finish'),
    step('finish'),
  ]
  const installed = await runAgent({
    ...workspaceOptions,
    context: { request: 'Run the installs and update everything in packages' },
    runCommand: run,
    call: async () => silent.shift(),
  })
  assert.equal(installed.kind, 'answer')
  assert.match(installed.reply, /^\*\*No files changed\.\*\*/)
  assert.match(installed.reply, /`npm install` exited 0/)
  const answered = [
    step('continue', [{ tool: 'run_command', command: 'npm outdated' }]),
    step('answer', [], 'All packages are current.'),
  ]
  const explained = await runAgent({
    ...workspaceOptions,
    context: { request: 'Check the packages' },
    runCommand: run,
    call: async () => answered.shift(),
  })
  assert.equal(explained.kind, 'answer')
  assert.equal(explained.reply, 'All packages are current.')
})

test('workspace drafts without check scripts say they were not checked', async () => {
  const result = await runAgent({
    ...workspaceOptions,
    verify: true,
    verifyCommand: () => undefined,
    async call(_input, { turns }) {
      if (!turns.length) return step('continue', [{ ...read }])
      return step('finish', [{ ...edit }])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.match(result.reply, /Not checked: the project has no typecheck, test or build script/)
})

// Reproduces "install framer motion and put some animations": the package was added, the model
// announced the animations and then finished without writing them.
test('a finish that only adds packages is asked once for the code that uses them', async () => {
  const inputs: string[] = []
  const events: string[] = []
  const result = await runAgent({
    ...workspaceOptions,
    context: { request: 'Install framer-motion and add goofy animations' },
    verify: true,
    verifyCommand: () => 'npm run build',
    async check() {
      return []
    },
    activity: (s) => events.push(s),
    async resolvePackage() {
      return '15.0.3'
    },
    async call(input) {
      inputs.push(input)
      if (inputs.length === 1)
        return step('continue', [{ ...read }, { tool: 'add_package', name: 'framer-motion' }])
      if (inputs.length === 2) return step('finish')
      return step('finish', [{ ...edit, text: 'Wobbly title' }])
    },
  })
  assert.equal(inputs.length, 3)
  assert.match(inputs[2], /only changed package.json or the lockfile/)
  assert.ok(
    events.includes('Only package.json changed. Asking once for the code that uses the packages.'),
  )
  assert.deepEqual(result.changes!.map((c) => c.after!.path).sort(), ['package.json', 'src/App.tsx'])
  assert.match(result.reply, /Once applied, a running app updates on its own/)
})

test('chat answers in one call without reading files, even when a file is named', async () => {
  const events: string[] = []
  const stages: (string | undefined)[] = []
  const result = await runAgent({
    ...options,
    plan: true,
    chat: true,
    context: { request: 'What does src/App.tsx do, and when should I use useMemo?' },
    activity: (s) => events.push(s),
    async check() {
      return assert.fail('chat never compiles')
    },
    async call(input, { stage }) {
      stages.push(stage?.type)
      const state = JSON.parse(input)
      assert.ok(state.paths.includes('src/App.tsx'))
      assert.equal(state.results, undefined)
      assert.match(input, /Hello, Rally/)
      return {
        kind: 'answer',
        tools: [],
        message: 'It renders the counter. Attach it to discuss details.',
        suggestion: '',
      }
    },
  })
  assert.deepEqual(stages, ['chat'])
  assert.deepEqual(events, [])
  assert.deepEqual(result, {
    kind: 'answer',
    reply: 'It renders the counter. Attach it to discuss details.',
    suggestion: undefined,
  })
  await assert.rejects(
    runAgent({
      ...options,
      chat: true,
      async call() {
        return { kind: 'answer', tools: [], message: '  ', suggestion: '' }
      },
    }),
    /empty answer/,
  )
})

test('the chat response format is strict and streams like other answers', async () => {
  const { stageSchema, stageInstructions } = await import('../../backend/src/agent/build-plan.ts')
  const { z } = await import('zod')
  const schema = z.toJSONSchema(stageSchema({ type: 'chat' })) as {
    required: string[]
    properties: object
  }
  assert.deepEqual(schema.required, ['kind', 'tools', 'message', 'suggestion'])
  assert.deepEqual(Object.keys(schema.properties), ['kind', 'tools', 'message', 'suggestion'])
  assert.match(stageInstructions({ type: 'chat' }), /cannot change files/)
})

// Project files and the conversation travel in context, as in other coding assistants.
test('a task is one growing conversation: files once, then each step with what it returned', async () => {
  const sent: { input: string; turns: { input: string; step: object }[] }[] = []
  const script = [
    step('continue', [read], 'Checking the heading.'),
    step('continue', [edit], 'Changed the heading. Next the final wording.'),
    step('finish', [{ ...edit, match: 'Updated title', text: 'Final title' }]),
  ]
  const steps = script.slice()
  const result = await runAgent({
    ...options,
    context: { request: 'Rename the title in App.tsx' },
    async call(input, { turns }) {
      sent.push({ input, turns })
      return script.shift()
    },
  })
  assert.equal(result.kind, 'finish')
  assert.match(result.changes![0].after!.text, /Final title/)
  const opening = JSON.parse(sent[0].input)
  assert.equal(Object.keys(opening)[0], 'projectFiles')
  assert.deepEqual(
    opening.projectFiles.map((f: { path: string }) => f.path),
    ['src/App.tsx', 'src/main.tsx', 'src/style.css'],
  )
  // Later messages only answer the last step. The files and request are not sent again.
  for (const { input } of sent.slice(1)) assert.doesNotMatch(input, /projectFiles":|"request"/)
  assert.equal(JSON.parse(sent[1].input).results[0].result.note, 'The full text is in projectFiles.')
  assert.deepEqual(JSON.parse(sent[2].input).results[0].result, { staged: app.path })
  assert.deepEqual(JSON.parse(sent[2].input).staged, [app.path])
  // Every earlier message stays exactly as it was sent, so the provider can cache it.
  assert.deepEqual(
    sent[2].turns.map((t) => t.input),
    [sent[0].input, sent[1].input],
  )
  assert.deepEqual(
    sent[2].turns.map((t) => t.step),
    steps.slice(0, 2),
  )
})

test('a long task condenses into a new conversation that opens with its current draft', async () => {
  const events: string[] = []
  let restarted: Record<string, any> | undefined
  let n = 0
  const result = await runAgent({
    ...options,
    calls: 12,
    contextTokens: 900_000,
    activity: (s) => events.push(s),
    check: async () => [],
    async call(input, { turns }) {
      if (n && !turns.length) {
        restarted = JSON.parse(input)
        return step('finish', [], 'Added the data files.')
      }
      return step(
        'continue',
        [{ tool: 'create_file', path: `src/data${++n}.ts`, text: `// file ${n}\n`.repeat(9000) }],
        'Added data file ' + n,
      )
    },
  })
  assert.equal(result.kind, 'finish')
  assert.ok(events.includes('Condensing the earlier steps of this task'))
  assert.equal(restarted!.draftFiles.length, n)
  assert.equal(restarted!.request, post.prompt)
  assert.deepEqual(restarted!.soFar.at(-1), 'Added data file ' + n)
  assert.equal(restarted!.results[0].path, `src/data${n}.ts`)
})

test('a long task on a small context window condenses before a request stops fitting', async () => {
  const { fitRequest } = await import('../../backend/src/agent/budget.ts')
  const { stepRequest } = await import('../../backend/src/agent/bedrock.ts')
  const { catalogue } = await import('../../backend/src/agent/models.ts')
  const { instructions } = await import('../../backend/src/agent/instructions.ts')
  // A 131k window that also has to hold the project files and a 32k reply.
  const window = Math.floor(131_072 * 0.95)
  const output = 32_000
  const library = { ...app, id: 'lib', path: 'src/library.ts', text: '// shared code\n'.repeat(11_000) }
  let n = 0,
    restarts = 0
  const result = await runAgent({
    ...options,
    base: [...base, library],
    calls: 30,
    tools: 60,
    contextTokens: window,
    outputTokens: output,
    check: async () => [],
    async call(input, { final, turns }) {
      // Throws BudgetLimit when the request cannot fit.
      fitRequest(
        input,
        (value, past) =>
          stepRequest(catalogue['qwen3-coder-next'], instructions(false, final), value, output, {
            final,
            turns: past,
          }),
        10_000_000,
        output,
        window,
        turns,
      )
      if (n && !turns.length) restarts++
      if (++n === 16) return step('finish', [connect('./part1')], 'Added the modules.')
      return step(
        'continue',
        [{ tool: 'create_file', path: `src/part${n}.ts`, text: `// part ${n}\n`.repeat(900) }],
        'Added part ' + n,
      )
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 16)
  assert.ok(restarts > 0 && restarts < 8, String(restarts))
})

test('the output limit asks for smaller batches and resets once a step fits', async () => {
  const { OutputLimit } = await import('../../backend/src/agent/budget.ts')
  const targets: (number | undefined)[] = []
  let n = 0
  const result = await runAgent({
    ...options,
    calls: 20,
    outputTokens: 32_000,
    check: async () => [],
    async call(input) {
      const state = JSON.parse(input)
      targets.push(state.batchTargetTokens)
      // Overflows spread over one long task never end it.
      if ([1, 3, 4, 6].includes(++n)) throw new OutputLimit()
      if (n === 8) return step('finish', [connect('./m2')], 'Added the modules.')
      return step('continue', [
        { tool: 'create_file', path: `src/m${n}.ts`, text: `export const m${n} = 1` },
      ])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 4)
  assert.deepEqual(targets, [undefined, 8960, undefined, 8960, 4480, undefined, 8960, undefined])
})

test('large projects put files named in the request first, within the context budget', async () => {
  const large = (id: string, path: string) => ({
    id,
    path,
    folder: false,
    text: 'export const x = 1\n'.repeat(4000),
  })
  const files = [
    ...base,
    large('a', 'src/zebra.ts'),
    large('b', 'src/big.ts'),
    { id: 'l', path: 'package-lock.json', folder: false, text: '{}' },
  ]
  let sent: string[] = []
  await runAgent({
    ...options,
    base: files,
    scope: files.map((f) => f.id),
    contextTokens: 80_000,
    chat: true,
    context: { request: 'Explain src/big.ts' },
    async call(input, { stage }) {
      assert.equal(stage?.type, 'chat')
      sent = JSON.parse(input).projectFiles.map((f: { path: string }) => f.path)
      return { kind: 'answer', tools: [], message: 'It exports x.', suggestion: '' }
    },
  })
  assert.ok(sent.includes('src/big.ts'), sent.join())
  assert.ok(!sent.includes('src/zebra.ts'), 'only one large file fits')
  assert.ok(!sent.includes('package-lock.json'))
})

test('rewriting a file with identical text never discards the other edits in a step', async () => {
  const style = base.find((f) => f.path === 'src/style.css')!
  const result = await runAgent({
    ...options,
    contextTokens: 900_000,
    async call() {
      return step('finish', [{ ...edit }, { tool: 'write_file', path: style.path, text: style.text }])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.deepEqual(
    result.changes!.map((c) => c.after!.path),
    [app.path],
  )
})

test('failed turns stay in the conversation with their outcome but without discarded text', () => {
  const failed: Post = {
    ...post,
    status: 'failed',
    reply: 'discarded code',
    activity: ['Unfinished draft failed compilation.'],
    steps: [{ saw: [{ tool: 'read_file', text: 'discarded file content'.repeat(1000) }] }],
  }
  const done: Post = {
    ...post,
    prompt: 'Explain hooks',
    status: 'done',
    reply: 'Hooks let components keep state.',
    steps: [
      {
        note: 'Explained useState',
        tools: ['read_file src/App.tsx', 'run_command npm test'],
        saw: [
          { tool: 'read_file', path: app.path, result: { text: 'an older version of the file' } },
          { tool: 'write_file', path: app.path, staged: true },
          { tool: 'run_command', command: 'npm test', result: { exitCode: 0, output: '3 passed' } },
        ],
        check: 'npm test passed',
      },
    ],
  }
  const context = memoryContext({ ...post, prompt: 'And now?' }, [done, failed])
  assert.deepEqual(
    context.recent!.map((t) => [t.request, t.status, t.reply, t.outcome]),
    [
      ['Change a heading', 'failed', undefined, 'Unfinished draft failed compilation.'],
      ['Explain hooks', 'done', 'Hooks let components keep state.', undefined],
    ],
  )
  assert.equal(context.recent![0].steps, undefined)
  // Earlier work keeps notes, commands and checks. Old file text and staged flags would mislead.
  assert.deepEqual(context.recent![1].steps, [
    {
      note: 'Explained useState',
      tools: ['read_file src/App.tsx', 'run_command npm test'],
      commands: [{ command: 'npm test', exitCode: 0, output: '3 passed' }],
      check: 'npm test passed',
    },
  ])
  assert.doesNotMatch(JSON.stringify(context), /older version|staged/)
})

test('read_logs returns the running app status, console and browser errors', async () => {
  const events: string[] = []
  let reads = 0
  const logs = {
    state: 'ready',
    running: true,
    console: 'TypeError: Cannot read properties of undefined',
    browserErrors: [{ kind: 'error', message: 'x is undefined', count: 1, revision: 4, secondsAgo: 3 }],
  }
  const result = await runAgent({
    ...workspaceOptions,
    context: { request: 'Why does the app crash?', app: { state: 'ready' }, secrets: ['API_KEY'] },
    activity: (s) => events.push(s),
    async readLogs() {
      reads++
      return logs
    },
    async call(input, { turns }) {
      const state = JSON.parse(input)
      if (!turns.length) {
        assert.deepEqual(state.app, { state: 'ready' })
        assert.deepEqual(state.secrets, ['API_KEY'])
        return step('continue', [{ tool: 'read_logs' }])
      }
      assert.deepEqual(state.results[0].result, logs)
      return step('answer', [], 'App reads x before it loads.')
    },
  })
  assert.equal(reads, 1)
  assert.equal(result.kind, 'answer')
  assert.ok(events.includes('Read the app console and browser errors'))
})

test('instant projects explain that there are no app logs', async () => {
  const events: string[] = []
  const result = await runAgent({
    ...options,
    context: { request: 'Check the logs' },
    activity: (s) => events.push(s),
    async call(input) {
      const state = JSON.parse(input)
      const read = state.results?.find((r: { tool: string }) => r.tool === 'read_logs')
      if (!read) return step('continue', [{ tool: 'read_logs' }])
      assert.match(read.error, /no running app/)
      return step('answer', [], 'Instant projects show errors in the preview.')
    },
  })
  assert.equal(result.kind, 'answer')
  assert.ok(events.some((e) => e.startsWith('Skipped read_logs')))
})

// Continuing a stopped task, its memory and the context meter.
test('a continued task starts from the saved draft and can finish without redoing it', async () => {
  const saved = { ...app, text: app.text.replace('Hello, Rally.', 'Half done') }
  const events: string[] = []
  let first: {
    draftFiles?: { path: string; text: string }[]
    staged?: string[]
    resume?: unknown
    diagnostics?: { message: string }[]
  } = {}
  const result = await runAgent({
    ...options,
    resume: [{ before: app, after: saved }],
    resumeErrors: 'FAIL src/App.test.tsx\nAssertionError: expected "Half done" to be "Done"',
    context: {
      request: 'Build the header',
      resume: { goal: 'Build the header', note: 'continue' },
    },
    activity: (s) => events.push(s),
    async call(input) {
      if (!first.staged) first = JSON.parse(input)
      return step('finish', [{ ...edit, match: 'Half done', text: 'Done' }], 'Finished the header.')
    },
  })
  assert.ok(events.includes('Continuing from the unfinished draft · 1 changed files'))
  assert.deepEqual(first.staged, [app.path])
  assert.match(first.draftFiles![0].text, /Half done/)
  assert.ok(first.resume)
  // The first step already sees the errors the stopped draft failed with.
  assert.match(first.diagnostics![0].message, /AssertionError: expected "Half done"/)
  assert.equal(result.kind, 'finish')
  assert.match(result.changes![0].after!.text, /Done/)
  assert.match(result.reply, /Finished the header\./)
})

test('a restored draft skips files that became read-only', () => {
  const other = { ...app, id: 'locked', path: 'src/locked.ts', text: 'export {}\n' }
  const draft = new Draft([app, other], [app.id])
  const skipped = draft.restore([
    { before: app, after: { ...app, text: 'changed\n' } },
    { before: other, after: { ...other, text: 'changed too\n' } },
    { before: null, after: { id: 'n', path: 'src/new.ts', folder: false, text: 'new\n' } },
  ])
  assert.deepEqual(skipped, ['src/locked.ts'])
  assert.deepEqual(draft.changes.map((c) => c.after?.path).sort(), ['src/App.tsx', 'src/new.ts'])
  // Restored files count as fully read, so they can be replaced at once.
  draft.run({ tool: 'write_file', path: app.path, text: 'again\n' })
})

test('a task that reaches its deadline keeps its draft, a cancelled one does not', async () => {
  for (const timedOut of [true, false]) {
    let calls = 0
    const run = runAgent({
      ...options,
      timedOut: () => timedOut,
      cancelled: () => !timedOut,
      call: async () => {
        if (!calls++) return step('continue', [read, edit])
        throw new DOMException('The operation was aborted.', timedOut ? 'TimeoutError' : 'AbortError')
      },
    })
    if (!timedOut) {
      await assert.rejects(run, /aborted/)
      continue
    }
    const result = await run
    assert.equal(result.kind, 'stopped')
    assert.match(result.reply, /time limit/)
    assert.match(result.reply, /was not checked/)
  }
})

test('continue phrases, work summaries and memory of past tasks', async () => {
  const { continueOnly, workSummary } = await import('../../backend/src/agent/memory.ts')
  for (const yes of [
    'continue',
    'Please continue.',
    'keep going',
    'Continue from where you left off',
    'resume',
  ])
    assert.ok(continueOnly.test(yes), yes)
  for (const no of ['continue with a dark mode toggle', 'Keep the header', 'try again'])
    assert.ok(!continueOnly.test(no), no)
  const summary = workSummary(
    [
      { before: app, after: { ...app, text: app.text.replace('Hello, Rally.', 'Pocket Budget') } },
      { before: null, after: { id: 'n', path: 'src/budget.test.ts', folder: false, text: 'a\nb\n' } },
      { before: { ...app, id: 'old', path: 'src/old.ts' }, after: null },
      { before: null, after: { id: 'l', path: 'package-lock.json', folder: false, text: '{}' } },
    ],
    ['Read src/App.tsx', 'Ran `npm test` · exit 0 · 1 s', 'Checks passed'],
  )!
  assert.match(
    summary,
    /edited src\/App\.tsx \(\+1 -1 lines\): -"<h1>Hello, Rally\.<\/h1>" \+"<h1>Pocket Budget<\/h1>"/,
  )
  assert.match(summary, /created src\/budget\.test\.ts \(3 lines\)/)
  assert.match(summary, /deleted src\/old\.ts/)
  assert.doesNotMatch(summary, /package-lock|Read src/)
  assert.match(summary, /Ran `npm test` · exit 0/)
  assert.match(summary, /Checks passed$/)
  const long = workSummary(
    Array.from({ length: 80 }, (_, i) => ({
      before: null,
      after: { id: 'f' + i, path: 'src/file' + i + '.ts', folder: false, text: 'x' },
    })),
  )!
  assert.ok(long.length <= 1601 && long.endsWith('…'))
  const memory = memoryContext({ ...post, id: 'next' }, [{ ...post, summary }])
  assert.equal(memory.recent[0].work, summary)
})

test('context parts split a measured request by what it contains', async () => {
  const { contextParts } = await import('../../backend/src/agent/budget.ts')
  const input = JSON.stringify({
    projectFiles: [{ path: 'a.ts', text: 'x'.repeat(6000) }],
    recent: [{ request: 'y'.repeat(1000) }],
    draftFiles: [{ path: 'b.ts', text: 'z'.repeat(2000) }],
    paths: ['a.ts'],
  })
  const parts = contextParts('i'.repeat(1000), input, 10_000)
  const total = Object.values(parts).reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(total - 10_000) <= 5, String(total))
  assert.ok(parts.files > parts.work && parts.work > parts.conversation)
  assert.ok(parts.instructions > 0 && parts.other > 0)
  // Later steps of a task count as work, and the opening message is still split by content.
  const later = contextParts('i'.repeat(1000), '{"results":[]}', 10_000, [
    { input, step: { message: 'w'.repeat(20_000) } },
  ])
  const sum = Object.values(later).reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(sum - 10_000) <= 5, String(sum))
  assert.ok(later.work > later.files && later.files > later.conversation)
})

test('a finish that only announces the work asks once for the edits', async () => {
  const events: string[] = []
  const script = [
    step('continue', [read]),
    step('finish', [], "I've inspected the app. I'm ready to build the habit tracker."),
    step('finish', [{ ...edit }], 'Updated the title.'),
  ]
  const result = await runAgent({
    ...options,
    activity: (s) => events.push(s),
    call: async () => script.shift(),
  })
  assert.ok(events.includes('No file changed. Asking for a concrete change once.'))
  assert.equal(result.kind, 'finish')
  assert.match(result.reply, /Updated the title\./)
})

test('a deadline during the final check still keeps the draft', async () => {
  let checks = 0
  const result = await runAgent({
    ...options,
    calls: 2,
    timedOut: () => checks > 0,
    call: async () => step('continue', [read, edit]),
    check: async () => {
      checks++
      throw new DOMException('The operation timed out.', 'TimeoutError')
    },
  })
  assert.equal(result.kind, 'stopped')
  assert.match(result.reply, /time limit/)
  assert.match(result.changes![0].after!.text, /Updated title/)
})

test('a finish that says work remains keeps its edits and asks for the rest', async () => {
  const events: string[] = []
  const inputs: string[] = []
  const script = [
    step('continue', [read]),
    step('finish', [edit], 'I added the title first, then I’ll connect the form.'),
    step(
      'finish',
      [{ ...edit, match: 'Updated title', text: 'Connected title' }],
      'Connected the form. I did not add email: the app has no server to send it.',
    ),
  ]
  const result = await runAgent({
    ...options,
    activity: (s) => events.push(s),
    call: async (input) => {
      inputs.push(input)
      return script.shift()
    },
  })
  assert.ok(events.includes('The model said work remains. Asking it to finish the request.'))
  assert.match(JSON.parse(inputs[2]).correction, /said work remains: "I added the title first/)
  assert.equal(result.kind, 'finish')
  assert.match(result.changes![0].after!.text, /Connected title/)
  assert.match(result.reply, /I did not add email/)
})

test('steps that only re-read known files are told to edit, without losing any tools', async () => {
  const hints: (string | undefined)[] = []
  const result = await runAgent({
    ...options,
    async call(input, { final }) {
      assert.equal(final, false)
      hints.push(JSON.parse(input).nextStep)
      if (hints.length === 1) return step('continue', [read])
      if (hints.length === 2) return step('continue', [{ tool: 'search_files', query: 'Hello' }])
      return step('finish', [edit], 'Updated the title.')
    },
  })
  assert.equal(result.kind, 'finish')
  assert.deepEqual(hints.slice(0, 2), [undefined, undefined])
  assert.match(hints[2]!, /already in this conversation. Make the edits now/)
})

test('a task keeps a working log: notes, tools, what they returned and checks', async () => {
  const steps: { note?: string; tools?: string[]; saw?: Record<string, unknown>[]; check?: string }[] =
    []
  const script = [
    step('continue', [read], 'Reading the app first.'),
    step('finish', [edit], 'Updated the title.'),
  ]
  const result = await runAgent({ ...options, steps, call: async () => script.shift() })
  assert.equal(result.kind, 'finish')
  assert.equal(steps[0].note, 'Reading the app first.')
  assert.deepEqual(steps[0].tools, ['read_file src/App.tsx'])
  assert.match(JSON.stringify(steps[0].saw), /read_file/)
  // Writes keep only their path and whether they changed anything.
  assert.deepEqual(steps[1].saw, [{ tool: 'edit_file', path: 'src/App.tsx', staged: true }])
  assert.match(steps.at(-1)!.check!, /compile passed/)
})

test('earlier turns carry their logs, the conversation leads the request, and oversized requests shed old logs first', async () => {
  const { fitRequest } = await import('../../backend/src/agent/budget.ts')
  const log = [
    { note: 'Read the form', saw: [{ tool: 'read_file', path: 'a.ts', text: 'x'.repeat(30_000) }] },
    ...Array.from({ length: 50 }, () => ({ note: 'n'.repeat(600) })),
  ]
  const turns = [
    { ...post, id: 'a', at: 1, steps: log },
    { ...post, id: 'b', at: 2, steps: log },
  ]
  const memory = memoryContext({ ...post, id: 'next', at: 3 }, turns.slice().reverse())
  assert.equal(memory.recent.length, 2)
  assert.equal(memory.recent[0].steps?.length, log.length)
  assert.doesNotMatch(JSON.stringify(memory), /xxxx/)
  let first = ''
  await runAgent({
    ...options,
    contextTokens: 900_000,
    context: { request: 'Change the title', ...memory },
    async call(input) {
      first ||= input
      return step('finish', [{ ...edit }], '')
    },
  }).catch(() => {})
  assert.ok(first.indexOf('"recent"') < first.indexOf('"projectFiles"'))
  // A small window drops the oldest working log before any whole turn.
  const input = JSON.stringify({ recent: structuredClone(memory.recent), request: 'Change the title' })
  const fitted = fitRequest(input, (value) => ({ body: value }), 1_000_000, 1000, 15_000)
  const kept = JSON.parse(JSON.parse(fitted.body)).recent
  assert.equal(kept.length, 2)
  assert.equal(kept[0].steps, undefined)
  assert.ok(kept[1].steps)
  // A request without a conversation still fits or fails cleanly.
  assert.throws(
    () =>
      fitRequest(
        JSON.stringify({ request: 'x'.repeat(90_000) }),
        (value) => ({ body: value }),
        1_000_000,
        1000,
        1000,
      ),
    /context limit/,
  )
})

test('empty steps reset after an edit, and a repeat checks the draft instead of stopping blind', async () => {
  const events: string[] = []
  const script = [
    step('continue', [], 'Planning the change.'),
    step('continue', [read]),
    step('continue', [edit]),
    step('continue', [], 'Inspecting the staged draft.'),
    step('continue', [], 'Still inspecting.'),
  ]
  const result = await runAgent({
    ...options,
    calls: 10,
    activity: (s) => events.push(s),
    call: async () => script.shift(),
  })
  // An edit between empty steps reset the allowance; the repeat after it checked the draft.
  assert.equal(events.filter((e) => e === 'The model returned no actions. Retrying once.').length, 2)
  assert.equal(result.kind, 'partial')
  assert.match(result.reply, /Partial draft/)
  assert.match(result.changes![0].after!.text, /Updated title/)
})

test('requests to write tests are told apart from keeping tests passing', async () => {
  const { asksToWriteTests, isTestFile } = await import('../../backend/src/agent/test-output.ts')
  for (const yes of [
    'Add a weekly summary view that reuses the toggle component you built, and add a test for it.',
    'Write Vitest tests for the helper',
    'Put the logic in a pure module and cover them with Vitest tests',
    'tests for the CSV parser',
  ])
    assert.ok(asksToWriteTests(yes), yes)
  for (const no of ['Make sure the tests pass', 'Fix the failing test', 'Show the latest contests'])
    assert.ok(!asksToWriteTests(no), no)
  for (const yes of [
    'src/habits.test.ts',
    'src/App.spec.tsx',
    'test/tasks.test.js',
    'src/__tests__/a.ts',
  ])
    assert.ok(isTestFile(yes), yes)
  for (const no of ['src/testing.ts', 'src/latest.ts', 'src/App.tsx']) assert.ok(!isTestFile(no), no)
})

test('only a real test case counts as adding tests', async () => {
  const { addsTests } = await import('../../backend/src/agent/test-output.ts')
  const before = "import { it, expect } from 'vitest'\nit('adds', () => {\n  expect(1).toBe(1)\n})\n"
  assert.ok(!addsTests(before, before + '\n'))
  assert.ok(!addsTests(before, before + '// weekly summary coverage\n'))
  assert.ok(addsTests(before, before + "it('summarises a week', () => {\n  expect(2).toBe(2)\n})\n"))
  assert.ok(addsTests(before, before.replace('toBe(1)', 'toBe(1)\n  expect(week()).toHaveLength(7)')))
  assert.ok(addsTests('', before))
})

test('a passing draft is reviewed against the request; gaps go back once and the verdict replaces claims', async () => {
  const events: string[] = []
  const inputs: { stage?: string; input: string }[] = []
  const reviews = [
    {
      items: [
        { item: 'Change the title', status: 'done', note: '' },
        { item: 'Add a subtitle', status: 'missing', note: 'no subtitle in App.tsx' },
      ],
    },
    {
      items: [
        { item: 'Change the title', status: 'done', note: '' },
        { item: 'Add a subtitle', status: 'done', note: '' },
        { item: 'Email a weekly report', status: 'not possible', note: 'needs an email service' },
      ],
    },
  ]
  const script = [
    step('continue', [read]),
    step('finish', [edit], 'Changed the title and added a subtitle and tests.'),
    step(
      'finish',
      [{ ...edit, match: 'Updated title', text: 'Updated title</h1><p>Subtitle</p><h1 hidden>' }],
      '',
    ),
  ]
  const result = await runAgent({
    ...options,
    review: true,
    context: { request: 'Change the title, add a subtitle and email me a weekly report' },
    activity: (s) => events.push(s),
    async call(input, { stage }) {
      inputs.push({ stage: stage?.type, input })
      return stage?.type === 'review' ? reviews.shift() : script.shift()
    },
  })
  assert.equal(result.kind, 'finish')
  // The reviewer saw the request and the changes, not the model's note.
  const first = JSON.parse(inputs.find((i) => i.stage === 'review')!.input)
  assert.match(first.request, /add a subtitle/)
  assert.equal(first.changes[0].path, 'src/App.tsx')
  assert.doesNotMatch(JSON.stringify(first), /added a subtitle and tests/)
  assert.ok(
    events.includes('Review against the request · 1 item not done yet. Asking Rally to finish them.'),
  )
  const after = inputs[inputs.findIndex((i) => i.stage === 'review') + 1]
  assert.match(JSON.parse(after.input).correction, /Add a subtitle \(no subtitle in App\.tsx\)/)
  // The verdict replaces the model's own account.
  assert.doesNotMatch(result.reply, /added a subtitle and tests/)
  assert.match(result.reply, /\*\*Checked against your request\*\*/)
  assert.match(result.reply, /- ✓ Add a subtitle/)
  assert.match(result.reply, /- ⊘ Email a weekly report — needs an email service/)
})

test('edits tolerate wrong indentation and trailing spaces, but never guess between two places', async () => {
  const { looseEdit } = await import('../../backend/src/agent/tools.ts')
  const source = 'def run():\n    if ready:\n        go()\n    done()\n'
  // The model quoted the lines without indentation and wrote the new code the same way.
  assert.equal(
    looseEdit(source, 'if ready:\n    go()', 'if ready:\n    go(fast=True)'),
    'def run():\n    if ready:\n        go(fast=True)\n    done()\n',
  )
  assert.equal(looseEdit('a  \nb\n', 'a\nb', 'c'), 'c\n')
  assert.equal(looseEdit('x()\ny()\nx()\n', '  x()', 'z()'), undefined)
  assert.equal(looseEdit('x()\n', 'nothing here', 'z()'), undefined)
  const draft = new Draft([app], [app.id])
  draft.run(read)
  draft.run({ ...edit, match: '  <h1>Hello, Rally.</h1>  ', text: '<h1>Loose</h1>' })
  assert.match(draft.changes[0].after!.text, /<h1>Loose<\/h1>/)
})

test('a skipped edit keeps the rest of its batch, and the finish waits for the resent edit', async () => {
  const events: string[] = []
  const inputs: string[] = []
  const bad = { ...edit, match: 'Not in the file', text: 'x' }
  const script = [
    step('continue', [read]),
    step('finish', [edit, bad], 'Done.'),
    step('finish', [{ ...edit, match: 'Updated title', text: 'Updated title!' }], 'Done.'),
  ]
  const result = await runAgent({
    ...options,
    activity: (s) => events.push(s),
    call: async (input) => {
      inputs.push(input)
      return script.shift()
    },
  })
  assert.ok(
    events.includes('Skipped edit_file src/App.tsx · Match missing or ambiguous. Reread this file.'),
  )
  assert.ok(!events.some((e) => e.startsWith('Batch discarded')))
  // The good edit from the mixed batch was kept, and the model was told to resend only the bad one.
  const third = JSON.parse(inputs[2])
  assert.deepEqual(third.staged, [app.path])
  assert.match(JSON.stringify(third.results), /Only this edit was skipped/)
  assert.equal(result.kind, 'finish')
  assert.match(result.changes![0].after!.text, /Updated title!/)
})

test('git diff in the private copy answers from the draft instead of failing', async () => {
  let ran = 0
  const result = await runAgent({
    ...workspaceOptions,
    contextTokens: 900_000,
    context: { request: 'Change the heading' },
    runCommand: async () => {
      ran++
      return { exitCode: 0, timedOut: false, output: '', files: [], deletes: [], seconds: 0 }
    },
    async call(input) {
      const state = JSON.parse(input)
      if (!state.results?.length)
        return step('continue', [
          { ...edit, match: 'Hello, Rally.', text: 'Hi' },
          { tool: 'run_command', command: 'git diff -- src/App.tsx' },
        ])
      assert.match(JSON.stringify(state.results), /no git history/)
      assert.match(JSON.stringify(state.results), /"kind":"modified"/)
      return step('finish', [], 'Changed the heading.')
    },
  })
  assert.equal(ran, 0)
  assert.equal(result.kind, 'finish')
})

test('an unusable reply is asked again with the same results, and the task still finishes', async () => {
  const inputs: Record<string, any>[] = []
  const events: string[] = []
  const steps: { note?: string }[] = []
  const script = [
    () => step('continue', [read]),
    () => ({ kind: 'continue', tools: [{ tool: 'no_such_tool' }] }),
    () => {
      throw new BadReply('it was not valid JSON')
    },
    () => step('finish', [edit], 'Updated the title.'),
  ]
  const result = await runAgent({
    ...options,
    steps,
    activity: (text) => events.push(text),
    call: async (input) => {
      inputs.push(JSON.parse(input))
      return script.shift()!()
    },
  })
  assert.equal(result.changes?.length, 1)
  assert.equal(events.filter((e) => /Asking again/.test(e)).length, 2)
  assert.equal(inputs[1].replyProblem, undefined)
  assert.match(inputs[2].replyProblem, /not a valid step/)
  assert.match(inputs[3].replyProblem, /not valid JSON/)
  // The file it read is still in the request it answers.
  assert.deepEqual(inputs[2].results, inputs[1].results)
  assert.deepEqual(inputs[3].results, inputs[1].results)
  assert.equal(steps.filter((s) => s.note?.startsWith('Unusable reply')).length, 2)
})

test('repeated unusable replies and unexpected errors keep the draft unless the user cancelled', async () => {
  const run = (failure: () => unknown, cancelled = false) => {
    let calls = 0
    const result = runAgent({
      ...options,
      cancelled: () => cancelled,
      call: async () => (calls++ ? failure() : step('continue', [edit])),
    })
    return { result, calls: () => calls }
  }
  const unusable = run(() => ({ kind: 'nonsense' }))
  assert.equal((await unusable.result).changes?.length, 1)
  assert.equal(unusable.calls(), 4)
  const crash = () => {
    throw new TypeError('private project text')
  }
  const crashed = await run(crash).result
  assert.equal(crashed.changes?.length, 1)
  assert.doesNotMatch(JSON.stringify(crashed), /private project text/)
  await assert.rejects(run(crash, true).result, TypeError)
})

test('rereading a file the task already changed brings a reminder to act, until the next edit', async () => {
  const reminders: (string | undefined)[] = []
  let calls = 0
  await runAgent({
    ...options,
    calls: 12,
    call: async (input) => {
      reminders.push(JSON.parse(input).nextStep)
      calls++
      if (calls === 1) return step('continue', [edit])
      // Different searches and ranges, so no step repeats an earlier one.
      if (calls <= 7)
        return step('continue', [
          calls % 2
            ? { ...read, start: 1, end: calls }
            : { tool: 'search_files', query: 'title' + calls },
        ])
      if (calls === 8)
        return step('continue', [{ ...edit, match: 'Updated title', text: 'Second title' }])
      return step('finish', [], 'Updated the title.')
    },
  })
  assert.equal(calls, 9)
  assert.deepEqual(reminders.slice(0, 6), Array(6).fill(undefined))
  assert.match(reminders[6]!, /only read or searched.*answer the question/)
  assert.equal(reminders[8], undefined)
})

test('an answer that only announces edits is asked for them once', async () => {
  const inputs: string[] = []
  const result = await runAgent({
    ...options,
    check: async () => [],
    async call(input) {
      inputs.push(input)
      return inputs.length === 1
        ? step('answer', [], "I'll build this in a few steps with a header and a grid.")
        : step('finish', [edit], 'Changed the heading.')
    },
  })
  assert.equal(result.kind, 'finish')
  assert.match(inputs[1], /no file has changed/)
  for (const text of [
    'The build runs in a private copy. You can change the color in src/style.css.',
    "The header is fixed. If you want, I'll add a second row.",
    'I will explain how the grid works.',
  ])
    assert.equal(announcesEdits(text), false, text)
  for (const text of [
    'Okay, I will now implement the board.',
    'Card counts exist.\n\nLet me add labels.',
  ])
    assert.equal(announcesEdits(text), true, text)
})

test('a question that only announces a fix keeps the draft and asks for the edits', async () => {
  let calls = 0
  const result = await runAgent({
    ...options,
    check: async () => [],
    async call() {
      calls++
      if (calls === 1) return step('continue', [edit], 'Changed the heading.')
      if (calls === 2) return step('ask', [], 'There is a syntax error in App.tsx. Let me fix it.')
      return step('finish', [{ tool: 'write_file', path: 'src/style.css', text: 'body{margin:0}' }])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 2)
})

test('work without its notes is kept, while a question without its text is asked again', async () => {
  let calls = 0
  const result = await runAgent({
    ...options,
    check: async () => [],
    async call(input) {
      calls++
      if (calls === 1) return { kind: 'ask', tools: [] }
      assert.match(input, /could not be used/)
      return { kind: 'finish', tools: [edit] }
    },
  })
  assert.equal(calls, 2)
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 1)
})

test('new files the page never loads go back once to be connected', async () => {
  const inputs: string[] = [],
    events: string[] = []
  const result = await runAgent({
    ...options,
    activity: (text) => events.push(text),
    check: async () => [],
    async call(input) {
      inputs.push(input)
      return inputs.length === 1
        ? step(
            'finish',
            [
              {
                tool: 'create_file',
                path: 'src/Board.tsx',
                text: "import { list } from './board/data'\n",
              },
              { tool: 'create_file', path: 'src/board/data.ts', text: 'export const list = []\n' },
            ],
            'Built the board.',
          )
        : step('finish', [{ ...edit, text: 'Board' }, connect('./Board')], 'Connected the board.')
    },
  })
  assert.match(inputs[1], /never loads these new files.*src\/Board\.tsx, src\/board\/data\.ts/)
  assert.ok(events.includes('The page does not use the new files yet. Asking Rally to connect them.'))
  assert.equal(result.kind, 'finish')
  assert.deepEqual(
    unconnected(
      [
        ...base,
        { id: 'a', folder: false, path: 'src/a.css', text: '' },
        { id: 'b', folder: false, path: 'src/a.test.ts', text: '' },
      ],
      ['src/a.css', 'src/a.test.ts', 'src/style.css'],
    ),
    ['src/a.css'],
  )
})

const at = (path: string, text = ''): Source => ({ id: path, path, folder: false, text })

test('an import that leads nowhere is answered with the path that works', () => {
  const sources = [
    at('src/game/HUD.ts', "import { Car } from '../car/Car'"),
    at('src/game/car/Car.ts'),
    at('src/game/car/Car.css'),
    at('src/ui/index.ts'),
    at('server/src/api.ts'),
  ]
  const typescript = (path: string, name: string) => ({
    message: `npm run typecheck failed:\n${path}(2,21): error TS2307: Cannot find module '${name}' or its corresponding type declarations.`,
  })
  // The error that kept a real task busy for 17 steps.
  assert.match(
    importHint(typescript('src/game/HUD.ts', '../car/Car'), sources)!,
    /In src\/game\/HUD\.ts, change the import '\.\.\/car\/Car' to '\.\/car\/Car'\. .*means src\/car\/Car, which does not exist; the file is src\/game\/car\/Car\.ts/,
  )
  // An ending the import already had stays, and an index file goes by its folder.
  assert.match(
    importHint(typescript('src/game/HUD.ts', '../car/Car.js'), sources)!,
    /to '\.\/car\/Car\.js'/,
  )
  assert.match(importHint(typescript('src/game/HUD.ts', './ui'), sources)!, /to '\.\.\/ui'/)
  assert.match(
    importHint(typescript('server/src/api.ts', './Car'), sources)!,
    /'\.\.\/\.\.\/src\/game\/car\/Car'/,
  )
  assert.match(
    importHint(typescript('src/game/HUD.ts', './Missing'), sources)!,
    /no project file has that name/,
  )
  // The path from the project root, which a model wrote after reading a hint.
  assert.match(
    importHint(typescript('src/game/HUD.ts', 'src/game/car/Car'), sources)!,
    /to '\.\/car\/Car'\. Imports of project files are relative/,
  )
  // Vite prints the full path in the container. The instant compiler names the file separately.
  const vite = 'Could not resolve "../car/Car" from "/home/node/.rally/agent/src/game/HUD.ts"'
  assert.match(importHint({ message: vite }, sources)!, /to '\.\/car\/Car'/)
  const instant = {
    message: 'Cannot import ../car/Car. Use a relative file or react.',
    path: 'src/game/HUD.ts',
  }
  assert.match(importHint(instant, sources)!, /to '\.\/car\/Car'/)
  assert.equal(importHint(typescript('src/game/HUD.ts', './car/Car'), sources), undefined)
  assert.equal(importHint({ message: "error TS2307: Cannot find module 'three'" }, sources), undefined)
})

test('a failing type check shows its first errors, and an error is recognized after its line moves', () => {
  const error = (line: number, text: string) => `src/a.ts(${line},5): error TS2322: ${text}`
  const long = failureText(
    ['> tsc', error(1, 'First ' + 'x'.repeat(900)), ...Array(20).fill(error(9, 'y'.repeat(200)))].join(
      '\n',
    ),
  )
  assert.match(long, /^src\/a\.ts\(1,5\): error TS2322: First/)
  assert.match(long, /\d+ more type errors$/)
  assert.ok(long.length <= 1900)
  assert.equal(
    failureText('x'.repeat(3000) + 'AssertionError'),
    ('x'.repeat(3000) + 'AssertionError').slice(-1900),
  )
  const groups = (...messages: string[]) => [...errorGroups(messages.map((message) => ({ message })))]
  const [[key, group]] = groups(error(4, "Cannot find '../x'"))
  assert.deepEqual(groups([error(88, "Cannot find '../x.ts'"), error(90, 'Other')].join('\n')), [
    [key, { count: 2, text: "src/a.ts: Cannot find '../x.ts'" }],
  ])
  assert.equal(group.count, 1)
  const [[timed]] = groups('AssertionError: at src/a.test.ts:4:2 in 12 ms')
  assert.equal(groups('AssertionError: at src/a.test.ts:9:7 in 8ms')[0][0], timed)
})

// A project whose check fails until src/App.tsx holds the right import.
const broken = "src/App.tsx(1,1): error TS2305: Module './x' has no exported member 'Y'."
const circling = {
  ...options,
  calls: 14,
  repairs: 3,
  check: async (sources: Source[]) =>
    sources.find((f) => f.path === app.path)!.text.includes('Right') ? [] : [{ message: broken }],
}

test('an error that survives a fix gets a second opinion, and the model is told to change its approach', async () => {
  const asked: Record<string, any>[] = []
  const events: string[] = []
  const inputs: Record<string, any>[] = []
  const titles = ['Wrong', 'Still wrong', 'Wrong again', 'Right']
  const opinion = { cause: 'Y is not exported.', path: app.path, replace: 'Still wrong', with: 'Right' }
  const result = await runAgent({
    ...circling,
    activity: (e) => events.push(e),
    async ask(type, input) {
      assert.equal(type, 'unstick')
      asked.push(input)
      return opinion as never
    },
    async call(input) {
      inputs.push(JSON.parse(input))
      const n = inputs.length - 1
      return step(
        'finish',
        [{ ...edit, match: n ? titles[n - 1] : edit.match, text: titles[n] }],
        'Try ' + n,
      )
    },
  })
  assert.equal(result.kind, 'finish')
  // The first failure is an ordinary repair.
  assert.equal(inputs[1].nextStep, undefined)
  assert.equal(inputs[1].secondOpinion, undefined)
  assert.match(
    inputs[2].nextStep,
    /going in circles.*did not remove: src\/App\.tsx: Module.*change your approach/,
  )
  assert.deepEqual(inputs[2].secondOpinion, opinion)
  // The next one would edit text that is no longer there, so it is not passed on.
  assert.equal(asked.length, 2)
  assert.match(inputs[3].nextStep, /going in circles/)
  assert.doesNotMatch(inputs[3].nextStep, /secondOpinion/)
  assert.match(asked[1].tried.join(), /Replaced Still wrong with Right/)
  assert.match(asked[0].error, /TS2305/)
  assert.match(asked[0].files[0].text, /Still wrong/)
  assert.ok(events.some((e) => /same error survived/.test(e)))
})

test('steps that only inspect a failing draft bring a fresh look, then stop with the draft kept', async () => {
  let asked = 0
  let calls = 0
  const reminders: (string | undefined)[] = []
  const inspect = (withHelp: boolean) => {
    asked = calls = reminders.length = 0
    return runAgent({
      ...circling,
      repairs: 2,
      ask: withHelp ? async () => (asked++, undefined) : undefined,
      runCommand: async () => ({
        exitCode: 0,
        timedOut: false,
        output: 'ok',
        seconds: 1,
        files: [],
        deletes: [],
      }),
      async call(input) {
        reminders.push(JSON.parse(input).nextStep)
        return calls++
          ? step('continue', [{ tool: 'run_command', command: 'cat ' + calls }])
          : step('finish', [edit])
      },
    })
  }
  for (const withHelp of [true, false]) {
    const result = await inspect(withHelp)
    assert.equal(result.kind, 'stopped')
    assert.match(result.stopReason!, /same error without changing the draft/)
    assert.equal(result.changes?.length, 1)
    // One edit, three looks, the reminder, then four more looks.
    assert.equal(calls, 8)
    assert.equal(asked, withHelp ? 1 : 0)
    assert.equal(reminders[3], undefined)
    assert.match(reminders[4]!, /going in circles.*changed nothing/)
  }
})

test('a reply that stops partway is sent back for the edits, and a real answer is not', async () => {
  const reply = 'The file was not found at the expected path. The structure needs another look.'
  for (const outcome of ['unfinished', 'answered', undefined]) {
    let calls = 0
    const result = await runAgent({
      ...options,
      check: async () => [],
      ask: async (type, input) => {
        assert.equal(type, 'ending')
        assert.equal((input as { reply: string }).reply, reply)
        return (outcome ? { outcome } : undefined) as never
      },
      call: async () => (calls++ ? step('finish', [edit]) : step('answer', [], reply)),
    })
    assert.equal(result.kind, outcome === 'unfinished' ? 'finish' : 'answer')
  }
})

test('work after a passing finish that never passes again leaves the passing draft on offer', async () => {
  const run = (end: (calls: number) => unknown, extra = {}) => {
    let calls = 0
    return runAgent({
      ...options,
      review: true,
      calls: 5,
      check: async (sources) =>
        sources.find((f) => f.path === app.path)!.text.includes('Worse') ? [{ message: 'broken' }] : [],
      call: async (_input, { stage }) => {
        if (stage) return { items: [{ item: 'Faster', status: 'missing', note: '' }] }
        if (!calls++) return step('finish', [edit], 'Updated the title.')
        if (calls === 2) return step('continue', [{ ...edit, match: 'Updated title', text: 'Worse' }])
        return end(calls)
      },
      ...extra,
    })
  }
  const limit = await run((calls) => step('continue', [{ ...read, start: 1, end: calls }]))
  const late = await run(
    () => {
      throw new Error('aborted')
    },
    // After the deadline the task cannot report activity any more.
    { timedOut: () => true },
  )
  for (const result of [limit, late]) {
    assert.equal(result.kind, 'partial')
    assert.match(result.changes![0].after!.text, /Updated title/)
    assert.match(result.stopReason!, /last version that passed its checks/)
    assert.match(result.reply, /press Continue to finish it[^]*✗ Faster/)
  }
})
