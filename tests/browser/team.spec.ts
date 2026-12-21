import { expect, test, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { register } from './accounts'
import { existsSync } from 'node:fs'
import type { Action, Reply } from '@rally/shared'

const storage = ['owner', 'editor', 'viewer'].map((s) => 'tests/.auth/' + s + '.json')
const local = process.env.E2E_LOCAL === '1'
test.skip(!local && !storage.every((f) => existsSync(f)), 'Capture three test sessions first')
async function action(page: Page, action: Action, status = 200) {
  const url = new URL(page.url())
  const id = url.pathname.split('/')[2]
  const response = await page.request.post('/api/' + id + '/action', {
    data: action,
    headers: { origin: url.origin },
  })
  expect(response.status()).toBe(status)
  return (await response.json()) as Reply
}
async function invite(owner: Page, page: Page, role: 'editor' | 'viewer') {
  const { url } = await action(owner, { type: 'invite', role })
  await page.goto(url!)
  await page.getByRole('button', { name: /Join as/ }).click()
  await expect(page).toHaveURL(owner.url())
  await expect(page.locator('.editor footer')).toBeVisible()
}
const site = (page: Page) =>
  page.frameLocator('iframe[title="Site preview"]').frameLocator('iframe[title="Compiled application"]')
test('shared source, independent preview, reconnect, roles and revocation', async ({
  browser,
  baseURL,
}) => {
  const contexts = await Promise.all(
    storage.map((storageState) =>
      browser.newContext({
        baseURL,
        storageState: local ? undefined : storageState,
        viewport: { width: 1440, height: 950 },
      }),
    ),
  )
  const [owner, editor, viewer] = await Promise.all(contexts.map((c) => c.newPage()))
  const name = 'Release ' + randomUUID()
  try {
    if (local) {
      await Promise.all(
        [owner, editor, viewer].map(async (page) => {
          await register(page)
          await expect(page.getByRole('button', { name: 'New project' })).toBeVisible()
        }),
      )
    } else await owner.goto('/')
    await owner.getByRole('button', { name: 'New project' }).click()
    await owner.getByRole('textbox', { name: 'Project name' }).fill(name)
    await owner.getByRole('button', { name: 'Create project' }).click()
    await expect(owner).toHaveURL(/\/p\//)
    await invite(owner, editor, 'editor')
    await invite(owner, viewer, 'viewer')
    await expect(owner.getByText('3 online')).toBeVisible()
    await action(viewer, { type: 'create', path: 'test.ts', folder: false }, 403)
    await action(viewer, { type: 'build', run: false }, 403)
    await action(editor, { type: 'invite', role: 'editor' }, 403)
    await site(owner)
      .getByRole('button', { name: /Clicks/ })
      .click()
    await expect(site(owner).getByText('Clicks · 1')).toBeVisible()
    await expect(site(viewer).getByText('Clicks · 0')).toBeVisible()
    await expect(viewer.getByLabel('AI model')).toHaveCount(0)
    await expect(editor.getByLabel('AI model')).toBeVisible()
    await action(viewer, { type: 'remember', text: 'Denied' }, 403)
    await action(editor, { type: 'remember', text: 'Use sentence case' })
    await viewer.getByLabel('Project memory').click()
    await expect(viewer.getByRole('dialog')).toContainText('Use sentence case')
    await expect(viewer.getByLabel('Memory text')).toHaveCount(0)
    await viewer.keyboard.press('Escape')
    await editor.getByLabel('Request mode').selectOption('comment')
    await expect(editor.getByLabel('AI model')).toHaveCount(0)
    await editor.getByRole('textbox', { name: 'Message', exact: true }).fill('Reviewing the entry')
    await editor.getByLabel('Send message').click()
    await expect(viewer.getByText('Reviewing the entry')).toBeVisible()
    await expect(viewer.locator('article .reply-model')).toHaveCount(0)
    await editor.locator('.monaco .view-lines').click()
    await editor.keyboard.press('Control+Home')
    await expect(owner.locator('.caret')).toHaveCount(2)
    await contexts[1].setOffline(true)
    await editor.keyboard.insertText('// offline change\n')
    await owner.locator('.monaco .view-lines').click()
    await owner.keyboard.press('Control+End')
    await owner.keyboard.insertText('\n// owner change')
    await contexts[1].setOffline(false)
    await expect(viewer.locator('.monaco .view-lines')).toContainText(/offline\s+change/)
    await expect(editor.locator('.monaco .view-lines')).toContainText(/owner\s+change/)
    const user = (await (await viewer.request.get('/api/me')).json()).user
    await action(owner, { type: 'member', id: user.id, role: null })
    await expect(viewer.getByText('Access removed')).toBeVisible()
  } finally {
    if (new URL(owner.url()).pathname.startsWith('/p/'))
      await action(owner, { type: 'deleteProject', name })
    await Promise.all(contexts.map((c) => c.close()))
  }
})
