import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { register } from './accounts'

// Billable: one short Azure chat reply. Needs `npm run local:workspaces` with Docker.
test.skip(
  process.env.E2E_LOCAL !== '1' || process.env.E2E_WORKSPACE !== '1' || process.env.E2E_LIVE_AI !== '1',
  'Set E2E_LOCAL=1, E2E_WORKSPACE=1 and E2E_LIVE_AI=1',
)
const app = (page: Page) => page.frameLocator('iframe[title="Running app"]')
const terminal = (page: Page) => page.locator('.term-panel')
const container = (project: string) =>
  execFileSync('docker', ['ps', '-a', '--filter', 'name=rally-ws-' + project, '--format', '{{.Names}}'])
    .toString()
    .trim()

test('Rally sees browser errors and console output, but never secret values', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(420_000)
  const origin = new URL(baseURL!).origin
  await register(page)
  await page.getByRole('button', { name: 'New project' }).click()
  const name = 'Live insight ' + randomUUID()
  await page.getByRole('textbox', { name: 'Project name' }).fill(name)
  await page.getByText('React + Vite').click()
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page).toHaveURL(/\/p\//)
  const id = new URL(page.url()).pathname.split('/')[2]
  const secret = 'tok_live_' + randomUUID().slice(0, 8)
  try {
    const saved = await page.request.post('/api/' + id + '/secrets', {
      data: { secrets: [{ name: 'API_TOKEN', value: secret }] },
      headers: { origin },
    })
    expect(saved.status()).toBe(200)
    await page.getByRole('button', { name: 'Run project' }).click()
    await expect(app(page).getByRole('heading', { name: 'Hello, Rally.' })).toBeVisible({
      timeout: 180_000,
    })

    // The dev server prints the secret, and the page crashes while rendering.
    await page.getByRole('button', { name: 'Shell', exact: true }).click()
    await page.locator('.term-panel .xterm-host:visible').click()
    await page.keyboard.type(
      `sed -i "1i console.log('Loaded token ' + process.env.API_TOKEN)" vite.config.ts && sed -i "s#useState(0)#useState(0)\\n  const theme = (window as any).appConfig.theme#" src/App.tsx && echo DONE-$((7*11))`,
    )
    await page.keyboard.press('Enter')
    await expect(terminal(page)).toContainText('DONE-77', { timeout: 30_000 })
    await expect(page.locator('.preview .problems')).toContainText("reading 'theme'", {
      timeout: 60_000,
    })
    await page.getByRole('button', { name: 'Console', exact: true }).click()
    await expect(terminal(page)).toContainText('Loaded token ' + secret, { timeout: 60_000 })

    await page.getByRole('combobox', { name: 'Request mode' }).selectOption('chat')
    await page
      .getByRole('textbox', { name: 'Message', exact: true })
      .fill(
        'The page went blank. Quote the exact error the browser reported, and quote the line the console printed that starts with "Loaded token".',
      )
    await page.getByLabel('Send message').click()
    const state = page.locator('article .tag').first()
    await expect(state).toHaveText(/done|failed|cancelled/i, { timeout: 180_000 })
    const details = page.locator('article details:not(.context)').first()
    await details.locator('summary').click()
    const activity = await details.innerText()
    const reply = await page.locator('article .markdown').first().innerText()
    console.log('ACTIVITY\n' + activity + '\nREPLY\n' + reply)
    expect(await state.textContent()).toBe('done')
    expect(activity).toMatch(/1 request/)
    expect(reply).toContain('theme')
    expect(reply).not.toContain(secret)
    expect(reply).toMatch(/Loaded token/)
  } finally {
    const deleted = await page.request.post('/api/' + id + '/action', {
      data: { type: 'deleteProject', name },
      headers: { origin },
    })
    expect(deleted.status()).toBe(200)
    await expect.poll(() => container(id), { timeout: 30_000 }).toBe('')
  }
})
