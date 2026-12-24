import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { register } from './accounts'

test.skip(
  process.env.E2E_LOCAL !== '1' || process.env.E2E_LIVE_AI !== '1',
  'Requires explicit opt-in to billable AI calls',
)
test('an AI edit stays pending until approved and renders after refresh', async ({ page, baseURL }) => {
  test.setTimeout(840000)
  const origin = new URL(baseURL!).origin
  expect(new URL(origin).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/)
  await register(page)
  await page.getByRole('button', { name: 'New project' }).click()
  const name = 'Local AI ' + randomUUID()
  await page.getByRole('textbox', { name: 'Project name' }).fill(name)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page).toHaveURL(/\/p\//)
  const id = new URL(page.url()).pathname.split('/')[2]
  const heading = page
    .frameLocator('iframe[title="Site preview"]')
    .frameLocator('iframe[title="Compiled application"]')
    .locator('h1')
  try {
    await expect(heading).toHaveText('Hello, Rally.')
    const picker = page.getByRole('combobox', { name: 'AI model' })
    await expect(picker).toBeVisible()
    const options = await picker
      .locator('option')
      .evaluateAll((nodes) => nodes.map((node) => (node as HTMLOptionElement).value))
    await expect(picker).toHaveValue(options[0])
    const first = process.env.E2E_AI_MODEL ?? options[0]
    const second = process.env.E2E_AI_MODEL ?? options[1] ?? first
    expect(options).toContain(first)
    await picker.selectOption(first)
    const activity = page.locator('article details:not(.context) summary').last()
    const models = page.locator('article .reply-model')
    const sent = page.waitForRequest(
      (req) =>
        req.url().endsWith('/action') && req.method() === 'POST' && req.postDataJSON().type === 'send',
    )
    await page
      .getByRole('textbox', { name: 'Message', exact: true })
      .fill(
        'In src/App.tsx change the heading Hello, Rally. to exactly Hello, Code Rally! In src/style.css set the h1 color to #123456. Keep everything else unchanged.',
      )
    await page.getByLabel('Send message').click()
    const data = (await sent).postDataJSON()
    expect(data.model).toBe(first)
    const state = page.locator('article .tag').last()
    await expect(state).toHaveText(/review|failed|cancelled|done|Waiting for input/i, {
      timeout: 375000,
    })
    console.log(first, await state.textContent(), await activity.textContent())
    if ((await state.textContent()) !== 'review')
      throw Error('Missing proposal. ' + (await page.locator('article details').last().innerText()))
    await expect(heading).toHaveText('Hello, Rally.')
    await expect(models.first()).toHaveAttribute('title', first)
    const unknown = await page.request.post('/api/' + id + '/action', {
      data: { ...data, model: 'unconfigured-' + randomUUID() },
      headers: { origin },
    })
    expect(unknown.status()).toBe(400)
    expect((await unknown.json()).message).toMatch(/model is unavailable/)
    const reply = page.locator('article .markdown').last()
    await expect(reply).toContainText('draft compiled successfully')
    await expect(reply).toContainText('src/App.tsx')
    await expect(reply).toContainText('src/style.css')
    await expect(reply).not.toContainText('"files"')
    await page.getByRole('button', { name: 'Review 2 file changes', exact: true }).click()
    await page.getByRole('button', { name: 'Apply changes' }).click()
    await expect(heading).toHaveText('Hello, Code Rally!')
    await expect(heading).toHaveCSS('color', 'rgb(18, 52, 86)')
    if (second !== first) await picker.selectOption(second)
    await page.reload()
    await expect(heading).toHaveText('Hello, Code Rally!')
    await expect(state).toHaveText('applied')
    await expect(picker).toHaveValue(second)
    await expect(models.first()).toHaveAttribute('title', first)
    await page
      .getByRole('textbox', { name: 'Message', exact: true })
      .fill(
        'Now restyle that heading in the stylesheet with color #654321 instead. Only change that color.',
      )
    await page.getByLabel('Send message').click()
    await expect(page.locator('article .tag')).toHaveCount(2)
    await expect(state).toHaveText(/review|failed|cancelled|done|Waiting for input/i, {
      timeout: 375000,
    })
    console.log(second, await state.textContent(), await activity.textContent())
    await expect(state).toHaveText('review')
    await expect(models.last()).toHaveAttribute('title', second)
    await expect(reply).toContainText('src/style.css')
    await expect(reply).not.toContainText('"files"')
    await expect(heading).toHaveCSS('color', 'rgb(18, 52, 86)')
    await page.getByRole('button', { name: 'Review 1 file change', exact: true }).click()
    await page.getByRole('button', { name: 'Apply changes' }).click()
    await expect(heading).toHaveCSS('color', 'rgb(101, 67, 33)')
    await page.getByLabel('Change history').click()
    await page.locator('button.record').first().click()
    await page.getByRole('button', { name: 'Preview undo' }).click()
    await page.getByRole('button', { name: 'Restore', exact: true }).click()
    await expect(heading).toHaveCSS('color', 'rgb(18, 52, 86)')
    await expect(heading).toHaveText('Hello, Code Rally!')
  } finally {
    const deleted = await page.request.post('/api/' + id + '/action', {
      data: { type: 'deleteProject', name },
      headers: { origin },
    })
    expect(deleted.status()).toBe(200)
  }
})
