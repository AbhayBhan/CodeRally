import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inverse, reconcile, type Post, type Source, type Change } from '@rally/shared'
import { runAgent } from '../../backend/src/agent/orchestrator.ts'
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
      if (script.length === 3) assert.doesNotMatch(input, /Hello, Rally/)
      if (script.length === 2) assert.match(input, /Hello, Rally/)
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
      /Invalid model action/,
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
      assert.deepEqual(state.readOnlyPaths, [dependency.path])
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
        assert.ok(data.paths.includes(app.path))
        if (++turns === 1) return step('ask', [], question + '\n\n' + handoff)
        assert.match(input, /Hello, Rally/)
        assert.match(input, /min-height/)
        assert.doesNotMatch(input, /show me your current/)
        return step('ask', [], plan ? question + '\n\n' + handoff : question)
      },
    })
    assert.equal(turns, 2)
    assert.deepEqual(events.sort(), ['Read src/App.tsx', 'Read src/style.css'])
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
  ]
  await assert.rejects(
    runAgent({
      ...options,
      call: async (input) => {
        if (script.length === 1) {
          const next = JSON.parse(input)
          assert.deepEqual(next.staged, [])
          assert.match(input, /whole batch was discarded/)
          assert.doesNotMatch(input, /Updated title/)
        }
        return script.shift()
      },
      check: async () => assert.fail('no private build expected'),
    }),
    /no changes/,
  )
})

