import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inverse, reconcile, type Change, type Diagnostic, type Post, type Source } from '@rally/shared'
import { runAgent, type Step } from '../../backend/src/agent/orchestrator.ts'
import { installed, isBareInstall, isCheck, isServer } from '../../backend/src/agent/commands.ts'
import { BadReply } from '../../backend/src/agent/budget.ts'
import {
  announcesEdits,
  errorGroups,
  jsxPath,
  importHint,
  nestedHooks,
  unconnected,
} from '../../backend/src/agent/heuristics.ts'
import { errorText, failures, listErrors } from '../../backend/src/agent/test-output.ts'
import { applyChecked } from '../../backend/src/agent/apply.ts'
import { fingerprint } from '../../backend/src/agent/compile.ts'
import { materialize } from '../../backend/src/agent/tree.ts'
import { Draft, placeholder } from '../../backend/src/agent/tools.ts'
import { BuildPlan, appRequest } from '../../backend/src/agent/build-plan.ts'
import { autofix, culprit } from '../../backend/src/agent/autofix.ts'
import {
  callHints,
  libraryFacts,
  lookupCommand,
  readLookup,
  wanted,
} from '../../backend/src/agent/declarations.ts'
import { finishedParts, schemaFor } from '../../backend/src/agent/step.ts'
import { memoryContext, updateMemories } from '../../backend/src/agent/memory.ts'
import { outlineOf, viewOf } from '../../backend/src/agent/view.ts'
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
    // The failed import is fixed in a small call of its own.
    { edits: [{ path: app.path, match: 'hero/Heros', text: 'hero/Hero' }] },
  ]
  const result = await runAgent({
    ...options,
    activity: (t) => events.push(t),
    call: async (input, { stage }) => {
      if (script.length === 3) assert.match(input, /Hello, Rally/)
      assert.equal(stage?.type, script.length === 1 ? 'repair' : undefined)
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
      if (script.length === 1) assert.match(state.diagnostics, /^src\/theme\.ts\n  Syntax error/)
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
  // The last turns arrive in full, oldest first. Older ones are one line each, and the oldest are
  // chosen by what they have in common with the request.
  assert.equal(context.recent.length, 3)
  assert.equal(context.earlier.length, 20)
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
    call: async (input) => {
      const ctx = JSON.parse(input)
      if (script.length === 1) {
        assert.match(ctx.correction, /no tools/)
        // The log says what it did before, and the files are still in view.
        assert.match(ctx.log.at(-1), /portfolio/)
        assert.equal(ctx.files.length, files.length)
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
  assert.equal(events.filter((s) => s.includes('Asking again')).length, 1)
})

test('empty continuations have two retries per task, even with intervening reads', async () => {
  const script = [
    step('continue', []),
    step('continue', [read]),
    step('continue', []),
    step('continue', [], 'The title is in App.tsx.'),
  ]
  const result = await runAgent({
    ...options,
    call: async (input) => {
      const { correction, files } = JSON.parse(input)
      if (script.length === 2) assert.equal(correction, undefined)
      // The last try has what it read in view again.
      if (script.length === 1) {
        assert.match(correction, /no tools/)
        assert.ok(files.some((f: Source) => f.path === app.path))
      }
      return script.shift()
    },
    check: async () => assert.fail(),
  })
  // The team hears where it got to, instead of only an error.
  assert.equal(result.kind, 'blocked')
  assert.match(result.reply, /No files changed.*still open[^]*not verified: The title is in App\.tsx\./)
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
      assert.equal(state.files.find((f: { path: string }) => f.path === nav.path).text, nav.text)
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
        assert.ok(state.files.some((f: { path: string }) => f.path === navbar.path))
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

test('a file too large for one request is shown in part, and the rest on request', async () => {
  const line = (n: number) => `export const value${n} = '${'x'.repeat(40)}'`
  const text = Array.from({ length: 900 }, (_, i) => line(i + 1)).join('\n')
  const large = { ...app, id: 'large', path: 'src/large.ts', text }
  let calls = 0
  const result = await runAgent({
    ...options,
    contextTokens: 12_000,
    base: [...base, large],
    context: { request: 'Explain the last values of large.ts' },
    async call(input) {
      const { files, outline } = JSON.parse(input)
      const shown = files.filter((f: { path: string }) => f.path === large.path)
      if (++calls === 1) {
        // The outline still has the line numbers to ask for.
        assert.ok(shown.every((f: { lines?: string }) => f.lines))
        assert.match(JSON.stringify(outline), /src\/large\.ts.*900.*1 export const value1/)
        return step('continue', [{ ...read, path: large.path, start: 880, end: 890 }])
      }
      const asked = shown.find((f: { text: string }) => f.text.includes(line(885)))
      assert.match(asked.lines, /^8\d\d-\d{3} of 900$/)
      assert.ok(!asked.text.includes(line(700)))
      return step('answer', [], 'They are long lines.')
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
const planned = (path: string, lines: number, purpose = 'Part of the app', exports = '') => ({
  path,
  purpose,
  exports,
  lines,
})
const outline = {
  contract: 'Use a named Home and label',
  files: [
    planned('src/data.ts', 200, 'Sample records', 'label: string'),
    planned('src/pages/Home.tsx', 200, 'Main screen', 'Home(): JSX.Element'),
    planned('src/App.tsx', 200),
    planned('src/style.css', 200),
  ],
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

test('a new app is planned once and written in groups, and a cut off group is split in two', async () => {
  const { OutputLimit } = await import('../../backend/src/agent/budget.ts')
  const events: string[] = []
  const written: string[][] = []
  let calls = 0
  const result = await runAgent({
    ...options,
    // Room for two of the planned files in each reply.
    outputTokens: 8400,
    context: { request: appBrief },
    activity: (s) => events.push(s),
    async call(input, { stage }) {
      const state = JSON.parse(input)
      assert.equal(state.request, appBrief)
      calls++
      if (stage?.type === 'outline') return outline
      assert.ok(stage?.type === 'files')
      assert.deepEqual(state.currentGroup, stage.paths)
      assert.equal(state.contract, outline.contract)
      if (calls === 3) throw new OutputLimit()
      // Later groups get the outline of what was written, never its text.
      if (stage.paths.includes('src/App.tsx')) {
        assert.match(JSON.stringify(state.outline), /export const label/)
        assert.doesNotMatch(input, /<h1>/)
      }
      written.push(stage.paths)
      return groupResponse(stage.paths)
    },
  })
  assert.deepEqual(written, [['src/data.ts', 'src/pages/Home.tsx'], ['src/App.tsx'], ['src/style.css']])
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 4)
  assert.equal(events.filter((s) => s.startsWith('Compiling')).length, 1)
  assert.match(app.text, /Hello, Rally/)
})

test('the file plan keeps the entry, needs an app and writes it and its styles last', () => {
  const plan = new BuildPlan(true, 9000)
  assert.throws(() => plan.acceptPlan({ ...outline, files: [] }), /Plan at most/)
  assert.throws(
    () => plan.acceptPlan({ ...outline, files: [...outline.files, planned('../x.ts', 9)] }),
    /Plan only source files/,
  )
  const packages = plan.acceptPlan({
    contract: 'x',
    files: [
      planned('src/App.tsx', 100),
      planned('src/main.tsx', 20),
      planned('./src/car.ts', 240),
      planned('src/track.ts', 250),
      planned('src/hud.ts', 250),
    ],
    packages: ['three', 'react', '@types/three', 'three'],
  })
  assert.deepEqual(packages, ['three'])
  assert.deepEqual(plan.outline!.groups, [
    ['src/car.ts', 'src/track.ts', 'src/hud.ts'],
    ['src/App.tsx', 'src/style.css'],
  ])
})

test('file groups cannot overwrite earlier work, and a wrong import path is corrected for free', async () => {
  let calls = 0
  const result = await runAgent({
    ...options,
    context: { request: appBrief },
    async call(input, { stage }) {
      calls++
      if (stage?.type === 'outline') return outline
      if (stage?.type === 'files') {
        if (calls === 2) return groupResponse(['src/other.ts'])
        if (calls === 3) assert.match(input, /Invalid files/)
        const group = groupResponse(stage.paths)
        if (group.files[app.path])
          group.files[app.path] = sampleFiles[app.path].replace('./pages/Home', './Home')
        return group
      }
      return assert.fail('a wrong import path is corrected without the model')
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(calls, 6)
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
    { request: appBrief + ' Keep everything in a single file.' },
    { request: appBrief + ' Start from src/App.tsx.' },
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
        const style = JSON.parse(input)
        assert.equal(
          style.appMarkup,
          '<div class="layout"><header/><div class="body"><aside class="sidebar"/><main/></div></div>',
        )
        assert.match(style.classNames, /sidebar/)
        assert.match(style.classNames, /stats-grid/)
        assert.ok(style.classNames.split(' ').length <= 20)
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
  assert.equal(result.changes?.length, 4)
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
  assert.equal(result.changes?.length, 1)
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
      return { version: '6.7.4' }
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
      return { version: '3.2.1' }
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

test('a file opened again shows its current text once, and never an older copy', async () => {
  const events: string[] = []
  const inputs: string[] = []
  const filler = Array.from({ length: 600 }, (_, i) => `export const n${i} = ${i} // filler`).join('\n')
  const big = [at('src/one.ts', filler), at('src/two.ts', filler)]
  await runAgent({
    ...workspaceOptions,
    base: [...vite, ...big],
    scope: [...vite, ...big].map((f) => f.id),
    context: { request: 'Rename the title and add a helper' },
    activity: (s) => events.push(s),
    async call(input) {
      inputs.push(input)
      if (inputs.length === 1)
        return step('continue', [{ ...read, path: 'src/two.ts', start: 300, end: 302 }])
      if (inputs.length === 2)
        return step('continue', [
          edit,
          { ...edit, path: 'src/two.ts', match: 'n300 = 300', text: 'n300 = 7' },
        ])
      return step('finish', [])
    },
  })
  assert.ok(events.includes('Read src/two.ts'))
  const { files, results } = JSON.parse(inputs[2])
  const [two] = files.filter((f: { path: string }) => f.path === 'src/two.ts')
  assert.match(two.text, /n300 = 7/)
  assert.match(two.lines, /^29\d-3\d\d of 600$/)
  assert.doesNotMatch(inputs[2], /n300 = 300|"text":"[^"]*n5 = 5/)
  // Results say what happened. The text itself is only in files.
  assert.ok(JSON.stringify(results).length < 300)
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

test('a file shown whole is not opened again, and may be replaced', async () => {
  const events: string[] = []
  const inputs: string[] = []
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
    async call(input) {
      inputs.push(input)
      return script.shift()
    },
  })
  assert.equal(result.kind, 'finish')
  assert.ok(events.includes('Reused src/style.css'))
  assert.ok(JSON.parse(inputs[1]).files.some((f: { path: string }) => f.path === 'src/style.css'))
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
      return { version: name === 'antd' ? '6.7.4' : '6.1.0' }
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
  assert.ok(groups.length >= 1)
  assert.deepEqual(
    groups.flat(),
    outline.files.map((f) => f.path),
  )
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
  const { resolvePackage, withDependency } = await import('../../backend/src/agent/packages.ts')
  for (const bad of ['Antd', 'https://evil.example/x.tgz', '../x', 'antd@6', 'git+ssh://x'])
    await assert.rejects(resolvePackage(bad), /plain npm package name/)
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
    async resolvePackage() {
      return { version: '1.11.13' }
    },
    async call(input) {
      const { results, log } = JSON.parse(input)
      if (!log) return step('continue', [{ tool: 'run_command', command: 'npm install dayjs' }])
      assert.match(log[0], /ran `npm install dayjs`, exit 0, changed package\.json, package-lock\.json/)
      if (!results) return step('finish')
      const [ran] = results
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
    async call(input) {
      if (!JSON.parse(input).log) return step('continue', [{ ...read }])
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
      return { version: '15.0.3' }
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
test('each step carries the current files and a log of the work, never the earlier messages', async () => {
  const sent: Record<string, any>[] = []
  const script = [
    step('continue', [read], 'Checking the heading.'),
    step('continue', [edit], 'Changed the heading. Next the final wording.'),
    step('finish', [{ ...edit, match: 'Updated title', text: 'Final title' }]),
  ]
  const result = await runAgent({
    ...options,
    context: { request: 'Rename the title in App.tsx' },
    async call(input) {
      sent.push(JSON.parse(input))
      return script.shift()
    },
  })
  assert.equal(result.kind, 'finish')
  assert.match(result.changes![0].after!.text, /Final title/)
  const shown = (state: Record<string, any>) =>
    state.files.find((f: { path: string }) => f.path === app.path).text
  // The request and the current text come with every step.
  for (const state of sent) assert.equal(state.request, 'Rename the title in App.tsx')
  assert.match(shown(sent[0]), /Hello, Rally/)
  assert.match(shown(sent[2]), /Updated title/)
  assert.doesNotMatch(JSON.stringify(sent[2]), /Hello, Rally/)
  // The log says what was done, and the last results are sent once.
  assert.equal(sent[0].log, undefined)
  assert.match(sent[2].log[0], /Checking the heading/)
  assert.match(sent[2].log[1], /edited src\/App\.tsx \(\+1 -1\) — Changed the heading/)
  assert.deepEqual(sent[2].results, [
    { tool: 'edit_file', path: app.path, result: { staged: app.path } },
  ])
  assert.deepEqual(sent[2].staged, [app.path])
})

test('a request stays small however much a long task has written', async () => {
  const { render } = await import('../../backend/src/agent/view.ts')
  const sizes: number[] = []
  let last: Record<string, any> = {}
  let n = 0
  const body = (i: number) =>
    Array.from({ length: 200 }, (_, k) => `  const step${k} = ${i} * ${k} + offset`).join('\n')
  const result = await runAgent({
    ...options,
    calls: 30,
    contextTokens: 900_000,
    check: async () => [],
    async call(input) {
      sizes.push(render(input).length)
      last = JSON.parse(input)
      if (++n === 16) return step('finish', [connect('./part1')], 'Added the modules.')
      return step(
        'continue',
        [
          {
            tool: 'create_file',
            path: `src/part${n}.ts`,
            text: `export function part${n}(offset: number) {\n${body(n)}\n}\n`,
          },
        ],
        'Added part ' + n,
      )
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 16)
  // Fifteen files of 7,000 characters are staged. While the project is small it is sent whole, and
  // after that the model sees what each file offers.
  assert.ok(Math.max(...sizes) < 19_000, sizes.join())
  assert.ok(sizes.at(-1)! < 4000, sizes.join())
  assert.match(JSON.stringify(last.outline), /1 export function part15\(offset: number\)/)
  assert.match(last.log.at(-1), /created src\/part15\.ts \(203 lines\) — Added part 15/)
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

test('files that a request names and the model leaves out are handed out in groups', async () => {
  const files = [
    at('src/track.ts', 'export const track = 1\n'),
    at('src/camera.ts', "import { track } from './track'\nexport const camera = track\n"),
    at('src/hud.ts', "import { camera } from './camera'\nexport const hud = camera\n"),
  ]
  type Input = {
    request: string
    later: string[]
    done: string[]
    outline: unknown
    correction?: string
  }
  const run = async (
    request: string,
    script: unknown[],
    revise: (paths: string[]) => Record<string, string> = () => ({}),
    outputTokens = 6000,
  ) => {
    const groups: string[][] = []
    const inputs: Input[] = []
    const result = await runAgent({
      ...options,
      base: [...base, ...files],
      scope: [...options.scope, ...files.map((f) => f.id)],
      context: { request },
      outputTokens,
      check: async () => [],
      async call(input, { stage }) {
        inputs.push(JSON.parse(input))
        if (stage?.type !== 'revise') return script.shift()
        groups.push(stage.paths)
        return { files: Object.fromEntries(stage.paths.map((p) => [p, revise(stage.paths)[p] ?? ''])) }
      },
    })
    return { result, groups, inputs }
  }
  const all = 'Fix track.ts, camera.ts and hud.ts, and call them from the app.'
  const claim = step('finish', [edit], 'Rewrote track.ts, camera.ts and hud.ts.')
  const good = await run(all, [claim], () => ({
    'src/track.ts': 'export const track = 2\n',
    'src/camera.ts': "import { track } from './track'\nexport const camera = track + 1\n",
  }))
  // A file comes after the ones it uses. hud.ts needed no change.
  assert.deepEqual(good.groups, [['src/track.ts', 'src/camera.ts', 'src/hud.ts']])
  assert.equal(good.result.kind, 'finish')
  assert.equal(good.result.changes?.length, 3)
  assert.equal(good.inputs[1].request, all)
  assert.deepEqual(good.inputs[1].done, ['src/App.tsx'])
  assert.doesNotMatch(good.result.reply, /Not changed, although/)
  // Files that do not fit one reply come in several, and later ones see what the earlier ones declare.
  const long = await run(
    all,
    [claim],
    (paths) =>
      Object.fromEntries(
        paths.map((p) => [p, files.find((f) => f.path === p)!.text + 'export const more = 1\n']),
      ),
    900,
  )
  assert.deepEqual(long.groups, [['src/track.ts', 'src/camera.ts'], ['src/hud.ts']])
  assert.deepEqual(long.inputs[1].later, ['src/hud.ts'])
  assert.match(JSON.stringify(long.inputs[2].outline), /export const more = 1/)
  // The reply says what was left out, whatever the model claims.
  const bad = await run(all, [claim])
  assert.equal(bad.inputs.length, 2)
  assert.match(
    bad.result.reply,
    /\*\*Not changed, although the request names them:\*\* `src\/track\.ts`/,
  )
  // One file may be named for reference, and a stack trace names places.
  for (const request of [
    'Use the value of track.ts in the title of App.tsx',
    'Fix this in App.tsx: Error at track.ts:12:4, camera.ts:3:1 and hud.ts:9:2',
  ])
    assert.equal((await run(request, [step('finish', [edit], 'Done.')])).inputs.length, 1)
})

test('errors come with what the project and its packages really declare', async () => {
  const car = at(
    'src/car.ts',
    "import { Group } from 'three'\nexport function createCar(name: string, parent: Group): Car {\n  parent.add(body)\n}\n",
  )
  const main = at(
    'src/App.tsx',
    "import { Scene } from 'three'\nconst car = createCar('red', scene)\nrenderer.setSize(width, height, ratio)\nmatrix.rotateZ(1)\n",
  )
  const error = (line: number, column: number, message: string) => ({
    path: main.path,
    line,
    column,
    message,
  })
  const errors = [
    error(
      2,
      30,
      "TS2741: Property 'isGroup' is missing in type 'Scene<E>' but required in type 'Group<E>'.",
    ),
    error(
      3,
      33,
      "TS2345: Argument of type 'number' is not assignable to parameter of type 'boolean | undefined'.",
    ),
    error(4, 8, "TS2339: Property 'rotateZ' does not exist on type 'Matrix4'."),
    error(
      4,
      9,
      "TS2353: Object literal may only specify known properties, and 'castShadow' does not exist in type 'Partial<P>'.",
    ),
  ]
  const [call] = callHints(errors, [car, main])
  assert.match(
    call.hint,
    /^src\/car\.ts:2 declares function createCar\(name: string, parent: Group\): Car\./,
  )
  const want = wanted(errors, [car, main])
  assert.deepEqual(want, {
    packages: ['three'],
    types: ['Matrix4'],
    calls: ['setSize'],
    members: ['rotateZ', 'castShadow'],
  })

  // The lookup reads the declarations of the installed packages.
  const dir = mkdtempSync(join(tmpdir(), 'rally-types-'))
  try {
    mkdirSync(join(dir, 'node_modules/@types/three/src'), { recursive: true })
    writeFileSync(
      join(dir, 'node_modules/@types/three/src/all.d.ts'),
      `/** A matrix; with { braces }. */
export class Matrix4 extends Tuple {
    readonly isMatrix4: true;
    /** Turns it. Example: m.makeRotationZ(1); */
    makeRotationZ(theta: number): this;
    set(n11: number, n12: number): this;
}
export class Renderer {
    setSize(width: number, height: number, updateStyle?: boolean): void;
    castShadow: boolean;
}
`,
    )
    const output = execFileSync('bash', ['-c', lookupCommand(want)], { cwd: dir, encoding: 'utf8' })
    const facts = libraryFacts(errors, readLookup('some shell noise\n' + output))
    assert.deepEqual(facts, [
      'Matrix4 has no rotateZ. Similar members: makeRotationZ(theta: number): this. It has: isMatrix4, set, and what Tuple has.',
      'castShadow belongs to Renderer.',
      'The library declares Renderer.setSize(width: number, height: number, updateStyle?: boolean): void.',
    ])
  } finally {
    rmSync(dir, { recursive: true })
  }
  assert.deepEqual(readLookup('declared:{broken'), [])

  // A function typed as taking a group, given the scene everywhere, was meant for the scene.
  const [fix] = autofix([car, main], errors, new Set([car.path, main.path]))
  assert.match(fix.text, /createCar\(name: string, parent: Scene\): Car/)
  assert.deepEqual(autofix([car, main], errors, new Set([main.path])), [])
})

test('a hook inside another hook fails the check, because the page would not start', async () => {
  const component = (body: string) =>
    at(
      'src/App.tsx',
      `export default function App() {\n  // Don't panic (\n${body}\n  return <p title="it's">Hi</p>\n}\n`,
    )
  const bad = component(
    '  useEffect(() => {\n    const points = useMemo(() => [1], [])\n    draw(points)\n  }, [])',
  )
  const [error, ...rest] = nestedHooks(bad)
  assert.deepEqual([error.line, error.column, rest.length], [4, 20, 0])
  assert.match(error.message, /useMemo is called inside useEffect.*without useMemo/)
  for (const fine of [
    '  const a = useRef<Map<string, () => void>>(new Map())\n  useEffect(() => {\n    a.current.clear()\n  }, [])\n  const b = useMemo(() => 1, [])',
    "  useEffect(() => {\n    log('useMemo(') // useState()\n  }, [])",
  ])
    assert.deepEqual(nestedHooks(component(fine)), [])
  // Text it cannot follow is left alone.
  assert.deepEqual(nestedHooks(component('  useEffect(() => { useMemo(() => 1, []) }')), [])

  let calls = 0
  const result = await runAgent({
    ...options,
    check: async () => [],
    async call(input, { stage }) {
      if (!calls++)
        return step('finish', [{ tool: 'write_file', path: 'src/App.tsx', text: bad.text }], 'Done.')
      assert.equal(stage?.type, 'repair')
      assert.match(JSON.parse(input).errors, /4:20 Invalid hook call/)
      return { edits: [{ path: 'src/App.tsx', match: 'useMemo(() => [1], [])', text: '[1]' }] }
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(calls, 2)
})

test('a task sees every file it needs at once, and cannot keep asking for files it was shown', async () => {
  // Six files of about 2,500 tokens: more than a step normally shows, less than a task may need.
  const six = Array.from({ length: 6 }, (_, i) =>
    at(
      `src/part${i}.ts`,
      `export const p${i} = [\n${`  'row of part ${i} with some text',\n`.repeat(210)}]\n`,
    ),
  )
  const acts: boolean[] = []
  const read = (path: string) => ({ tool: 'read_file', path, start: 0, end: 0 })
  const result = await runAgent({
    ...options,
    base: [...base, ...six],
    scope: [...options.scope, ...six.map((f) => f.id)],
    context: {
      request: `Rewrite ${six.map((f) => f.path).join(', ')} so that they use one shared list`,
    },
    check: async () => [],
    async call(input, { act }) {
      const state = JSON.parse(input)
      acts.push(!!act)
      const whole = state.files.filter((f: { lines?: string }) => !f.lines).map((f: Source) => f.path)
      for (const { path } of six) assert.ok(whole.includes(path), path)
      if (acts.length === 1) return step('continue', [read(six[0].path), read(six[5].path)])
      assert.match(state.nextStep, /already in this message.*Make the edits now/)
      return step(
        'finish',
        six.map((f, i) => ({ tool: 'edit_file', path: f.path, match: `p${i} =`, text: `q${i} =` })),
        'Done.',
      )
    },
  })
  assert.equal(result.kind, 'finish')
  assert.deepEqual(acts, [false, true])
  // Such a step has no tool to read with.
  const tools = (act: boolean) => JSON.stringify(schemaFor({ act }))
  assert.match(tools(false), /read_file/)
  assert.doesNotMatch(tools(true), /read_file|search_files|list_files/)
  assert.match(tools(true), /edit_file/)
})

test('a file too long for one reply is changed with edits, never asked for whole again', async () => {
  const { OutputLimit } = await import('../../backend/src/agent/budget.ts')
  const long = (name: string, lines: number) =>
    at(
      `src/${name}.ts`,
      Array.from(
        { length: lines },
        (_, i) => `export const ${name}${i} = 'label ${i} of ${name}'\n`,
      ).join(''),
    )
  const run = async (files: Source[], outputTokens: number, cut = false) => {
    const calls: (string | undefined)[] = []
    const corrections: string[] = []
    const result = await runAgent({
      ...options,
      calls: 12,
      base: [...base, ...files],
      scope: [...options.scope, ...files.map((f) => f.id)],
      context: { request: 'Say item, not label, in orders.ts, billing.ts and stock.ts.' },
      outputTokens,
      check: async () => [],
      async call(input, { stage }) {
        calls.push(stage && 'paths' in stage ? stage.type + ' ' + stage.paths.join() : stage?.type)
        const { correction, files: shown } = JSON.parse(input)
        if (stage?.type === 'review') return { items: [] }
        if (stage?.type === 'revise') {
          if (cut) throw new OutputLimit()
          const text = (path: string) => shown.find((f: Source) => f.path === path).text
          return {
            files: Object.fromEntries(stage.paths.map((p) => [p, text(p).replaceAll('label', 'item')])),
          }
        }
        if (calls.length === 1) return step('finish', [], 'Done.')
        corrections.push(correction)
        return step(
          'finish',
          files
            .filter((f) => correction.includes(f.path) || !/\.ts\b/.test(correction))
            .map((f) => ({ tool: 'edit_file', path: f.path, match: "'label 7 ", text: "'item 7 " })),
          'Changed them.',
        )
      },
    })
    return { result, calls, corrections }
  }
  const files = [long('orders', 550), long('billing', 550), long('stock', 550)]
  // A model with short replies edits them. One with long replies may write them again.
  const short = await run(files, 8000)
  assert.equal(short.result.kind, 'finish')
  assert.equal(short.result.changes?.length, 3)
  assert.ok(!short.calls.some((c) => c?.startsWith('revise')))
  const roomy = await run(files, 32_000)
  assert.equal(roomy.result.changes?.length, 3)
  assert.ok(roomy.calls.some((c) => c?.startsWith('revise')))
  // Short files are written again, and the long one left over is asked for as edits.
  const mixed = await run([long('orders', 20), long('billing', 20), long('stock', 550)], 8000)
  assert.equal(mixed.result.kind, 'finish')
  assert.equal(mixed.result.changes?.length, 3)
  assert.match(mixed.corrections.at(-1)!, /too long to return whole.*src\/stock\.ts/)
  assert.doesNotMatch(mixed.corrections.at(-1)!, /src\/orders\.ts/)
  // Replies that are cut off anyway: the group is split, and no file is asked for whole twice alone.
  const cut = await run([long('orders', 60), long('billing', 60), long('stock', 60)], 8000, true)
  assert.equal(cut.result.kind, 'finish')
  assert.equal(cut.result.changes?.length, 3)
  const whole = cut.calls.filter((c) => c?.startsWith('revise'))
  assert.equal(new Set(whole).size, whole.length)
})

test('what a cut off reply finished is kept, and only the rest is asked for', async () => {
  const { OutputLimit } = await import('../../backend/src/agent/budget.ts')
  const make = (n: number) => ({
    tool: 'create_file',
    path: `src/m${n}.ts`,
    text: `export const m${n} = 1`,
  })
  const inputs: { outputCorrection?: string; log?: string[] }[] = []
  const result = await runAgent({
    ...options,
    check: async () => [],
    async call(input) {
      inputs.push(JSON.parse(input))
      if (inputs.length === 1) throw new OutputLimit({ kind: 'continue', tools: [make(1), make(2)] })
      return step('finish', [connect('./m1')], 'Connected the modules.')
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 3)
  assert.equal(inputs.length, 2)
  assert.match(inputs[1].outputCorrection!, /cut off\. Its complete actions ran/)
  assert.match(inputs[1].log!.at(-1)!, /created src\/m2\.ts/)

  // A planned group keeps its finished files and writes the others next.
  const written: string[][] = []
  let cut = false
  const built = await runAgent({
    ...options,
    context: { request: appBrief },
    async call(_input, { stage }) {
      if (stage?.type === 'outline') return outline
      assert.ok(stage?.type === 'files')
      written.push(stage.paths)
      if (stage.paths.includes('src/App.tsx') && !cut) {
        cut = true
        throw new OutputLimit({ files: { 'src/App.tsx': sampleFiles['src/App.tsx'] } })
      }
      return groupResponse(stage.paths)
    },
  })
  assert.equal(built.kind, 'finish')
  assert.equal(built.changes?.length, 4)
  assert.deepEqual(written.at(-1), ['src/style.css'])
})

test('an item the review found missing is only called worked on when the draft changed after it', async () => {
  const data = Array.from({ length: 130 }, (_, i) => `export const n${i} = ${i}`).join('\n')
  const shown: string[] = []
  const script = [
    step('finish', [edit, connect('./data'), { tool: 'create_file', path: 'src/data.ts', text: data }]),
    step('finish', [], 'It is all complete.'),
  ]
  const result = await runAgent({
    ...options,
    review: true,
    context: { request: 'Change the title and add a subtitle' },
    async call(input, { stage }) {
      if (stage?.type === 'review')
        return {
          items: [
            { item: 'Add a subtitle', status: 'missing', visual: false, note: 'no subtitle in App.tsx' },
          ],
        }
      const state = JSON.parse(input)
      if (state.correction) shown.push(...state.files.map((f: { path: string }) => f.path))
      return script.shift()
    },
  })
  assert.match(result.reply, /- ✗ Add a subtitle — no subtitle in App\.tsx/)
  assert.doesNotMatch(result.reply, /worked on after/)
  // The file it names is in view, so the model need not ask for it.
  assert.ok(shown.includes('src/App.tsx'))
})

test('a step shows the files the request names, then the code it is about, within its budget', () => {
  const many = (name: string) =>
    Array.from({ length: 400 }, (_, i) => `export const ${name}${i} = ${i} // filler line`).join('\n')
  const files = [
    ...base,
    at('src/zebra.ts', many('zebra')),
    at('src/big.ts', many('big')),
    at(
      'src/scene.ts',
      many('scene') +
        '\nexport function createTrees(count: number) {\n  const height = 4\n' +
        '  plant(count)\n  plant(height)\n  shade()\n  water()\n  return count\n}\n' +
        many('more'),
    ),
    at('package-lock.json', '{}'),
  ]
  const show = (request: string, focus: string[] = []) =>
    viewOf(files, { open: new Map(), focus, request, budget: 9000 })
  const named = show('Explain src/big.ts', ['src/big.ts'])
  assert.ok(named.files.some((f) => f.path === 'src/big.ts' && !f.lines))
  assert.ok(!named.files.some((f) => f.path === 'src/zebra.ts'))
  // Everything else is outlined, except lockfiles.
  const outlines = JSON.stringify(named.outline)
  assert.match(outlines, /src\/zebra\.ts/)
  assert.doesNotMatch(JSON.stringify(named), /package-lock/)
  // Only the function that matters is taken from a long file.
  const [trees] = show('Make the trees taller').files.filter((f) => f.path === 'src/scene.ts')
  assert.match(trees.text, /createTrees[^]*height = 4[^]*return count/)
  assert.ok(trees.text.split('\n').length < 40, trees.lines)
})

test('an outline lists exports, members and whole signatures with their lines, without bodies', () => {
  const text = [
    "import { x } from './x'",
    'export const MAX = 12',
    'export class Car {',
    '  speed: number = 0',
    '  private secret = 1',
    '  constructor(',
    '    scene: Scene,',
    '    track: Track,',
    '  ) {',
    '    this.speed = 1',
    '  }',
    '  update(dt: number): void {',
    '    if (dt) this.speed += dt',
    '  }',
    '}',
    'export type Point = {',
    '  x: number',
    '}',
    'const helper = 1',
  ].join('\n')
  assert.equal(
    outlineOf('src/car.ts', text),
    [
      '2 export const MAX = 12',
      '3 export class Car',
      '4   speed: number',
      '6   constructor( scene: Scene, track: Track, )',
      '12   update(dt: number): void',
      '16 export type Point',
      '17   x: number',
    ].join('\n'),
  )
  assert.equal(
    outlineOf('src/a.css', '.card { color: red } .card .title { top: 0 }'),
    'classes: card title',
  )
  // Types inside a signature are not where it ends. A caller that cannot see the last argument leaves
  // it out.
  const nested = [
    'export function createHud(car: { at: () => { x: number } }, config: Config): { show(): void } {',
    '  return make()',
    '}',
    'export const speedOf = (car: Car, unit = "km/h"): number => car.speed',
    "export type Surface = 'road' | 'grass'",
    'export function createCar(scene: Scene) {',
    '  const mesh = new Group()',
    '  const state: State = { speed: 0 }',
    '  function update(dt: number, on: { road: boolean }) {',
    '    return { dt }',
    '  }',
    '  return { mesh, state, update, reset: () => {}, wheels: [1, 2] }',
    '}',
  ].join('\n')
  assert.equal(
    outlineOf('src/hud.ts', nested),
    [
      '1 export function createHud(car: { at: () => { x: number } }, config: Config): { show(): void }',
      '4 export const speedOf = (car: Car, unit = "km/h"): number',
      "5 export type Surface = 'road' | 'grass'",
      '6 export function createCar(scene: Scene) returns { mesh: Group; state: State; update(dt: number, on: { road: boolean }); reset(); wheels }',
    ].join('\n'),
  )
})

test('the server fixes what follows from the errors alone, in files the task changed', () => {
  const at3 = (path: string, line: number, column: number, message: string) => ({
    path,
    line,
    column,
    message,
  })
  const fix = (files: Record<string, string>, errors: Diagnostic[], editable = Object.keys(files)) =>
    Object.fromEntries(
      autofix(
        Object.entries(files).map(([path, text]) => at(path, text)),
        errors,
        new Set(editable),
      ).map((f) => [f.path, f.text]),
    )
  const missing = (module: string, name: string) =>
    `TS2305: Module '"${module}"' has no exported member '${name}'.`
  const car = 'export type Car = { speed: number }\nconst wheels = 4\n'
  // A name from the wrong file, one that is not exported, and one nobody declares.
  assert.deepEqual(
    fix(
      {
        'src/car.ts': car,
        'src/types.ts': 'export type Input = { up: boolean }\n',
        'src/a.ts': "import { Car, Input } from './types'\nimport { wheels } from './car'\n",
      },
      [
        at3('src/a.ts', 1, 10, missing('./types', 'Car')),
        at3(
          'src/a.ts',
          2,
          10,
          `TS2459: Module '"./car"' declares 'wheels' locally, but it is not exported.`,
        ),
        at3('src/a.ts', 1, 10, missing('./types', 'Nowhere')),
      ],
    ),
    {
      'src/car.ts': car.replace('const', 'export const'),
      'src/a.ts': "import { Input } from './types'\nimport { wheels, Car } from './car'\n",
    },
  )
  assert.equal(
    culprit(at3('src/a.ts', 1, 10, missing('./types', 'Nowhere')), [at('src/types.ts'), at('src/a.ts')]),
    'src/types.ts',
  )
  // The type of what a function makes.
  assert.deepEqual(
    fix(
      {
        'src/hud.ts': 'export function createHUD() {\n  return {}\n}\n',
        'src/a.ts': "import { HUD } from './hud'\n",
      },
      [at3('src/a.ts', 1, 10, missing('./hud', 'HUD'))],
    ),
    {
      'src/hud.ts':
        'export function createHUD() {\n  return {}\n}\n\nexport type HUD = ReturnType<typeof createHUD>\n',
    },
  )
  // What React 19 and current Three.js changed, a typo and a quote.
  assert.deepEqual(
    fix(
      {
        'src/App.tsx': [
          "import { useRef } from 'react'",
          'const frame = useRef<Map<string, number>>()',
          'renderer.outputEncoding = sRGBEncoding',
          'make({ emmissive: 1 })',
          'function App(): JSX.Element {}',
        ].join('\n'),
        'src/b.ts': 'import { a } from "./a\';\n',
      },
      [
        at3('src/App.tsx', 2, 15, 'TS2554: Expected 1 arguments, but got 0.'),
        at3(
          'src/App.tsx',
          3,
          10,
          "TS2339: Property 'outputEncoding' does not exist on type 'WebGLRenderer'.",
        ),
        at3(
          'src/App.tsx',
          4,
          8,
          "TS2561: Object literal may only specify known properties, but 'emmissive' does not exist in type 'P'. Did you mean to write 'emissive'?",
        ),
        at3('src/App.tsx', 5, 17, "TS2503: Cannot find namespace 'JSX'."),
        at3('src/b.ts', 1, 19, 'TS1002: Unterminated string literal.'),
      ],
    ),
    {
      'src/App.tsx': [
        "import { useRef, type JSX } from 'react'",
        'const frame = useRef<Map<string, number> | undefined>(undefined)',
        'renderer.outputColorSpace = sRGBEncoding',
        'make({ emissive: 1 })',
        'function App(): JSX.Element {}',
      ].join('\n'),
      'src/b.ts': "import { a } from './a';\n",
    },
  )
  // Never a file of the user that the task did not touch, and never a guess between two files.
  assert.deepEqual(
    fix(
      {
        'src/car.ts': car,
        'src/b.ts': car,
        'src/a.ts': "import { Car } from './types'\n",
        'src/types.ts': '',
      },
      [at3('src/a.ts', 1, 10, missing('./types', 'Car'))],
    ),
    {},
  )
  assert.deepEqual(
    fix(
      { 'src/car.ts': 'const wheels = 4\n', 'src/a.ts': "import { wheels } from './car'\n" },
      [
        at3(
          'src/a.ts',
          1,
          10,
          `TS2459: Module '"./car"' declares 'wheels' locally, but it is not exported.`,
        ),
      ],
      [],
    ),
    {},
  )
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
    'read_file src/App.tsx — `npm test` exit 0: 3 passed — checks: npm test passed — Explained useState',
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
    async call(input) {
      const state = JSON.parse(input)
      if (!state.log) {
        assert.deepEqual(state.app, { state: 'ready' })
        assert.deepEqual(state.secrets, ['API_KEY'])
        return step('continue', [{ tool: 'read_logs' }])
      }
      assert.deepEqual(state.results[0].result, logs)
      // The logs from the start of the task are not sent again.
      assert.equal(state.app, undefined)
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
    files?: { path: string; text: string }[]
    staged?: string[]
    resume?: unknown
    diagnostics?: string
    log?: string[]
  } = {}
  const result = await runAgent({
    ...options,
    resume: [{ before: app, after: saved }],
    resumeErrors: 'FAIL src/App.test.tsx\nAssertionError: expected "Half done" to be "Done"',
    context: {
      request: 'Build the header',
      resume: { goal: 'Build the header', note: 'continue', log: ['created src/Nav.tsx'] },
    },
    activity: (s) => events.push(s),
    async call(input) {
      if (!first.staged) first = JSON.parse(input)
      return step('finish', [{ ...edit, match: 'Half done', text: 'Done' }], 'Finished the header.')
    },
  })
  assert.ok(events.includes('Continuing from the unfinished draft · 1 changed files'))
  assert.deepEqual(first.staged, [app.path])
  assert.match(JSON.stringify(first.files), /Half done/)
  assert.ok(first.resume)
  // The first step already sees the errors the stopped draft failed with, and what it had done.
  assert.match(first.diagnostics!, /AssertionError: expected "Half done"/)
  assert.deepEqual(first.log, ['created src/Nav.tsx'])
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
    files: [{ path: 'a.ts', text: 'x'.repeat(6000) }],
    recent: [{ request: 'y'.repeat(1000) }],
    log: ['z'.repeat(2000)],
    callsLeft: 4,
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

test('steps that only re-read known files are told to edit, without ending the task', async () => {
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
  assert.equal(hints[0], undefined)
  for (const hint of hints.slice(1)) assert.match(hint!, /already in this message. Make the edits now/)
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
  // Only the last turn carries its log, a few short lines of it.
  assert.equal(memory.recent[0].steps, undefined)
  assert.equal(memory.recent[1].steps?.length, 10)
  assert.ok(JSON.stringify(memory).length < 5000)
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
  assert.ok(first.indexOf('"recent"') < first.indexOf('"request":"Change the title"'))
  // A small window drops the oldest working log before any whole turn.
  const input = JSON.stringify({
    recent: memory.recent.map((turn) => ({ ...turn, steps: ['s'.repeat(18_000)] })),
    request: 'Change the title',
  })
  const fitted = fitRequest(input, (value) => ({ body: value }), 1_000_000, 1000, 9000)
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

test('a question or answer that comes with tools runs them first, and an empty one is asked for again', async () => {
  const run = async (script: unknown[], calls = 8) => {
    const inputs: { replyProblem?: string; results?: object[] }[] = []
    const result = await runAgent({
      ...options,
      calls,
      async call(input) {
        inputs.push(JSON.parse(input))
        return script.shift()
      },
    })
    assert.equal(script.length, 0)
    return { result, inputs }
  }
  const looked = await run([
    step('ask', [read], 'Could the title come from somewhere else?'),
    step('finish', [edit], 'Changed it.'),
  ])
  assert.equal(looked.result.kind, 'finish')
  assert.match(JSON.stringify(looked.inputs[1].results), /read_file/)
  const edited = await run([step('answer', [edit], 'Changed the title.')])
  assert.equal(edited.result.kind, 'finish')
  assert.match(edited.result.changes![0].after!.text, /Updated title/)
  // With no step left, edits are kept and a question still reaches the team.
  const last = await run([step('answer', [edit], 'Changed the title.')], 1)
  assert.equal(last.result.changes?.length, 1)
  const asked = await run([step('ask', [read], 'Which title do you want?')], 1)
  assert.equal(asked.result.kind, 'ask')
  const empty = await run([step('answer', [], ' '), step('finish', [edit], 'Changed it.')])
  assert.equal(empty.result.kind, 'finish')
  assert.match(empty.inputs[1].replyProblem!, /empty or unreadable/)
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
  assert.equal(events.filter((e) => e === 'The model returned no actions. Asking again.').length, 2)
  assert.equal(result.kind, 'partial')
  assert.match(result.reply, /Partial draft/)
  assert.match(result.changes![0].after!.text, /Updated title/)
})

test('a file it may not edit is asked for after the second try, not tried until the tokens run out', async () => {
  let calls = 0
  const result = await runAgent({
    ...options,
    scope: [],
    calls: 20,
    call: async () => {
      calls++
      return step('finish', [edit], 'Changed the title.')
    },
  })
  assert.equal(calls, 2)
  assert.equal(result.kind, 'ask')
  assert.equal(result.changes, undefined)
  assert.match(result.reply, /No files changed.*`src\/App\.tsx`.*Files Rally may edit/)
})

test('reports of a problem are told apart from features about errors', async () => {
  const { reportsProblem } = await import('../../backend/src/agent/heuristics.ts')
  for (const yes of [
    'The total is wrong when I change the country.',
    "The menu doesn't open on my phone",
    'Saving is broken since yesterday',
    'I get a strange error when I press Run',
    'The game crashes after level 2',
    'The list is not updating',
  ])
    assert.ok(reportsProblem(yes), yes)
  for (const no of [
    'Show an error message when the payment fails',
    'Add a dark mode toggle to the header',
    'Build a page that lists open orders',
    'Make the title bigger and blue',
  ])
    assert.ok(!reportsProblem(no), no)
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

test('a larger draft is reviewed once, and work after the review is never ticked', async () => {
  const events: string[] = []
  const inputs: { stage?: string; input: string }[] = []
  const verdict = {
    items: [
      { item: 'Change the title', status: 'done', visual: false, note: '' },
      { item: 'Make it glow', status: 'done', visual: true, note: '' },
      { item: 'Add a subtitle', status: 'missing', visual: false, note: 'no subtitle in App.tsx' },
      {
        item: 'Email a weekly report',
        status: 'not possible',
        visual: false,
        note: 'needs an email service',
      },
    ],
  }
  const data = Array.from({ length: 130 }, (_, i) => `export const n${i} = ${i}`).join('\n')
  const script = [
    step('continue', [read]),
    step(
      'finish',
      [edit, connect('./data'), { tool: 'create_file', path: 'src/data.ts', text: data }],
      'Changed the title and added a subtitle and tests.',
    ),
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
      return stage?.type === 'review' ? verdict : script.shift()
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(inputs.filter((i) => i.stage === 'review').length, 1)
  // The reviewer saw the request and the changes, not the model's note. An edited file is sent as its
  // changed lines only.
  const first = JSON.parse(inputs.find((i) => i.stage === 'review')!.input)
  assert.match(first.request, /add a subtitle/)
  assert.equal(first.files[0].path, 'src/App.tsx')
  assert.equal(first.files[0].lines, 'changed')
  assert.doesNotMatch(first.files[0].text, /useState\(0\)/)
  assert.doesNotMatch(JSON.stringify(first), /added a subtitle and tests/)
  assert.ok(
    events.includes('Review against the request · 1 item not done yet. Asking Rally to finish them.'),
  )
  const after = inputs[inputs.findIndex((i) => i.stage === 'review') + 1]
  assert.match(JSON.parse(after.input).correction, /Add a subtitle \(no subtitle in App\.tsx\)/)
  // The verdict replaces the model's own account, and says which item it did not see.
  assert.doesNotMatch(result.reply, /added a subtitle and tests/)
  assert.match(result.reply, /\*\*Checked against your request\*\*/)
  assert.match(result.reply, /- ✓ Change the title/)
  // Code cannot show how something looks, so that gets no tick.
  assert.match(result.reply, /- ○ Make it glow — in the code, not tried out/)
  assert.match(result.reply, /- ↻ Add a subtitle — worked on after the review, not reviewed again/)
  assert.match(result.reply, /- ⊘ Email a weekly report — needs an email service/)
})

test('a project type that shadows a class of a package is replaced, and an exported function retyped', () => {
  const files: Source[] = [
    [
      'src/types.ts',
      'export type Vector3 = {\n  x: number;\n  y: number;\n};\n\nexport type Lap = { n: number }\n',
    ],
    [
      'src/camera.ts',
      "import type { Vector3 } from './types'\nexport const at = (v: Vector3) => v.clone()\n",
    ],
    [
      'src/track.ts',
      "import { Vector3, Group } from 'three'\nconst p = (a: Vector3) => a\nexport function createTrack(scene: Group) {}\n",
    ],
    ['src/App.tsx', "import { Scene } from 'three'\nconst scene = new Scene()\ncreateTrack(scene)\n"],
  ].map(([path, text]) => ({ id: path, path, text, folder: false }))
  const fixes = autofix(
    files,
    [
      {
        path: 'src/camera.ts',
        line: 2,
        column: 38,
        message: "TS2339: Property 'clone' does not exist on type 'Vector3'.",
      },
      {
        path: 'src/App.tsx',
        line: 3,
        column: 13,
        message:
          "TS2741: Property 'isGroup' is missing in type 'Scene<Object3DEventMap>' but required in type 'Group<Object3DEventMap>'.",
      },
    ],
    new Set(files.map((f) => f.path)),
  )
  const text = (path: string) => fixes.find((f) => f.path === path)?.text
  assert.equal(
    text('src/types.ts'),
    "import { Vector3 } from 'three'\nexport { Vector3 }\n\nexport type Lap = { n: number }\n",
  )
  assert.match(text('src/track.ts')!, /createTrack\(scene: Scene\)/)
  const plain = "import * as THREE from 'three'\nconst car = { at: { x: 0, y: 1, z: -2 }, speed: 0 }\n"
  const [vector] = autofix(
    [{ id: 'car', path: 'src/car.ts', text: plain, folder: false }],
    [
      {
        path: 'src/car.ts',
        line: 2,
        column: 15,
        message:
          "TS2740: Type '{ x: number; y: number; z: number; }' is missing the following properties from type 'Vector3': isVector3, set, and 71 more.",
      },
    ],
    new Set(['src/car.ts']),
  )
  assert.match(vector.text, /at: new THREE\.Vector3\(0, 1, -2\), speed: 0/)
  // A project type nobody shares a name with a package for is left alone.
  assert.deepEqual(
    autofix(
      files.slice(0, 2),
      [
        {
          path: 'src/camera.ts',
          line: 2,
          column: 38,
          message: "TS2339: Property 'clone' does not exist on type 'Vector3'.",
        },
      ],
      new Set(files.map((f) => f.path)),
    ),
    [],
  )
})

test('a review is told which files it could not see, and never loses one to a limit', async () => {
  const { fitRequest } = await import('../../backend/src/agent/budget.ts')
  const line = (i: number) => `export const value${i} = 'some text that takes up room ${i}'\n`
  const files = Array.from({ length: 7 }, (_, n) => ({
    tool: 'create_file',
    path: `src/part${n}.ts`,
    text: Array.from({ length: 300 }, (_, i) => line(i)).join('') + `// ${n}`,
  }))
  const links = files.map((f) => `import './${f.path.slice(4, -3)}'`).join('\n')
  let input = ''
  await runAgent({
    ...options,
    review: true,
    call: async (value, { stage }) => {
      if (!stage)
        return step('finish', [{ ...edit, match: 'import', text: links + '\nimport' }, ...files])
      input = value
      return { items: [{ item: 'Parts', status: 'done', visual: false, note: '' }] }
    },
  })
  const { files: shown, notShown } = JSON.parse(input)
  assert.ok(shown.length < 8)
  for (const { path } of files)
    assert.ok(notShown.includes(path), path + ' was cut or left out without saying so')
  assert.ok(!notShown.includes('src/App.tsx'))
  // Near the end of an allowance the review is skipped instead of judging files it never got.
  const make = (value: string) => ({ body: value })
  assert.throws(() => fitRequest(input, make, 8000, 500, 200_000, true), /limit reached/)
  assert.ok(fitRequest(input, make, 8000, 500, 200_000).cost <= 8000)
})

test('a repair of the running app starts from the files that most likely broke it', async () => {
  const { focusPaths, suspects } = await import('../../backend/src/agent/memory.ts')
  const file = (path: string, text = '') => ({ id: path, path, folder: false, text })
  const files = [
    file('src/theme.ts'),
    file('README.md'),
    file('src/StartScreen.tsx'),
    file('src/track.ts'),
    file('src/App.tsx', 'export default function App() {}'),
  ]
  const order = suspects(files, 'The start screen covers the game.', '/src/track.ts:4 x is undefined')
  assert.deepEqual(order, ['src/track.ts', 'src/StartScreen.tsx', 'src/App.tsx', 'src/theme.ts'])
  const context = { request: 'The running app is broken.', suspects: [...order, 'src/gone.ts'] }
  assert.deepEqual(
    focusPaths(
      context,
      files.map((f) => f.path),
    ),
    order,
  )
})

test('a small edit is not reviewed, and its reply keeps the note of the model', async () => {
  const result = await runAgent({
    ...options,
    review: true,
    call: async (_input, { stage }) => {
      assert.equal(stage, undefined)
      return step('finish', [edit], 'Changed the title.')
    },
  })
  assert.match(result.reply, /Changed the title\./)
  assert.doesNotMatch(result.reply, /Checked against your request/)
})

test('a small edit for a request with several parts is reviewed', async () => {
  const { severalParts } = await import('../../backend/src/agent/heuristics.ts')
  const list = 'Please do this:\n1. Change the title\n2. Add a subtitle'
  assert.ok(severalParts(list))
  assert.ok(severalParts('- Change the title\n- Add a subtitle'))
  assert.ok(
    severalParts('Change the title. Add a subtitle below it. Show the date there. Hide it on phones.'),
  )
  for (const one of [
    'Change the title',
    'Change the title to v1.2.3. It is too long. Thanks!',
    'Fix this:\n```\nIt failed here. It failed there. It failed again. It failed twice.\n- a b\n- c d\n```',
    'Fix it: TypeError\n    at src/App.tsx:3:1\n    at src/main.tsx:4:2\n    at run (index.js:1)',
  ])
    assert.ok(!severalParts(one), one)
  const stages: (string | undefined)[] = []
  const result = await runAgent({
    ...options,
    context: { request: list },
    review: true,
    async call(_input, { stage }) {
      stages.push(stage?.type)
      if (stage?.type === 'review')
        return {
          items: [
            { item: 'Change the title', status: 'done', visual: false, note: '' },
            { item: 'Add a subtitle', status: 'missing', visual: false, note: 'No subtitle' },
          ],
        }
      return stages.length === 1
        ? step('finish', [edit], 'Did both.')
        : step('finish', [{ ...edit, match: '</h1>', text: '</h1><h2>Sub</h2>' }], 'Added it.')
    },
  })
  assert.deepEqual(stages.slice(0, 3), [undefined, 'review', undefined])
  assert.match(result.changes![0].after!.text, /<h2>Sub<\/h2>/)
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
  assert.match(JSON.stringify(third.results), /Only this operation was skipped/)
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
  // The file is in every message, so asking for it again brings the reminder.
  assert.deepEqual(reminders.slice(0, 3), Array(3).fill(undefined))
  assert.match(reminders[7]!, /already in this message|only read or searched/)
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
  const output = [
    '> tsc',
    error(1, 'First'),
    ...Array(20).fill(error(9, 'Same')),
    'src/b.ts(3,1): error TS1005: x',
  ]
  const found = failures(output.join('\n'), ['src/a.ts', 'src/b.ts'])
  assert.equal(found.length, 22)
  assert.deepEqual(found[0], { path: 'src/a.ts', line: 1, column: 5, message: 'TS2322: First' })
  // Repeats of one mistake share a line, so every file still fits.
  assert.equal(
    listErrors([found[0], found[1], found[1], found[21]]),
    'src/a.ts\n  1:5 TS2322: First\n  9:5, 9:5 TS2322: Same\nsrc/b.ts\n  3:1 TS1005: x',
  )
  const long = listErrors(
    Array.from({ length: 80 }, (_, i) => ({ path: 'src/a.ts', line: i, message: i + 'y'.repeat(200) })),
  )
  assert.ok(long.length <= 6040)
  assert.match(long, /… \d+ more errors$/)
  // A stopped task keeps them as text that reads back the same.
  assert.deepEqual(failures(errorText(found), []), found)
  // Other tools name the file somewhere in their output, often with the folder in the container.
  assert.deepEqual(
    failures('FAIL\nAssertionError: 1 is not 2\n at /home/node/.rally/agent/src/a.ts:4:2', [
      'src/a.ts',
    ])[0],
    {
      message: 'FAIL\nAssertionError: 1 is not 2\n at /home/node/.rally/agent/src/a.ts:4:2',
      path: 'src/a.ts',
      line: 4,
      column: 2,
    },
  )
  const groups = (...messages: string[]) => [...errorGroups(messages.map((message) => ({ message })))]
  const [[key, group]] = groups(error(4, "Cannot find '../x'"))
  assert.deepEqual(groups([error(88, "Cannot find '../x.ts'"), error(90, 'Other')].join('\n')), [
    [key, { count: 2, text: "src/a.ts: Cannot find '../x.ts'" }],
  ])
  assert.equal(group.count, 1)
  // The same error as a diagnostic with its place in the code.
  const [[parsed]] = errorGroups([{ path: 'src/a.ts', line: 7, message: "TS2322: Cannot find '../x'" }])
  assert.equal(parsed, key)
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
  const text = Array.from({ length: 130 }, (_, i) => `export const n${i} = ${i}`).join('\n')
  const data = { tool: 'create_file', path: 'src/data.ts', text }
  const run = (end: (calls: number) => unknown, extra = {}) => {
    let calls = 0
    return runAgent({
      ...options,
      review: true,
      calls: 5,
      check: async (sources) =>
        sources.find((f) => f.path === app.path)!.text.includes('Worse') ? [{ message: 'broken' }] : [],
      call: async (_input, { stage }) => {
        if (stage) return { items: [{ item: 'Faster', status: 'missing', visual: false, note: '' }] }
        if (!calls++) return step('finish', [edit, connect('./data'), { ...data }], 'Updated the title.')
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
    assert.match(result.reply, /press Continue to finish it[^]*Faster/)
  }
})

// Fewer paid steps: what the server answers, checks and adds by itself.
const checked = {
  ...workspaceOptions,
  verify: true,
  calls: 12,
  repairs: 3,
  context: { request: 'Change the title' },
  verifyCommand: () => 'npm run typecheck && npm test && npm run build',
  check: async (): Promise<Diagnostic[]> => [],
}
test('check, server and install commands are answered without running them', async () => {
  const cases = { isCheck, isServer, isBareInstall }
  const kinds: [string, keyof typeof cases | undefined][] = [
    ['npm run build', 'isCheck'],
    ['npm run typecheck && npm test', 'isCheck'],
    ['cd app && npx tsc --noEmit 2>&1 | tail -20', 'isCheck'],
    ['npm test -- src/a.test.ts', undefined],
    ['npm run dev', 'isServer'],
    ['npm start', 'isServer'],
    ['npx vite preview', 'isServer'],
    ['npm install', 'isBareInstall'],
    ['npm ci --no-audit', 'isBareInstall'],
    ['npm install three', undefined],
    ['node scripts/seed.js', undefined],
  ]
  for (const [command, kind] of kinds)
    for (const [name, matches] of Object.entries(cases))
      assert.equal(matches(command), name === kind, `${command} ${name}`)
  assert.deepEqual(installed('npm install -D @types/three vitest@3 && npm run build'), [
    '@types/three',
    'vitest',
  ])

  let checks = 0
  const inputs: Record<string, any>[] = []
  const run = (command: string) => ({ tool: 'run_command', command })
  const script = [
    step('continue', [edit, run('npm run dev'), run('npm run build')]),
    { edits: [{ path: app.path, match: 'Updated title', text: 'Good title' }] },
    step('finish'),
  ]
  const result = await runAgent({
    ...checked,
    runCommand: async () => assert.fail('nothing has to run'),
    async check(sources) {
      checks++
      return sources.find((f) => f.path === app.path)!.text.includes('Good')
        ? []
        : [{ path: app.path, line: 9, column: 3, message: 'TS2304: Cannot find name x.' }]
    },
    async call(input) {
      inputs.push(JSON.parse(input))
      return script.shift()
    },
  })
  assert.equal(result.kind, 'finish')
  // The build found a type error, which Vite alone would hide, and the repair followed at once. The
  // model had not called the draft complete, so it got one more step.
  assert.match(inputs[1].errors, /src\/App\.tsx\n  9:3 TS2304/)
  assert.equal(inputs[1].request, undefined)
  assert.match(inputs[2].log.join('\n'), /`npm run dev`: Not run.*\nChecks failed|Checks failed/)
  assert.match(inputs[2].log.at(-1), /Checks passed/)
  assert.equal(checks, 2)
})

test('a package without types brings its types package, once and only for TypeScript', async () => {
  const add = async (manifest?: string) => {
    const base = vite.map((f) => (manifest && f.path === 'package.json' ? { ...f, text: manifest } : f))
    const result = await runAgent({
      ...checked,
      base,
      context: { request: 'Add three' },
      async resolvePackage(name) {
        assert.equal(name, 'three')
        return { version: '0.188.0', types: { name: '@types/three', version: '0.188.0' } }
      },
      call: async () => step('finish', [{ tool: 'add_package', name: 'three' }, edit]),
    })
    return JSON.parse(result.changes!.find((c) => c.after?.path === 'package.json')!.after!.text)
  }
  const typed = await add()
  assert.equal(typed.dependencies.three, '^0.188.0')
  assert.equal(typed.devDependencies['@types/three'], '^0.188.0')
  assert.equal((await add('{"name":"plain"}')).devDependencies, undefined)
})

test('edits with nothing left to do are checked at once, without a step that only says so', async () => {
  for (const [next, calls] of [
    ['', 1],
    ['Style the button', 2],
    [undefined, 2],
  ] as const) {
    let n = 0
    const result = await runAgent({
      ...options,
      call: async () => {
        n++
        return n === 1 ? { ...step('continue', [edit], 'Changed it.'), next } : step('finish')
      },
    })
    assert.equal(result.kind, 'finish')
    assert.equal(n, calls, String(next))
  }
})

test('repairs may go on while they help, and stop after three that do not', async () => {
  const run = async (counts: number[]) => {
    let checks = 0
    let calls = 0
    const result = await runAgent({
      ...checked,
      calls: 20,
      check: async () =>
        Array.from({ length: counts[Math.min(checks++, counts.length - 1)] }, (_, i) => ({
          path: app.path,
          line: i + 1,
          column: 1,
          message: 'TS2322: Wrong type.',
        })),
      call: async (_input, { stage }) => {
        const tool = {
          path: app.path,
          match: calls ? `v${calls}.` : 'Hello, Rally.',
          text: `v${++calls}.`,
        }
        return stage?.type === 'repair'
          ? { edits: [tool] }
          : step('finish', [{ tool: 'edit_file', ...tool }])
      },
    })
    return { kind: result.kind, checks, result }
  }
  // More failures than the limit of three, but each repair fixes something.
  assert.equal((await run([20, 12, 7, 4, 1, 0])).kind, 'finish')
  const stuck = await run([5, 5, 5, 5, 5])
  assert.equal(stuck.kind, 'stopped')
  assert.equal(stuck.checks, 4)
  // Every error goes into the stopped draft, so Continue starts with all of them.
  assert.equal(failures(stuck.result.checkOutput!, []).length, 5)
  assert.match(stuck.result.reply, /and 4 more/)
  // Only repairs in a row that do not help count toward it.
  assert.equal((await run([9, 9, 9, 6, 6, 6, 0])).kind, 'finish')
  // Slow progress ends too.
  assert.equal((await run(Array.from({ length: 30 }, (_, i) => 40 - i))).checks, 13)
})

test('a repair sees only the code around its errors, and the whole file once that did not help', async () => {
  const text =
    Array.from({ length: 30 }, (_, k) =>
      [`export function part${k}() {`, ...Array(10).fill(`  const v${k} = ${k}`), '}'].join('\n'),
    ).join('\n') + '\n'
  const long = at('src/long.ts', text)
  const seen: { lines?: string; text: string }[] = []
  let fixed = false
  const result = await runAgent({
    ...checked,
    base: [...vite, long],
    scope: [...vite, long].map((f) => f.id),
    check: async () =>
      fixed ? [] : [{ path: long.path, line: 200, column: 1, message: 'TS2322: Wrong type.' }],
    async call(input, { stage }) {
      if (!stage) return step('finish', [{ ...edit }])
      const { files } = JSON.parse(input)
      const parts = files.filter((f: { path: string }) => f.path === long.path)
      seen.push(parts.at(-1))
      fixed = seen.length === 2
      return {
        edits: [
          {
            path: long.path,
            match: `export function part${seen.length}()`,
            text: `export function p${seen.length}()`,
          },
        ],
      }
    },
  })
  assert.equal(result.kind, 'finish')
  assert.match(seen[0].text, /export function part16/)
  assert.ok(seen[0].text.split('\n').length < 30, seen[0].lines)
  assert.equal(seen[1].lines, undefined)
})

test('a repair that cannot be used gives way to a full step', async () => {
  const stages: (string | undefined)[] = []
  const result = await runAgent({
    ...checked,
    check: async (sources) =>
      sources.find((f) => f.path === app.path)!.text.includes('Good')
        ? []
        : [{ path: app.path, line: 9, message: 'TS2304: Cannot find name x.' }],
    async call(input, { stage }) {
      stages.push(stage?.type)
      if (stage) return { edits: [{ path: app.path, match: 'not in the file', text: 'x' }] }
      if (stages.length === 1) return step('finish', [edit])
      assert.match(JSON.parse(input).diagnostics, /TS2304/)
      return step('finish', [{ ...edit, match: 'Updated title', text: 'Good title' }])
    },
  })
  assert.equal(result.kind, 'finish')
  assert.deepEqual(stages, [undefined, 'repair', undefined])
})

test('a write with a placeholder instead of code is refused, and the rest of its step is kept', async () => {
  for (const text of [
    '// ... rest of the file',
    '/* ... existing styles ... */',
    '{/* ... */}',
    '// existing imports remain unchanged',
    '[omitted]',
  ])
    assert.ok(placeholder('const a = 1\n' + text), text)
  for (const text of ['const b = [...a]', '  ...props,', '// The rest of the road is grass', '<p>…</p>'])
    assert.equal(placeholder('const a = 1\n' + text), undefined, text)
  // One that the file already has is not the model's.
  assert.equal(placeholder('// ...\nconst a = 2', '// ...\nconst a = 1'), undefined)

  const inputs: string[] = []
  const whole = 'export default function App() {\n  return <h1>Whole</h1>\n}\n'
  const script = [
    step('finish', [
      { tool: 'write_file', path: 'src/style.css', text: 'h1 { color: red }\n' },
      {
        tool: 'write_file',
        path: app.path,
        text: 'export default function App() {\n  // ... rest of the code\n}',
      },
    ]),
    step('finish', [{ tool: 'write_file', path: app.path, text: whole }]),
  ]
  const result = await runAgent({
    ...options,
    call: async (input) => {
      inputs.push(input)
      return script.shift()
    },
  })
  assert.match(inputs[1], /placeholder instead of code/)
  assert.equal(result.kind, 'finish')
  assert.deepEqual(result.changes!.map((c) => c.after!.text).sort(), [whole, 'h1 { color: red }\n'])
})

test('a task close to its token limit is told to finish', async () => {
  const hints: (string | undefined)[] = []
  let left = 200_000
  await runAgent({
    ...options,
    tokensLeft: () => left,
    call: async (input) => {
      hints.push(JSON.parse(input).nextStep)
      left = 30_000
      return hints.length === 1 ? step('continue', [edit]) : step('finish')
    },
  })
  assert.equal(hints[0], undefined)
  assert.match(hints[1]!, /almost out of tokens/)
})

test('every model call is recorded with its tokens', async () => {
  const steps: Step[] = []
  await runAgent({
    ...options,
    steps,
    call: async (_input, { used }) => {
      used({ input: 1200, output: 80 })
      return step('finish', [edit])
    },
  })
  assert.deepEqual(steps[0].tokens, { input: 1200, output: 80 })
  // Chat has one call and no steps, and is counted the same way.
  const chat: Step[] = []
  await runAgent({
    ...options,
    chat: true,
    steps: chat,
    call: async (_input, { used }) => {
      used({ input: 300, output: 20 })
      return { kind: 'answer', tools: [], message: 'Hello.', suggestion: '' }
    },
  })
  assert.deepEqual(chat, [{ stage: 'chat', tokens: { input: 300, output: 20 } }])
})

test('a long brief for any new app is planned, also one that names a library like a file', () => {
  const game =
    'Build a 3D driving game with Three.js called Sunset Drive. ' +
    'Add hills and a lap timer. '.repeat(40)
  assert.ok(appRequest(game))
  assert.ok(appRequest('Create a kanban board. ' + 'Cards can be dragged. '.repeat(40)))
  assert.ok(!appRequest('Build a small counter.'))
  assert.ok(!appRequest(game + ' Put it in a single file.'))
  assert.ok(!appRequest('The game compiles but is unplayable. ' + 'Fix the road. '.repeat(80)))
})

test('the log never repeats an edit the model only claimed', async () => {
  const inputs: Record<string, any>[] = []
  const claim = 'Renamed the heading to Team notes.'
  const result = await runAgent({
    ...options,
    call: async (input) => {
      inputs.push(JSON.parse(input))
      return inputs.length === 1 ? step('finish', [], claim) : step('finish', [edit], claim)
    },
  })
  assert.equal(result.kind, 'finish')
  // A later step reads the log as what happened, so a claim in it would end the task early.
  assert.deepEqual(inputs[1].log, ['returned finish without any edit, so nothing changed'])
  assert.match(inputs[1].correction, /no file has changed/)
})

test('a new file with JSX gets the ending it needs, and its importers follow', async () => {
  assert.equal(jsxPath('src/a.ts', 'export const A = () => <main>Hi</main>'), 'src/a.tsx')
  assert.equal(jsxPath('src/a.ts', 'return (\n  <Context.Provider value={v} />\n)'), 'src/a.tsx')
  for (const text of [
    'const make = <T>(x: T) => x',
    'el.innerHTML = `<div class="hud"></div>`',
    "const tag = '<b></b>' // like <b></b>",
    'if (a < B && c > d) run()',
  ])
    assert.equal(jsxPath('src/a.ts', text), 'src/a.ts', text)
  const checkedPaths: string[][] = []
  const result = await runAgent({
    ...checked,
    async check(sources) {
      checkedPaths.push(sources.map((f) => f.path))
      return []
    },
    call: async () =>
      step('finish', [
        { tool: 'create_file', path: 'src/Card.ts', text: 'export const Card = () => <b>Card</b>\n' },
        { ...edit, match: "from 'react'\n", text: "from 'react'\nimport { Card } from './Card.ts'\n" },
      ]),
  })
  assert.equal(result.kind, 'finish')
  assert.ok(checkedPaths[0].includes('src/Card.tsx') && !checkedPaths[0].includes('src/Card.ts'))
  assert.match(result.changes!.find((c) => c.after?.path === app.path)!.after!.text, /'\.\/Card\.tsx'/)
})

test('type errors that appear once the syntax is right are progress, not a failed repair', async () => {
  const checks = [
    ...[3, 3, 3].map((n) => Array(n).fill("TS1005: '>' expected.")),
    Array(40).fill('TS2322: Wrong type.'),
    Array(12).fill('TS2322: Wrong type.'),
    [],
  ]
  let calls = 0
  const result = await runAgent({
    ...checked,
    calls: 20,
    check: async () =>
      checks.shift()!.map((message, i) => ({ path: app.path, line: i + 1, column: 1, message })),
    call: async (_input, { stage }) => {
      const tool = {
        path: app.path,
        match: calls ? `v${calls}.` : 'Hello, Rally.',
        text: `v${++calls}.`,
      }
      return stage?.type === 'repair'
        ? { edits: [tool] }
        : step('finish', [{ tool: 'edit_file', ...tool }])
    },
  })
  assert.equal(result.kind, 'finish')
})

test('a plan without the root component gets one instead of being asked for again', () => {
  const plan = new BuildPlan(true, 9000)
  plan.acceptPlan({ ...outline, files: [planned('src/data.ts', 40)] })
  assert.deepEqual(plan.outline!.groups, [['src/data.ts', 'src/App.tsx', 'src/style.css']])
})

test('a new file with many errors is written again, dependencies first, with what its imports offer', async () => {
  const stages: { type?: string; paths?: string[] }[] = []
  const wrong = (path: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ path, line: i + 1, column: 1, message: `TS2339: No x${i}.` }))
  const seen: Record<string, any>[] = []
  const result = await runAgent({
    ...checked,
    calls: 20,
    check: async (sources) => {
      const text = (path: string) => sources.find((f) => f.path === path)!.text
      return [
        ...(text('src/car.ts').includes('fixed') ? [] : wrong('src/car.ts', 5)),
        ...(text('src/game.ts').includes('fixed') ? [] : wrong('src/game.ts', 4)),
        ...(text(app.path).includes('./game') ? [] : wrong(app.path, 5)),
      ]
    },
    async call(input, { stage }) {
      stages.push({ type: stage?.type, paths: stage && 'paths' in stage ? stage.paths : undefined })
      if (!stage)
        return step('finish', [
          {
            tool: 'create_file',
            path: 'src/car.ts',
            text: 'export function createCar(size: number) {\n  return { body: size, wheels: [1, 2] }\n}\n',
          },
          {
            tool: 'create_file',
            path: 'src/game.ts',
            text: "import { createCar } from './car'\nexport const game = createCar(1).speed\n",
          },
          connect('./game'),
        ])
      assert.ok(stage.type === 'rewrite')
      seen.push(JSON.parse(input))
      const files = stage.paths.map((path) => [
        path,
        `${seen.at(-1)!.files.find((f: { path: string }) => f.path === path).text}// fixed\n`,
      ])
      return { files: Object.fromEntries(files) }
    },
  })
  assert.equal(result.kind, 'finish')
  assert.deepEqual(stages, [
    { type: undefined, paths: undefined },
    { type: 'rewrite', paths: ['src/car.ts'] },
    { type: 'rewrite', paths: ['src/game.ts'] },
  ])
  // The errors of the files that use it say what they expect of it.
  assert.match(seen[0].errorsInCallers, /src\/game\.ts/)
  assert.match(JSON.stringify(seen[1].outline), /createCar\(size: number\) returns \{ body; wheels \}/)
})

test('a repair that breaks the code is undone, and files of the user are only ever edited', async () => {
  const stages: (string | undefined)[] = []
  const events: string[] = []
  const result = await runAgent({
    ...checked,
    calls: 20,
    activity: (s) => events.push(s),
    check: async (sources) => {
      const text = sources.find((f) => f.path === app.path)!.text
      if (text.includes('Broken'))
        return [{ path: app.path, line: 1, column: 1, message: "TS1005: '}' expected." }]
      return text.includes('Good')
        ? []
        : Array.from({ length: 6 }, (_, i) => ({
            path: app.path,
            line: i + 1,
            message: 'TS2322: Wrong.',
          }))
    },
    async call(input, { stage }) {
      stages.push(stage?.type)
      if (!stage) return step('finish', [edit])
      if (stages.length === 2)
        return { edits: [{ path: app.path, match: 'Updated title', text: 'Broken' }] }
      // The file is back as it was, so the same text can be edited again.
      assert.match(input, /Updated title/)
      return { edits: [{ path: app.path, match: 'Updated title', text: 'Good' }] }
    },
  })
  assert.equal(result.kind, 'finish')
  assert.deepEqual(stages, [undefined, 'repair', 'repair'])
  assert.ok(events.includes('That repair made it worse. Undoing it.'))
  assert.match(result.changes![0].after!.text, /Good/)
})

const brokenApp = {
  ...checked,
  context: {
    request: 'The running app is broken after the last change. It shows: A blank page.',
    suspects: ['src/App.tsx'],
    errors: 'What the page held at that moment:\n<div id="root"></div>',
  },
}

test('a repair of the running app reads whole files and edits them without any other step', async () => {
  const stages: (string | undefined)[] = []
  const result = await runAgent({
    ...brokenApp,
    review: true,
    check: async () => [],
    async call(input, { stage }) {
      stages.push(stage?.type)
      const message = JSON.parse(input)
      assert.match(message.facts, /id="root"/)
      assert.match(message.request, /blank page/)
      if (stages.length === 1) {
        assert.deepEqual(
          message.files.map((f: { path: string }) => f.path),
          ['src/App.tsx'],
        )
        return { cause: 'The entry may be wrong.', see: ['src/main.tsx', 'src/none.ts'], edits: [] }
      }
      assert.equal(message.files[0].path, 'src/main.tsx')
      return {
        cause: 'App.tsx never showed the title.',
        see: [],
        edits: [{ path: app.path, match: 'Hello, Rally.', text: 'Now visible' }],
      }
    },
  })
  // The app is looked at again, so the code is not reviewed.
  assert.deepEqual(stages, ['mend', 'mend'])
  assert.equal(result.kind, 'finish')
  assert.match(result.reply, /never showed the title/)
  assert.match(result.changes![0].after!.text, /Now visible/)
})

test('a repair of the running app that finds nothing to edit stops after three small calls', async () => {
  let calls = 0
  const result = await runAgent({
    ...brokenApp,
    check: async () => [],
    async call(input) {
      calls++
      if (calls === 2) assert.match(JSON.parse(input).correction, /held no edits/)
      if (calls === 3) assert.match(JSON.parse(input).correction, /changed nothing/)
      return calls === 2
        ? { cause: '', see: [], edits: [{ path: app.path, match: 'not in the file', text: 'x' }] }
        : { cause: 'The canvas is missing.', see: [], edits: [] }
    },
  })
  assert.equal(calls, 3)
  assert.equal(result.kind, 'blocked')
  assert.match(result.reply, /No files changed.*Its best guess: The canvas is missing\./)
})

test('when small repairs do not help, whole files are read once before the task stops', async () => {
  const stages: (string | undefined)[] = []
  const error = {
    path: app.path,
    line: 1,
    column: 1,
    message: "TS2339: Property 'position' does not exist on type 'CameraState'.",
  }
  const camera = {
    id: 'camera',
    path: 'src/camera.ts',
    folder: false,
    text: 'export type CameraState = {\n  zoom: number\n}\n',
  }
  const run = (fixed: boolean) =>
    runAgent({
      ...checked,
      base: [...checked.base, camera],
      scope: [...checked.base.map((f) => f.id), camera.id],
      calls: 20,
      check: async (sources) =>
        sources.some((f) => f.path === camera.path && f.text.includes('position')) ? [] : [error],
      async call(input, { stage }) {
        stages.push(stage?.type)
        if (!stage) return step('finish', [{ ...edit, text: 'Title ' + stages.length }])
        if (stage.type === 'mend') {
          const message = JSON.parse(input)
          assert.ok(message.files.some((f: { path: string }) => f.path === camera.path))
          assert.match(message.hints.join(), /src\/camera\.ts:1 declares CameraState without position/)
          if (fixed)
            return {
              cause: 'CameraState has no position.',
              see: [],
              edits: [
                { path: camera.path, match: 'zoom: number', text: 'zoom: number\n  position: number' },
              ],
            }
        }
        const text = JSON.parse(input).files.find((f: { path: string }) => f.path === app.path).text
        const title = /Title [\d.]+/.exec(text)![0]
        const edits = [{ path: app.path, match: title, text: 'Title ' + stages.length + '.5' }]
        return stage.type === 'mend' ? { cause: 'Unknown.', see: [], edits } : { edits }
      },
    })
  const result = await run(true)
  assert.equal(result.kind, 'finish')
  assert.equal(stages.filter((s) => s === 'mend').length, 1)
  stages.length = 0
  const stopped = await run(false)
  assert.match(stopped.reply, /allowed repairs/)
  assert.equal(stages.filter((s) => s === 'mend').length, 1)
})

test('a scene that cannot show is found without opening it', async () => {
  const { blankCanvas, importedFiles } = await import('../../backend/src/agent/heuristics.ts')
  const file = (path: string, text: string) => ({ id: path, path, folder: false, text })
  const make = 'const renderer = new THREE.WebGLRenderer({ antialias: true })\n'
  const main = file('src/main.tsx', 'createRoot(root).render(<App a={[1, 2]} />)')
  const problem = (text: string, other = '') =>
    blankCanvas([main, file('src/game.ts', text), file('src/App.tsx', other)])?.problem
  assert.match(problem(make + 'renderer.render(scene, camera)')!, /never added to the page/)
  assert.match(problem(make, 'box.append(r.domElement)')!, /nothing ever calls renderer\.render/)
  assert.equal(problem(make + 'renderer.render(scene, camera)', 'box.append(r.domElement)'), undefined)
  assert.equal(
    problem('new WebGLRenderer({ canvas })\nstate.renderer.render(state.scene, view)'),
    undefined,
  )
  assert.equal(
    problem(make + 'box.append(renderer.domElement)\nnew EffectComposer(renderer)'),
    undefined,
  )
  assert.equal(problem('export const a = 1'), undefined)
  // main.ts is what ./main means, even next to main.tsx.
  const both = [
    file('src/App.tsx', "import './main'"),
    file('src/main.tsx', ''),
    file('src/main.ts', ''),
  ]
  assert.deepEqual(importedFiles(both, 'src/App.tsx'), ['src/main.ts'])
})

test('a value called as a function is traced to what returned it', async () => {
  const { typeHints } = await import('../../backend/src/agent/declarations.ts')
  const file = (path: string, text: string) => ({ id: path, path, folder: false, text })
  const sources = [
    file('src/App.tsx', "import { start } from './game'\nconst stop = start()\nstop()"),
    file('src/game.ts', 'export function start(): void {\n}\n'),
  ]
  const [hint] = typeHints(
    [{ path: 'src/App.tsx', line: 3, column: 1, message: 'TS2349: This expression is not callable.' }],
    sources,
  )
  assert.match(hint, /stop is what start returns\. src\/game\.ts:1 declares .*start\(\): void/)
})

test('each error quotes its code, because files are shown without line numbers', () => {
  const text = [
    'renderer.setSize(',
    '  window.innerWidth,',
    '  window.innerHeight,',
    '  window.devicePixelRatio',
    ')',
    'car.jump()',
  ].join('\n')
  const errors = [
    { path: 'src/a.ts', line: 4, column: 3, message: 'TS2345: Argument of type number is wrong.' },
    { path: 'src/a.ts', line: 6, column: 5, message: 'TS2339: No jump.' },
  ]
  const sources = [{ id: 'a', path: 'src/a.ts', folder: false, text }]
  assert.equal(
    listErrors(errors, 6000, sources),
    [
      'src/a.ts',
      '  4:3 TS2345: Argument of type number is wrong.',
      '    > window.devicePixelRatio (argument 3 of setSize)',
      '  6:5 TS2339: No jump.',
      '    > car.jump()',
    ].join('\n'),
  )
  assert.doesNotMatch(listErrors(errors), />/)
})

test('a library that is declared and never imported gets its import back', async () => {
  const { declaredGlobals } = await import('../../backend/src/agent/heuristics.ts')
  const file = (path: string, text: string) => ({ id: path, path, folder: false, text })
  const track = file(
    'src/track.ts',
    'export const box = () => new THREE.Box3()\ndeclare const THREE: any; // avoid a cycle\n',
  )
  const errors = declaredGlobals(track, [track])
  assert.match(errors[0].message, /THREE is only declared here/)
  assert.deepEqual(
    autofix([track], errors, new Set([track.path])).map((f) => f.text),
    ["import * as THREE from 'three'\nexport const box = () => new THREE.Box3()\n"],
  )
  // Values that a build tool defines are left alone.
  const version = file('src/version.ts', 'declare const __VERSION__: any\nexport default __VERSION__\n')
  assert.deepEqual(declaredGlobals(version, [version, track]), [])
})

test('a detailed request is worked on before a question about its details reaches the team', async () => {
  const request = 'Change the title of the page. ' + 'Keep the layout and the colors. '.repeat(60)
  const script = (second: unknown) => {
    const replies = [step('ask', [], 'Which color should the title have?'), second]
    return async (input: string) => {
      if (replies.length === 1) assert.match(JSON.parse(input).correction, /do not ask about it/)
      return replies.shift()
    }
  }
  const run = (request: string, second: unknown) =>
    runAgent({ ...checked, context: { request }, call: script(second) })
  assert.equal((await run(request, step('finish', [edit]))).kind, 'finish')
  // A question that comes back is a real one, and a short request may need one at once.
  const asked = await run(request, step('ask', [], 'Which API key should it use?'))
  assert.equal(asked.kind, 'ask')
  assert.match(asked.reply, /API key/)
  assert.match((await run('Change the title', undefined)).reply, /Which color/)
})

test('a slip in a fix for the running app is repaired, not thrown away with the fix', async () => {
  const stages: (string | undefined)[] = []
  const result = await runAgent({
    ...brokenApp,
    check: async (sources) =>
      sources.find((f) => f.path === app.path)!.text.includes('Visible now(')
        ? [{ path: app.path, line: 1, column: 1, message: "TS1005: ')' expected." }]
        : [],
    async call(_input, { stage }) {
      stages.push(stage?.type)
      return stage?.type === 'mend'
        ? {
            cause: 'No title.',
            see: [],
            edits: [{ path: app.path, match: 'Hello, Rally.', text: 'Visible now(' }],
          }
        : { edits: [{ path: app.path, match: 'Visible now(', text: 'Visible now' }] }
    },
  })
  assert.deepEqual(stages, ['mend', 'repair'])
  assert.equal(result.kind, 'finish')
  assert.match(result.changes![0].after!.text, /Visible now/)
})

test('whoever writes the page can read the files that touch it', () => {
  const plan = new BuildPlan(true)
  const file = (path: string, lines: number) => ({
    path,
    purpose: 'Part of the game',
    exports: '',
    lines,
  })
  plan.acceptPlan({
    contract: 'hud.ts shows the start screen.',
    files: [
      file('src/hud.ts', 240),
      file('src/math.ts', 240),
      file('src/App.tsx', 200),
      file('src/style.css', 40),
    ],
    packages: [],
  })
  const at = (path: string, text: string) => ({ id: path, path, folder: false, text })
  const sources = [
    at('src/hud.ts', "export const createHud = () => document.createElement('div')"),
    at('src/math.ts', 'export const half = (n: number) => n / 2'),
  ]
  plan.index = plan.outline!.groups.findIndex((g) => g.includes('src/App.tsx'))
  const { files, outline } = plan.context(sources)
  assert.deepEqual(
    files?.map((f) => f.path),
    ['src/hud.ts'],
  )
  assert.deepEqual(
    outline.map((f) => f.path),
    ['src/math.ts'],
  )
  plan.index = 0
  assert.equal(plan.context(sources).files, undefined)
})

test('a game that StrictMode started twice is fixed without the model', async () => {
  const { withoutStrictMode } = await import('../../backend/src/agent/heuristics.ts')
  const main = starter('vite').find((f) => f.path === 'src/main.tsx')!.text
  const single = withoutStrictMode(main)!
  assert.doesNotMatch(single, /StrictMode/)
  assert.match(single, /render\(\s*<App \/>,?\s*\)/)
  assert.equal(withoutStrictMode(single), undefined)
  assert.match(
    withoutStrictMode(
      "import React, { StrictMode, useState } from 'react'\n<StrictMode><App /></StrictMode>",
    )!,
    /^import React, \{ useState \} from 'react'\n<App \/>$/,
  )
  const files = starter('vite')
  const result = await runAgent({
    ...brokenApp,
    base: files,
    scope: files.map((f) => f.id),
    context: {
      ...brokenApp.context,
      errors: 'The page holds 2 large canvases, 0, 720 pixels from the top.',
    },
    check: async () => [],
    call: async () => assert.fail('No model is needed.'),
  })
  assert.equal(result.kind, 'finish')
  assert.deepEqual(
    result.changes!.map((c) => c.after!.path),
    ['src/main.tsx'],
  )
  assert.match(result.reply, /started the app twice/)
})

test('a check with nothing changed is answered instead of ending the task', async () => {
  const inputs: Record<string, any>[] = []
  let checks = 0
  const script = [step('continue', [{ tool: 'compile' }]), step('finish', [edit], 'Updated the title.')]
  const result = await runAgent({
    ...options,
    async check() {
      checks++
      return []
    },
    async call(input) {
      inputs.push(JSON.parse(input))
      return script.shift()
    },
  })
  assert.equal(result.kind, 'finish')
  assert.equal(result.changes?.length, 1)
  // Only the draft with the edit was checked, and the model was not told that a check passed.
  assert.equal(checks, 1)
  const [asked] = inputs[1].results
  assert.equal(asked.tool, 'compile')
  assert.equal(asked.success, undefined)
  assert.match(JSON.stringify(asked), /Nothing has changed yet/)

  // A repair that puts the only changed file back leaves nothing to check either.
  const back = [
    step('continue', [edit, { tool: 'compile' }]),
    { edits: [{ path: app.path, match: edit.text, text: edit.match }] },
    step('finish', [{ ...edit, text: 'Second title' }], 'Updated the title.'),
  ]
  const reverted = await runAgent({
    ...options,
    check: async (sources) =>
      sources.some((f) => f.text.includes(edit.text))
        ? [{ path: app.path, line: 3, message: "TS2304: Cannot find name 'title'." }]
        : [],
    call: async () => back.shift(),
  })
  assert.equal(reverted.kind, 'finish')
  assert.match(reverted.changes![0].after!.text, /Second title/)
})

test('the complete edits of a reply that is not valid JSON are used, not asked for again', async () => {
  const run = async (raw: string, more: Partial<Parameters<typeof runAgent>[0]> = {}) => {
    const inputs: Record<string, any>[] = []
    const events: string[] = []
    const result = await runAgent({
      ...options,
      check: async () => [],
      activity: (text) => events.push(text),
      async call(input) {
        inputs.push(JSON.parse(input))
        if (inputs.length === 1) throw new BadReply('it was not valid JSON', finishedParts(raw))
        return step('finish', [connect('./style.css')], 'Updated the title.')
      },
      ...more,
    })
    return { result, inputs, events }
  }
  const broken = `{"kind":"continue","tools":[${JSON.stringify(edit)},{"tool":"edit_file","path":"src/App.tsx","match":"a "quoted" b"`
  const { result, inputs, events } = await run(broken)
  assert.equal(result.kind, 'finish')
  assert.match(result.changes![0].after!.text, /Updated title/)
  assert.ok(events.some((e) => /unreadable.*Keeping the action/.test(e)))
  assert.ok(!events.some((e) => /Asking again/.test(e)))
  // The model is told what ran, and not that nothing did.
  assert.equal(inputs.length, 2)
  assert.equal(inputs[1].replyProblem, undefined)
  assert.match(inputs[1].outputCorrection, /not valid JSON.*complete actions ran/)
  assert.match(inputs[1].log.at(-1), /edited src\/App\.tsx/)

  // On the last call the edit is kept too.
  const last = await run(broken, { calls: 1 })
  assert.equal(last.result.kind, 'partial')
  assert.match(last.result.changes![0].after!.text, /Updated title/)

  // A complete action that is no valid tool did not run, and the model hears only that.
  const odd = await run(
    '{"kind":"continue","tools":[{"tool":"no_such_tool"},{"tool":"edit_file","path":"src',
  )
  assert.match(odd.inputs[1].replyProblem, /not a valid step/)
  assert.equal(odd.inputs[1].outputCorrection, undefined)

  // Without a complete action there is nothing to keep, so it is asked again.
  const empty = await run('{"kind":"continue","tools":[{"tool":"edit_file","path":"src')
  assert.ok(empty.events.some((e) => /Asking again/.test(e)))
  assert.match(empty.inputs[1].replyProblem, /not valid JSON/)
})

test('a draft offered at the call limit has the names its check gave the files', async () => {
  const card = { tool: 'create_file', path: 'src/Card.ts', text: 'export const Card = () => <b>1</b>\n' }
  const result = await runAgent({
    ...options,
    calls: 1,
    call: async () => step('continue', [card, connect('./Card')]),
  })
  assert.equal(result.kind, 'partial')
  assert.deepEqual(result.changes!.map((c) => c.after!.path).sort(), ['src/App.tsx', 'src/Card.tsx'])
  assert.match(result.reply, /`src\/Card\.tsx`/)
  // What is offered is what was checked, so Apply need not check it again.
  assert.equal(fingerprint([...materialize(base, result.changes!).values()]), result.compiled)
})
