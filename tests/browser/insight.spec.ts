import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { register } from './accounts'
import type { Action, Reply } from '@rally/shared'

// Needs `npm run workspace:image` and `npm run local:workspaces` with Docker (OrbStack on macOS).
// Installs express from the public npm registry. Makes no model requests.
test.skip(
  process.env.E2E_LOCAL !== '1' || process.env.E2E_WORKSPACE !== '1',
  'Set E2E_LOCAL=1 and E2E_WORKSPACE=1 with npm run local:workspaces running',
)
const projectId = (page: Page) => new URL(page.url()).pathname.split('/')[2]
async function act(page: Page, a: Action, status = 200) {
  const response = await page.request.post('/api/' + projectId(page) + '/action', {
    data: a,
    headers: { origin: new URL(page.url()).origin },
  })
  expect(response.status(), JSON.stringify(a)).toBe(status)
  return (await response.json()) as Reply
}
const signIn = (page: Page) => register(page)
const app = (page: Page) => page.frameLocator('iframe[title="Running app"]')
const terminal = (page: Page) => page.locator('.term-panel')
async function shell(page: Page, command: string) {
  await page.getByRole('button', { name: 'Shell', exact: true }).click()
  const pane = page.locator('.term-panel .xterm-host:visible')
  await pane.click()
  await page.keyboard.type(command)
  await page.keyboard.press('Enter')
}
const container = (project: string) =>
  execFileSync('docker', ['ps', '-a', '--filter', 'name=rally-ws-' + project, '--format', '{{.Names}}'])
    .toString()
    .trim()

