import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { register } from './accounts'
import type { Post, ServerEvent } from '@rally/shared'

test.skip(
  process.env.E2E_LOCAL !== '1' || process.env.E2E_LIVE_AI !== '1' || !process.env.E2E_AI_MODEL,
  'Requires an explicit local deployment for the live plan and implementation walkthrough',
)

test('linked plan creates an interactive component with only App.tsx editable', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(840000)
  const origin = new URL(baseURL!).origin
  expect(new URL(origin).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/)
  const completed: Post[] = []
  page.on('websocket', (ws) => {
    if (!ws.url().endsWith('/live')) return
    ws.on('framereceived', ({ payload }) => {
      const event: ServerEvent = JSON.parse(payload.toString())
      if (event.type !== 'post' || event.post.status === 'running') return
      const { model, status, calls, tokens, activity } = event.post
      console.log({ model, status, calls, tokens, last: activity.at(-1) })
      completed.push(event.post)
    })
  })
  await register(page)
  await page.getByRole('button', { name: 'New project' }).click()
  const name = 'Local plan ' + randomUUID()
  await page.getByRole('textbox', { name: 'Project name' }).fill(name)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page).toHaveURL(/\/p\//)
  const id = new URL(page.url()).pathname.split('/')[2]
  const site = page
    .frameLocator('iframe[title="Site preview"]')
    .frameLocator('iframe[title="Compiled application"]')
  const send = page.getByLabel('Send message')
  const clicks = site.getByRole('button', { name: /Clicks/ })
  const reset = site.getByRole('button', { name: 'Reset', exact: true })
  try {
    await expect(clicks).toBeVisible()
    await page.getByLabel('AI model').selectOption(process.env.E2E_AI_MODEL!)
    await page.getByLabel('Request mode').selectOption('plan')
    await page
      .getByRole('textbox', { name: 'Message', exact: true })
      .fill(
        'Plan to extract the counter in src/App.tsx into a new src/components/Counter.tsx with its own state. Preserve the existing Clicks button and its label and add a Reset button that resets to zero. Leave all other content and styling unchanged. No other files need changes.',
      )
    await send.click()
    await expect.poll(() => completed.length, { timeout: 375000 }).toBe(1)
    expect(completed[0]).toMatchObject({ mode: 'plan', plan: true, status: 'done' })
    expect(completed[0].changes).toBeUndefined()
    await expect(reset).toHaveCount(0)
    await page.getByRole('button', { name: 'Implement plan' }).click()
    await page.getByRole('button', { name: '3 editable' }).click()
    for (const path of ['src/main.tsx', 'src/style.css'])
      await page.getByLabel(path, { exact: true }).uncheck()
    await page.getByRole('button', { name: '1 editable' }).click()
    await page.getByLabel('Approval mode').selectOption('auto')
    await send.click()
    await expect.poll(() => completed.length, { timeout: 375000 }).toBe(2)
    const edit = completed[1]
    expect(edit).toMatchObject({
      status: 'applied',
      mode: 'auto',
      reference: completed[0].id,
      files: ['src/App.tsx'],
    })
    expect(
      edit.changes
        ?.filter((c) => !c.after?.folder)
        .map((c) => c.after?.path)
        .sort(),
    ).toEqual(['src/App.tsx', 'src/components/Counter.tsx'])
    await expect(reset).toBeVisible()
    await clicks.click()
    await clicks.click()
    await expect(clicks).toContainText('2')
    await reset.click()
    await expect(clicks).toContainText('0')
    await expect(site.locator('h1')).toHaveText('Hello, Rally.')
  } finally {
    const deleted = await page.request.post('/api/' + id + '/action', {
      data: { type: 'deleteProject', name },
      headers: { origin },
    })
    expect(deleted.status()).toBe(200)
  }
})
