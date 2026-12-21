import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { register } from './accounts'

// Billable: two short Azure chat replies. Needs npm run local.
test.skip(
  process.env.E2E_LOCAL !== '1' || process.env.E2E_LIVE_AI !== '1',
  'Set E2E_LOCAL=1 and E2E_LIVE_AI=1',
)
test('Chat mode talks without reading or changing files', async ({ page, baseURL }) => {
  test.setTimeout(300_000)
  const origin = new URL(baseURL!).origin
  await register(page)
  await page.getByRole('button', { name: 'New project' }).click()
  const name = 'Live chat ' + randomUUID()
  await page.getByRole('textbox', { name: 'Project name' }).fill(name)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page).toHaveURL(/\/p\//)
  const id = new URL(page.url()).pathname.split('/')[2]
  try {
    await page.getByRole('combobox', { name: 'Request mode' }).selectOption('chat')
    await expect(page.getByText('Knows the project · Makes no changes')).toBeVisible()
    for (const [i, prompt] of [
      'In two sentences, when should I use useMemo instead of useCallback?',
      'What does src/App.tsx do in this project?',
    ].entries()) {
      await page.getByRole('textbox', { name: 'Message', exact: true }).fill(prompt)
      await page.getByLabel('Send message').click()
      const state = page.locator('article .tag').nth(i)
      await expect(state).toHaveText(/done|failed|cancelled/i, { timeout: 180_000 })
      const details = page.locator('article details:not(.context)').nth(i)
      await details.locator('summary').click()
      const activity = await details.innerText()
      const reply = await page.locator('article .markdown').nth(i).innerText()
      console.log(
        'PROMPT',
        prompt,
        '\nSTATE',
        await state.textContent(),
        '\nACTIVITY\n' + activity + '\nREPLY\n' + reply,
      )
      expect(await state.textContent()).toBe('done')
      expect(activity).not.toMatch(/\bRead\b|Searched|Listed|Compiling|Running/)
      expect(activity).toMatch(/1 request/)
      expect(reply.trim().length).toBeGreaterThan(20)
    }
    await expect(page.locator('article .context summary').first()).toContainText('Chat · No changes')
  } finally {
    const deleted = await page.request.post('/api/' + id + '/action', {
      data: { type: 'deleteProject', name },
      headers: { origin },
    })
    expect(deleted.status()).toBe(200)
  }
})