test('secrets, Express tests and browser errors in the webview', async ({ browser, baseURL }) => {
  test.setTimeout(420_000)
  const contexts = await Promise.all(
    [0, 1].map(() => browser.newContext({ baseURL, viewport: { width: 1440, height: 950 } })),
  )
  const [owner, viewer] = await Promise.all(contexts.map((c) => c.newPage()))
  let id = ''
  try {
    await Promise.all([owner, viewer].map(signIn))
    await owner.getByRole('button', { name: 'New project' }).click()
    await owner.getByRole('textbox', { name: 'Project name' }).fill('Insight ' + randomUUID())
    await owner.getByText('Node.js + Express').click()
    await owner.getByRole('button', { name: 'Create project' }).click()
    await expect(owner).toHaveURL(/\/p\//)
    id = projectId(owner)
    const { url } = await act(owner, { type: 'invite', role: 'viewer' })
    await viewer.goto(url!)
    await viewer.getByRole('button', { name: /Join as/ }).click()
    await expect(viewer).toHaveURL(owner.url())

    // Secrets saved while the workspace is stopped. Pasting .env lines adds several at once.
    await owner.getByRole('button', { name: 'Secrets' }).click()
    const dialog = owner.getByRole('dialog', { name: 'Secrets' })
    await dialog.getByRole('textbox', { name: 'Secret name' }).focus()
    await owner.evaluate(() => {
      const data = new DataTransfer()
      data.setData('text/plain', 'GREETING=hello-one\nexport API_TOKEN="tok_9f8e7d6c5b"\n')
      document.activeElement!.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      )
    })
    await expect(dialog.getByRole('textbox', { name: 'Secret name' })).toHaveCount(2)
    await expect(dialog.getByLabel('Value of API_TOKEN')).toHaveAttribute('type', 'password')
    await expect(dialog.getByLabel('Value of API_TOKEN')).toHaveValue('tok_9f8e7d6c5b')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(
      dialog.getByText('Saved 2 secrets. They apply the next time the app runs'),
    ).toBeVisible()
    await dialog.getByRole('button', { name: 'Done' }).click()

    // Viewers cannot see or change secrets.
    await expect(viewer.getByRole('button', { name: 'Secrets' })).toHaveCount(0)
    expect((await viewer.request.get('/api/' + id + '/secrets')).status()).toBe(403)
    const denied = await viewer.request.post('/api/' + id + '/secrets', {
      data: { secrets: [] },
      headers: { origin: new URL(viewer.url()).origin },
    })
    expect(denied.status()).toBe(403)
    // Secrets are never part of the project state that every member receives.
    const project = await (await owner.request.get('/api/projects')).text()
    expect(project).not.toContain('tok_9f8e7d6c5b')

    // The app and shells receive the secrets. The template's tests pass with npm test.
    await owner.getByRole('button', { name: 'Run project' }).click()
    await expect(terminal(owner)).toContainText('API listening on port 3000', { timeout: 180_000 })
    await shell(
      owner,
      `sed -i "s#'API listening on port ' + port#'API listening on port ' + port + ' greeting ' + process.env.GREETING#" server.js && npm test 2>&1 | grep -E 'ℹ (pass|fail) [0-9]'; echo "S=$GREETING"`,
    )
    await expect(terminal(owner)).toContainText('S=hello-one', { timeout: 60_000 })
    await expect(terminal(owner)).toContainText('pass 4')
    await expect(terminal(owner)).toContainText('fail 0')
    await owner.getByRole('button', { name: 'Console', exact: true }).click()
    await expect(terminal(owner)).toContainText('greeting hello-one', { timeout: 30_000 })

    // Changing a secret while the app runs restarts it with the new value.
    await owner.getByRole('button', { name: 'Secrets' }).click()
    await dialog.getByLabel('Value of GREETING').fill('hello-two')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog.getByText('The app restarted with the new values')).toBeVisible({
      timeout: 30_000,
    })
    await dialog.getByRole('button', { name: 'Done' }).click()
    await expect(terminal(owner)).toContainText('greeting hello-two', { timeout: 60_000 })

    // Errors in the running page appear under the webview, and can be sent to Rally.
    await shell(
      owner,
      `echo "setTimeout(() => { throw new Error('Boom from the browser 42') }, 50); fetch('/api/broken')" >> public/app.js && sed -i "s#  return app#  app.get('/api/broken', (req, res) => res.status(500).end())\\n  return app#" app.js && echo EDITED-$((5+5))`,
    )
    await expect(terminal(owner)).toContainText('EDITED-10', { timeout: 30_000 })
    await expect(terminal(owner)).toContainText('API listening on port 3000', { timeout: 30_000 })
    await owner.waitForTimeout(1500)
    await owner.getByRole('button', { name: 'Reload' }).click()
    await expect(app(owner).getByRole('heading', { name: 'Tasks' })).toBeVisible({ timeout: 30_000 })
    const problems = owner.locator('.preview .problems')
    await expect(problems).toContainText('Boom from the browser 42', { timeout: 20_000 })
    await expect(problems).toContainText('GET /api/broken returned 500')
    await expect(problems).toContainText('browser errors · Rally can see these')
    await problems
      .locator('.row', { hasText: 'Boom from the browser 42' })
      .getByRole('button', { name: 'Ask Rally about this error' })
      .click()
    await expect(owner.locator('.assistant')).toContainText('Boom from the browser 42')
    await owner.getByRole('button', { name: 'Clear browser errors' }).click()
    await expect(problems).toHaveCount(0)

    // The editor's page keeps working: the reporter only observes. The edit above restarts the
    // server, sometimes twice when it is slow, and the template keeps tasks in memory, so a task
    // added just before a late restart is lost. Retry the add until it sticks.
    await expect(async () => {
      await app(owner).getByPlaceholder('New task').fill('Still works')
      await app(owner).getByRole('button', { name: 'Add' }).click()
      await expect(app(owner).getByText('Still works').first()).toBeVisible({ timeout: 5_000 })
    }).toPass({ timeout: 45_000 })
  } finally {
    if (id) {
      const name = (await (await owner.request.get('/api/projects')).json()).find(
        (p: { id: string }) => p.id === id,
      )?.name
      if (name) await act(owner, { type: 'deleteProject', name })
      await expect.poll(() => container(id), { timeout: 30_000 }).toBe('')
    }
    await Promise.all(contexts.map((c) => c.close()))
  }
})