test('DeepSeek can announce a plan after reading the starter and then submit a compiled edit', async () => {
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
    call: async (input) => {
      const ctx = JSON.parse(input)
      if (script.length === 1) {
        assert.match(ctx.correction, /no tools/)
        assert.match(ctx.plan, /portfolio/)
        assert.equal(ctx.results.length, files.length)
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
    /Invalid model action/,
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
        assert.match(input, /Home/)
        assert.match(input, /Hello, Rally/)
        assert.match(input, /min-height/)
        assert.match(
          state.results.find((r: { path: string }) => r.path === missing.path).error,
          /unavailable/,
        )
      }
      if (script.length === 1) {
        assert.equal(state.results.filter((r: { path: string }) => r.path === navbar.path).length, 1)
        assert.match(state.nextStep, /Use the results/)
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
        if (calls === 3) assert.match(JSON.parse(input).nextStep, /Use the results/)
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
    compactContext: true,
    async call(input, writeOnly) {
      calls++
      if (calls < 3) {
        assert.equal(writeOnly, false)
        return step('continue', [read])
      }
      assert.equal(writeOnly, true)
      assert.match(JSON.parse(input).nextStep, /deliver the plan/)
      assert.match(input, /Hello, Rally/)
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
      assert.equal(state.results.length, 1)
      assert.equal(state.results[0].path, nav.path)
      assert.equal(state.results[0].result.text, nav.text)
      assert.equal(state.toolsLeft, options.tools - 1)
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

test('the last two edit requests prioritize finishing and compiler repair', async () => {
  const script = [
    step('continue', [read]),
    step('finish', [{ ...edit, text: '{' }]),
    step('finish', [{ ...edit, match: '<h1>{</h1>', text: '<h1>Fixed</h1>' }]),
  ]
  const result = await runAgent({
    ...options,
    calls: 3,
    async call(input, finalize) {
      assert.equal(finalize, script.length <= 2)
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

test('a retry can inspect the rest of a small project in one batch and recover from an empty finish', async () => {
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
    async call(input, finalize, prepare) {
      const state = JSON.parse(input)
      calls++
      assert.equal(state.retry.editGoal, prior.prompt)
      assert.equal(state.results[0].path, navbar.path)
      assert.equal(finalize, true)
      assert.deepEqual(
        state.results.map((r: { path: string }) => r.path).sort(),
        [...state.paths].sort(),
      )
      assert.deepEqual(state.staged, [])
      if (calls === 1) {
        assert.equal(prepare, true)
        return step('plan', [], 'Check the active state on scroll.')
      }
      assert.equal(prepare, false)
      assert.match(state.plan, /active state/)
      if (calls === 2) return step('finish')
      assert.match(state.correction, /no edits/)
      return step('finish', [{ ...edit, path: navbar.path }])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(calls, 3)
  assert.equal(result.changes?.[0].after?.path, navbar.path)
})

test('empty finishes cannot loop, publish an empty draft or spend beyond the task limit', async () => {
  let calls = 0
  await assert.rejects(
    runAgent({
      ...options,
      context: { request: 'Fix src/App.tsx' },
      async call() {
        calls++
        return step('finish')
      },
      async check() {
        return assert.fail('empty draft reached the compiler')
      },
    }),
    /no changes/,
  )
  assert.equal(calls, 2)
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

test('automatic inspection stays bounded for larger projects and explicit read-only work', async () => {
  const large = { ...app, id: 'large', path: 'src/large.ts', text: 'x'.repeat(8001) }
  for (const plan of [true, false]) {
    let calls = 0
    await runAgent({
      ...options,
      plan,
      base: plan ? base : [...base, large],
      context: { request: 'Explain src/App.tsx' },
      async call(input, finalize) {
        if (++calls === 1) return step('continue', [{ ...read, path: 'src/main.tsx' }])
        assert.equal(finalize, false)
        assert.equal(JSON.parse(input).results.length, 2)
        assert.doesNotMatch(input, /xxxxxxxxxx/)
        return step('answer', [], 'This app renders a counter.')
      },
    })
  }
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

test('focused edits can acquire the remaining files locally on the second step', async () => {
  let calls = 0
  const result = await runAgent({
    ...options,
    context: { request: 'Update the heading in src/App.tsx' },
    async call(input, finalize) {
      const state = JSON.parse(input)
      if (++calls === 1) {
        assert.equal(state.results.length, 1)
        return step('continue', [{ ...read, path: 'src/style.css' }])
      }
      assert.equal(finalize, true)
      assert.equal(state.results.length, 3)
      assert.ok(state.results.some((r: { path: string }) => r.path === 'src/main.tsx'))
      return step('finish', [edit])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(calls, 2)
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

test('a component read includes matching default styles without granting CSS writes', async () => {
  const navbar = {
    ...app,
    id: 'nav',
    path: 'src/Navbar.tsx',
    text: '<nav className="island menu"></nav>',
  }
  const css = { ...app, id: 'style', path: 'src/menu.css', text: '.menu { font-weight: bold; }' }
  const result = await runAgent({
    ...options,
    base: [...base, navbar, css],
    scope: [navbar.id],
    context: { request: 'Fix src/Navbar.tsx' },
    async call(input) {
      const state = JSON.parse(input)
      assert.deepEqual(
        state.results.map((r: { path: string }) => r.path),
        [navbar.path, css.path],
      )
      assert.ok(state.readOnlyPaths.includes(css.path))
      assert.equal(state.toolsLeft, options.tools - 2)
      return step('ask', [], 'Should the navigation float?')
    },
  })
  assert.equal(result.kind, 'ask')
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
    async call(input, finalize, prepare) {
      calls++
      assert.ok(calls <= 2)
      assert.equal(finalize, true)
      assert.deepEqual(JSON.parse(input).retry.relatedReports, [prior.prompt])
      if (prepare) return step('plan', [], 'Shorten the heading.')
      return step('finish', [{ ...edit, text: 'Hi' }])
    },
  })
  assert.equal(calls, 2)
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
    async call(input, _write, _prepare, _batch, stage) {
      const state = JSON.parse(input)
      assert.equal(state.request, appBrief)
      calls++
      assert.ok(stage && stage.type !== 'chat' && stage.type !== 'review')
      if (stage.type === 'outline') {
        assert.equal(state.modules.length, 5)
        assert.equal(state.results.length, 3)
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
    async call(input, _write, _prepare, _batch, stage) {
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
      async call(_input, _write, _prepare, _batch, stage) {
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
      async call(_input, _write, _prepare, _batch, stage) {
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
    async call(input, _write, _prepare, _batch, stage) {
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
    async call(_input, writeOnly, _prepare, batch) {
      switch (++calls) {
        case 1:
          return step(
            'continue',
            base.filter((f) => !f.folder).map((f) => ({ ...read, path: f.path })),
          )
        case 2:
          assert.equal(writeOnly, true)
          assert.equal(batch, true)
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
    async call(input, _write, _prepare, _batch, stage) {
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
    async call(_input, _write, _prepare, _batch, stage) {
      calls++
      assert.ok(stage && stage.type !== 'chat' && stage.type !== 'review')
      if (stage.type === 'outline') return outline
      if (calls > 2) throw new OutputLimit()
      return groupResponse(stage.paths)
    },
  })
  assert.equal(calls, 4)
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
test('compact tasks break repeated file reads even with new terminal results between them', async (t) => {
  const first = {
    id: 'settings',
    path: 'src/settings.ts',
    folder: false,
    text: 'export const enabled = false\n' + '// other settings\n'.repeat(620),
  }
  const second = {
    id: 'service',
    path: 'src/service.ts',
    folder: false,
    text: 'export const timeout = 10\n' + '// service details\n'.repeat(620),
  }
  const firstRead = { ...read, path: first.path }
  const secondRead = { ...read, path: second.path }
  const diagnostic = { tool: 'run_command', command: 'npm run typecheck' }
  const fix = { ...edit, path: second.path, match: 'timeout = 10', text: 'timeout = 20' }
  const dependency = { tool: 'add_package', name: 'dayjs' }
  const version = '1.11.13'
  const { withDependency } = await import('../../backend/src/agent/packages.ts')

  for (const scenario of ['edit', 'empty response', 'unchanged dependency']) {
    await t.test(scenario, async () => {
      const recover = scenario !== 'empty response'
      const existingDependency = scenario === 'unchanged dependency'
      const events: string[] = []
      const script = [
        step('continue', [firstRead]),
        step('continue', [secondRead]),
        step('continue', [firstRead]),
        step('continue', [diagnostic]),
        step('continue', [secondRead]),
        ...(existingDependency ? [step('continue', [dependency])] : []),
        recover
          ? step('continue', [fix])
          : step('continue', [], 'I will update the setting in the next step.'),
        ...(recover ? [step('finish')] : []),
      ]
      const result = await runAgent({
        ...workspaceOptions,
        base: [
          ...vite.map((file) =>
            existingDependency && file.path === 'package.json'
              ? { ...file, text: withDependency(file.text, dependency.name, version) }
              : file,
          ),
          first,
          second,
        ],
        scope: [...workspaceOptions.scope, first.id, second.id],
        calls: 10,
        context: { request: 'Increase the service timeout' },
        contextTokens: 12_000,
        compactContext: true,
        activity: (event) => events.push(event),
        async resolvePackage() {
          return version
        },
        async runCommand() {
          return { exitCode: 0, timedOut: false, output: 'OK', seconds: 1, files: [], deletes: [] }
        },
        async call(input, writeOnly) {
          assert.ok(script.length)
          const state = JSON.parse(input)
          const response = script.shift()!
          if (
            response.tools.includes(dependency) ||
            response.tools.includes(fix) ||
            (!recover && !script.length)
          ) {
            assert.equal(writeOnly, true)
            assert.match(
              state.nextStep,
              existingDependency && response.tools.includes(fix)
                ? /already up to date/
                : /Stage a concrete edit/,
            )
            assert.match(input, /timeout = 10/)
          }
          if (response.kind === 'finish') {
            assert.equal(writeOnly, false)
            assert.equal(state.staged[0], second.path)
          }
          return response
        },
      })
      assert.equal(script.length, 0)
      assert.equal(result.kind, recover ? 'finish' : 'blocked')
      if (recover) assert.match(result.changes![0].after!.text, /timeout = 20/)
      else assert.match(result.reply, /revisiting the same files/)
      if (existingDependency) {
        assert.equal(result.changes?.length, 1)
        assert.ok(events.includes('Package already up to date · dayjs'))
        assert.ok(!events.some((event) => event.startsWith('Added package')))
      }
    })
  }
})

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

test('rereading a file already changed in the draft reuses draftFiles instead of reading it', async () => {
  const events: string[] = []
  const inputs: string[] = []
  const result = await runAgent({
    ...workspaceOptions,
    context: { request: 'Add a helper module' },
    activity: (s) => events.push(s),
    async call(input) {
      inputs.push(input)
      if (inputs.length === 1)
        return step('continue', [
          { tool: 'create_file', path: 'src/helper.ts', text: 'export const one = 1\n' },
        ])
      if (inputs.length === 2)
        return step('continue', [{ tool: 'read_file', path: 'src/helper.ts', start: 0, end: 0 }])
      return step('finish', [])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.ok(events.includes('Reused src/helper.ts'))
  assert.ok(!events.includes('Read src/helper.ts'))
  const third = JSON.parse(inputs[2])
  assert.equal(third.draftFiles[0].path, 'src/helper.ts')
  assert.ok(
    third.results.some(
      (r: { path?: string; result?: { note?: string } }) =>
        r.path === 'src/helper.ts' && r.result?.note === 'The current text is in draftFiles.',
    ),
  )
})

test('a staged file outside a compact prompt can still be read from the draft', async () => {
  const path = 'src/helper.ts'
  const inputs: string[] = []
  const result = await runAgent({
    ...workspaceOptions,
    contextTokens: 12_000,
    compactContext: true,
    context: { request: 'Add a helper module' },
    async call(input) {
      inputs.push(input)
      if (inputs.length === 1)
        return step('continue', [
          { tool: 'create_file', path, text: 'export const one = 1\n' + '// retained\n'.repeat(1000) },
        ])
      if (inputs.length === 2) return step('continue', [{ tool: 'read_file', path, start: 1, end: 1 }])
      return step('finish', [])
    },
  })
  assert.equal(result.kind, 'finish')
  const second = JSON.parse(inputs[1])
  assert.ok(second.staged.includes(path))
  assert.equal(second.draftFiles, undefined)
  const observation = JSON.parse(inputs[2]).results.find((r: { path?: string }) => r.path === path)
  assert.match(observation.result.text, /export const one = 1/)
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

test('ranged rereads of draft files reuse context; ranged reads of project files return text', async () => {
  const events: string[] = []
  let n = -1
  const result = await runAgent({
    ...workspaceOptions,
    // With a context budget every project file is in projectFiles and counts as read.
    contextTokens: 900_000,
    context: { request: 'Rewrite the app heading' },
    activity: (s) => events.push(s),
    async call() {
      n++
      if (n === 0)
        return step('continue', [
          { tool: 'edit_file', path: 'src/App.tsx', match: 'Hello, Rally.', text: 'Pocket Budget' },
        ])
      if (n === 1)
        return step('continue', [
          { tool: 'read_file', path: 'src/App.tsx', start: 1, end: 5 },
          { tool: 'read_file', path: 'src/style.css', start: 2, end: 4 },
        ])
      return step('finish', [
        {
          tool: 'write_file',
          path: 'src/App.tsx',
          text: 'export default function App() { return null }\n',
        },
      ])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.ok(events.includes('Reused src/App.tsx'))
  // A line range of an unchanged project file is read for real: models loop on a note.
  assert.ok(events.includes('Read src/style.css'))
  assert.ok(!events.includes('Read src/App.tsx'))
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
    async call(input, _write, _prepare, _batch, stage) {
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
    async call(input) {
      const state = JSON.parse(input)
      const ran = state.results?.find((r: { tool: string }) => r.tool === 'run_command')
      if (!ran) return step('continue', [{ tool: 'run_command', command: 'npm install dayjs' }])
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

test('a repeated terminal diagnostic reuses its output and stops with a report', async () => {
  const diagnostic = { tool: 'run_command', command: 'npm run typecheck' }
  const output = 'src/App.tsx(9,7): error TS1005'
  const events: string[] = []
  let calls = 0
  let runs = 0
  const result = await runAgent({
    ...workspaceOptions,
    context: { request: 'Fix the error in the terminal' },
    contextTokens: 12_000,
    compactContext: true,
    activity: (s) => events.push(s),
    async runCommand() {
      runs++
      return { exitCode: 1, timedOut: false, output, seconds: 1, files: [], deletes: [] }
    },
    async call(input, writeOnly) {
      calls++
      if (calls === 3) {
        const state = JSON.parse(input)
        assert.equal(writeOnly, false)
        assert.match(state.nextStep, /try a different diagnostic/)
        const commands = state.results.filter((r: { tool: string }) => r.tool === 'run_command')
        assert.equal(commands.length, 1)
        assert.equal(commands[0].result.output, output)
        assert.equal(commands[0].note, 'Reused the previous result from this draft.')
      }
      return step('continue', [diagnostic])
    },
  })
  assert.equal(calls, 3)
  assert.equal(runs, 1)
  assert.equal(result.kind, 'blocked')
  assert.equal(result.changes, undefined)
  assert.match(result.reply, /`npm run typecheck` exited 1/)
  assert.ok(events.some((event) => event.startsWith('Reused command result')))
})

test('a terminal diagnostic runs again after an intervening command or edit', async () => {
  const diagnostic = { tool: 'run_command', command: 'npm test' }
  const install = { tool: 'run_command', command: 'npm install' }
  const fixture = { path: 'src/math.ts', text: 'export const answer = 41\n', id: 'math', folder: false }
  const fixed = fixture.text.replace('41', '42')
  const runs: string[] = []
  const script = [
    step('continue', [diagnostic]),
    step('continue', [diagnostic]),
    step('continue', [install, diagnostic]),
    step('finish', [{ tool: 'write_file', path: fixture.path, text: fixed }, diagnostic]),
  ]
  const result = await runAgent({
    ...workspaceOptions,
    base: [...vite, fixture],
    scope: [...workspaceOptions.scope, fixture.id],
    context: { request: 'Fix the test failure in src/math.ts' },
    contextTokens: 12_000,
    compactContext: true,
    async runCommand(files, command) {
      const text = files.find(({ path }) => path === fixture.path)?.text
      runs.push(command)
      const exitCode = command === diagnostic.command && text !== fixed ? 1 : 0
      return { exitCode, timedOut: false, output: '', seconds: 1, files: [], deletes: [] }
    },
    async call() {
      return script.shift()
    },
  })
  assert.deepEqual(runs, ['npm test', 'npm install', 'npm test', 'npm test'])
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.[0]?.after?.text, fixed)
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
test('a task whose commands show nothing needs changing succeeds with a report', async () => {
  const run = async () => ({
    exitCode: 0,
    timedOut: false,
    output: 'up to date',
    seconds: 1,
    files: [],
    deletes: [],
  })
  let calls = 0
  const silent = await runAgent({
    ...workspaceOptions,
    context: { request: 'Run the installs and update everything in packages' },
    runCommand: run,
    async call() {
      calls++
      if (calls === 1)
        return step('continue', [{ ...read }, { tool: 'run_command', command: 'npm install' }])
      return step('finish')
    },
  })
  assert.equal(silent.kind, 'answer')
  assert.match(silent.reply, /No file changes were needed/)
  assert.match(silent.reply, /`npm install` exited 0/)
  const explained = await runAgent({
    ...workspaceOptions,
    context: { request: 'Check the packages' },
    runCommand: run,
    async call(input) {
      if (!JSON.parse(input).results?.length)
        return step('continue', [{ tool: 'run_command', command: 'npm outdated' }])
      return step('finish', [], 'All packages are current and the build passes.')
    },
  })
  assert.equal(explained.kind, 'answer')
  assert.match(explained.reply, /^All packages are current/)
})

test('workspace drafts without check scripts say they were not checked', async () => {
  const result = await runAgent({
    ...workspaceOptions,
    verify: true,
    verifyCommand: () => undefined,
    async call(input) {
      if (!JSON.parse(input).results?.length) return step('continue', [{ ...read }])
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
    async call(input, _write, _prepare, _batch, stage) {
      stages.push(stage?.type)
      const state = JSON.parse(input)
      assert.ok(state.paths.includes('src/App.tsx'))
      assert.equal(state.results, undefined)
      assert.doesNotMatch(input, /Hello, Rally/)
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
test('project files arrive in context, so edits need no read steps and stay current', async () => {
  const inputs: Record<string, any>[] = []
  const events: string[] = []
  const result = await runAgent({
    ...options,
    contextTokens: 900_000,
    context: { request: 'Rename the title in App.tsx' },
    activity: (s) => events.push(s),
    async call(input) {
      const state = JSON.parse(input)
      inputs.push(state)
      if (inputs.length === 1) {
        assert.equal(Object.keys(state)[0], 'projectFiles')
        assert.deepEqual(
          state.projectFiles.map((f: { path: string }) => f.path),
          ['src/App.tsx', 'src/main.tsx', 'src/style.css'],
        )
        return step('continue', [{ ...read }])
      }
      if (inputs.length === 2) {
        assert.deepEqual(state.results.at(-1).result, {
          unchanged: true,
          note: 'The full text is in projectFiles.',
        })
        return step('continue', [{ ...edit }])
      }
      if (inputs.length === 3) {
        assert.match(state.draftFiles[0].text, /Updated title/)
        return step('finish', [
          { tool: 'edit_file', path: app.path, match: 'Updated title', text: 'Final title' },
        ])
      }
      return assert.fail('no further calls')
    },
  })
  assert.equal(result.kind, 'finish')
  assert.match(result.changes![0].after!.text, /Final title/)
  assert.ok(!events.some((e) => e.startsWith('Read ')), events.join('\n'))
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
    async call(input, _w, _p, _b, stage) {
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
    steps: [{ note: 'Explained useState' }],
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
  assert.deepEqual(context.recent![1].steps, done.steps)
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
    async call(input) {
      const state = JSON.parse(input)
      assert.deepEqual(state.app, { state: 'ready' })
      assert.deepEqual(state.secrets, ['API_KEY'])
      const read = state.results?.find((r: { tool: string }) => r.tool === 'read_logs')
      if (!read) return step('continue', [{ tool: 'read_logs' }])
      assert.deepEqual(read.result, logs)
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
  assert.ok(events.includes('No edits received. Requesting a concrete change once.'))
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

test('two steps that only re-read known files end exploration and ask for edits', async () => {
  const events: string[] = []
  const modes: boolean[] = []
  const result = await runAgent({
    ...options,
    contextTokens: 900_000,
    activity: (s) => events.push(s),
    async call(_input, writeOnly) {
      modes.push(writeOnly)
      if (!writeOnly) return step('continue', [read, { tool: 'search_files', query: 'Hello' }])
      return step('finish', [edit], 'Updated the title.')
    },
  })
  assert.deepEqual(modes, [false, false, true])
  assert.ok(
    events.includes('Every file Rally asked for is already in its context. Asking for edits only.'),
  )
  assert.equal(result.kind, 'finish')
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
  assert.match(JSON.stringify(steps[0].saw), /Hello, Rally/)
  // Writes keep only their path: the files themselves are in context.
  assert.deepEqual(steps[1].saw, [{ tool: 'edit_file', path: 'src/App.tsx', staged: true }])
  assert.match(steps.at(-1)!.check!, /compile passed/)
})

test('earlier turns carry their logs, the conversation leads the request, and oversized requests shed old logs first', async () => {
  const { fitRequest } = await import('../../backend/src/agent/budget.ts')
  const log = [
    { note: 'Read the form', saw: [{ tool: 'read_file', path: 'a.ts', text: 'x'.repeat(30_000) }] },
  ]
  const turns = [
    { ...post, id: 'a', at: 1, steps: log },
    { ...post, id: 'b', at: 2, steps: log },
  ]
  const memory = memoryContext({ ...post, id: 'next', at: 3 }, turns.slice().reverse())
  assert.equal(memory.recent.length, 2)
  assert.deepEqual(memory.recent[0].steps, log)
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
    async call(input, _w, _p, _b, stage) {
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
  assert.match(third.draftFiles[0].text, /Updated title/)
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
