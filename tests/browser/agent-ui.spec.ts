import { expect, test, type WebSocketRoute } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { Action, Post, Project } from '@rally/shared'

// Only the frontend dev server is needed. No real project, session or AI calls.
test('Plan, linked edit, team memory and comment controls', async ({ page }) => {
  const id = randomUUID(),
    thread = randomUUID(),
    user = { id: randomUUID(), name: 'Avery' }
  const project: Project = {
    id,
    revision: 1,
    name: 'Agent controls',
    updated: Date.now(),
    threads: [{ id: thread, title: 'Design' }],
    items: [{ id: randomUUID(), path: 'src/App.tsx', folder: false }],
    members: [{ ...user, color: 0, role: 'owner' }],
    build: { state: 'stopped', errors: [] },
  }
  const actions: Action[] = [],
    posts: Post[] = []
  let socket: WebSocketRoute
  await page.routeWebSocket('**/api/*/live', (ws) => {
    socket = ws
    ws.send(
      JSON.stringify({
        type: 'init',
        peer: 'alpha',
        models: ['devstral-2', 'qwen3-coder-next'],
        project,
        docs: {},
        posts,
        history: [],
      }),
    )
  })
  await page.route('**/api/**', async (route) => {
    const req = route.request()
    if (req.url().endsWith('/me'))
      return route.fulfill({ json: { user, shell: 'http://127.0.0.1:5174' } })
    if (req.url().includes('/older?')) return route.fulfill({ json: posts })
    if (!req.url().endsWith('/action')) return route.abort()
    const a = req.postDataJSON() as Action
    actions.push(a)
    if (a.type === 'send') {
      const post: Post = {
        ...a,
        actor: user,
        id: randomUUID(),
        at: Date.now(),
        revision: 1,
        status: 'done',
        plan: a.mode === 'plan',
        reply: 'Extract a hero component.',
        activity: [],
      }
      posts.push(post)
      socket.send(JSON.stringify({ type: 'post', post }))
    } else if (a.type === 'thread') {
      const created = { id: randomUUID(), title: 'New conversation', auto: true }
      project.threads = [created, ...project.threads]
      socket.send(JSON.stringify({ type: 'project', project }))
      return route.fulfill({ json: { id: created.id } })
    } else if (a.type === 'remember') {
      project.memories = [{ id: randomUUID(), version: 1, author: user, at: Date.now(), text: a.text }]
      socket.send(JSON.stringify({ type: 'project', project }))
    }
    await route.fulfill({ json: {} })
  })
  await page.goto('/p/' + id)
  const mode = page.getByLabel('Request mode')
  const approval = page.getByLabel('Approval mode')
  const input = page.getByRole('textbox', { name: 'Message', exact: true })
  await expect(approval).toHaveValue('review')
  await page.getByRole('button', { name: '1 editable' }).click()
  await expect(page.getByText('Files Rally may edit')).toBeVisible()
  await page.getByLabel('src/App.tsx', { exact: true }).uncheck()
  await mode.selectOption('plan')
  await expect(page.getByText('All files · Read only')).toBeVisible()
  await expect(approval).toHaveCount(0)
  await input.fill('Plan a hero section')
  await page.getByLabel('Send message').click()
  await page.getByRole('button', { name: 'Implement plan' }).click()
  await expect(approval).toHaveValue('review')
  await expect(page.getByRole('button', { name: '0 editable' })).toBeVisible()
  await approval.selectOption('auto')
  await page.getByLabel('AI model').selectOption('qwen3-coder-next')
  await page.getByLabel('Send message').click()
  await expect(page.locator('article')).toHaveCount(2)
  expect(actions[0]).toMatchObject({ mode: 'plan', files: [] })
  expect(actions[1]).toMatchObject({
    mode: 'auto',
    files: [],
    reference: posts[0].id,
    model: 'qwen3-coder-next',
  })
  await input.fill('/remember Use sentence case')
  await page.getByLabel('Send message').click()
  await expect(page.getByRole('dialog')).toContainText('Use sentence case')
  expect(actions[2]).toEqual({ type: 'remember', text: 'Use sentence case' })
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await mode.selectOption('comment')
  await expect(approval).toHaveCount(0)
  await expect(page.getByLabel('AI model')).toHaveCount(0)
  // An edit request that ended in an answer never reads as finished work.
  await expect(page.getByText('No files changed')).toBeVisible()
  // A long step says what it is doing and for how long.
  const running: Post = { ...posts[1], status: 'running', reply: '', activity: ['Plan · Add a hero'] }
  const status = page.locator('.progress')
  const progress = (value?: Post['progress']) =>
    socket.send(JSON.stringify({ type: 'progress', id: running.id, progress: value }))
  socket!.send(JSON.stringify({ type: 'post', post: running }))
  await expect(status).toHaveText('Working')
  progress({ phase: 'thinking' })
  await expect(status).toHaveText(/^Thinking[2-9]s$/)
  progress({ phase: 'writing', path: 'src/components/Hero.tsx' })
  await expect(status).toHaveText('Writing src/components/Hero.tsx')
  if (process.env.E2E_SHOT) await page.screenshot({ path: process.env.E2E_SHOT })
  progress()
  await expect(status).toHaveText('Working')
  running.activity.push('Checking a private copy · npm run typecheck')
  socket!.send(JSON.stringify({ type: 'post', post: running }))
  await expect(status).toHaveText('Checking the draft')
  const file = { ...project.items[0], text: 'original' }
  const partial: Post = {
    ...posts[1],
    calls: 5,
    retries: 1,
    partial: true,
    status: 'review',
    changes: [{ before: file, after: { ...file, text: 'updated' } }],
    reply: 'Partial draft for manual review.',
  }
  socket!.send(JSON.stringify({ type: 'post', post: partial }))
  await expect(page.getByText('Partial · Review')).toBeVisible()
  await expect(status).toHaveCount(0)
  await expect(page.getByText('5 requests (incl. 1 retry)', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Review 1 file change' })).toBeVisible()

  // A stopped task keeps its draft: it can be inspected and continued, never applied as is.
  const stopped: Post = {
    ...posts[1],
    id: randomUUID(),
    mode: 'review',
    status: 'failed',
    partial: true,
    resumable: true,
    calls: 9,
    tokens: 120_000,
    changes: [{ before: file, after: { ...file, text: 'half done' } }],
    context: {
      used: 21_000,
      window: 400_000,
      parts: { instructions: 2000, files: 11_000, conversation: 3000, work: 4500, other: 500 },
    },
    reply: 'Stopped before finishing: Agent call limit reached. Press Continue or say "continue".',
  }
  socket!.send(JSON.stringify({ type: 'post', post: stopped }))
  const card = page.locator('article').last()
  await expect(card.getByText('Stopped', { exact: true })).toBeVisible()
  await expect(card.getByRole('button', { name: 'Inspect 1 file change' })).toBeVisible()
  await mode.selectOption('review')
  // One pill for window use and chat spend; hovering opens the details.
  const meter = page.getByRole('button', { name: 'Context window details' })
  await expect(meter).toHaveText(/^21k \/ \S+ 120k spent$/)
  await meter.hover()
  const pop = page.locator('.meter-pop')
  await expect(pop).toContainText('21,000 of')
  await expect(pop.locator('li', { hasText: 'Project files' })).toContainText('11k')
  await expect(pop.locator('li', { hasText: 'Conversation' })).toContainText('3k')
  await expect(pop).toContainText(/Spent in this chat: 120,000 tokens over \d+ model steps/)
  await page.mouse.move(0, 0)
  await expect(pop).toHaveCount(0)
  // The model picker sits with the mode controls.
  await expect(page.locator('.composer > .row').last().getByLabel('AI model')).toBeVisible()
  await card.getByRole('button', { name: 'Continue' }).click()
  await expect.poll(() => actions.length).toBe(4)
  expect(actions[3]).toMatchObject({
    type: 'send',
    continueOf: stopped.id,
    prompt: 'Continue',
    mode: 'review',
  })

  // Enter adds a line; Ctrl+Enter sends.
  await input.fill('line one')
  await input.press('Enter')
  await input.pressSequentially('line two')
  await expect(input).toHaveValue('line one\nline two')
  expect(actions).toHaveLength(4)
  await input.press('Control+Enter')
  await expect.poll(() => actions.length).toBe(5)
  expect(actions[4]).toMatchObject({ type: 'send', prompt: 'line one\nline two' })

  // New conversations start without a name; the menu lists them and picks up server titles.
  const picker = page.getByRole('button', { name: 'Conversations' })
  await expect(picker).toContainText('Design')
  await page.getByRole('button', { name: 'New conversation' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(picker).toContainText('New conversation')
  await expect(picker).toContainText('2 conversations')
  project.threads = [
    { ...project.threads[0], title: 'Header dark mode', auto: undefined },
    ...project.threads.slice(1),
  ]
  socket!.send(JSON.stringify({ type: 'project', project }))
  await expect(picker).toContainText('Header dark mode')
  await picker.click()
  const menu = page.getByRole('menu')
  await expect(menu.getByRole('menuitemradio')).toHaveText([/Header dark mode/, /Design/])
  await menu.getByRole('menuitemradio', { name: /Design/ }).click()
  await expect(picker).toContainText('Design')
  await expect(page.locator('article')).not.toHaveCount(0)

  // Mode, approval, model and send share one line.
  const row = page.locator('.composer .controls')
  const tops = await Promise.all(
    [
      row.locator('.icon-select').first(),
      row.locator('.icon-select').nth(1),
      row.getByLabel('AI model'),
      row.getByLabel('Send message'),
    ].map(async (l) => {
      const box = (await l.boundingBox())!
      return box.y + box.height / 2
    }),
  )
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(4)

  // A daily limit shows only once it is close, and says what to do when it runs out.
  const modelPicker = page.getByLabel('AI model')
  const limit = page.locator('.daily-limit')
  const usage = (you: number, qwen: number, resets = Date.now() + 3_600_000) =>
    socket.send(
      JSON.stringify({
        type: 'usage',
        usage: {
          resets,
          you: { used: you, cap: 2_000_000 },
          shared: { used: you, cap: 5_000_000 },
          models: { 'qwen3-coder-next': { used: qwen, cap: 1_000_000 } },
        },
      }),
    )
  await modelPicker.selectOption('qwen3-coder-next')
  usage(300_000, 300_000)
  await meter.hover()
  await expect(pop.locator('li', { hasText: 'Qwen3 Coder Next, your company' })).toContainText(
    '300k / 1M',
  )
  await page.mouse.move(0, 0)
  await expect(limit).toHaveCount(0)
  usage(900_000, 850_000)
  await expect(limit).toContainText("85% of your company's daily limit for Qwen3 Coder Next used.")
  await expect(limit).toContainText('150k tokens left until')
  if (process.env.E2E_SHOT) await page.screenshot({ path: process.env.E2E_SHOT.replace('.', '-close.') })
  usage(1_000_000, 990_000)
  await expect(limit).toContainText("Rally has reached your company's daily limit for Qwen3 Coder Next.")
  if (process.env.E2E_SHOT)
    await page.screenshot({ path: process.env.E2E_SHOT.replace('.', '-reached.') })
  await modelPicker.selectOption('devstral-2')
  await expect(limit).toHaveCount(0)
  await expect(modelPicker.locator('option', { hasText: 'limit reached' })).toBeDisabled()
  usage(1_700_000, 990_000)
  await expect(limit).toContainText('85% of your daily limit used.')
  // It clears by itself at the reset.
  usage(1_700_000, 990_000, Date.now() + 1500)
  await expect(limit).toHaveCount(0)
})
