import { expect, test } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { register } from './accounts'

// Billable: two or three short AI tasks. Runs in two phases around a server restart, so a task
// reliably stops with a draft and is then continued under normal limits:
//   AI_TASK_SECONDS=35 npm run local:workspaces
//   E2E_CONTINUE=stop E2E_LOCAL=1 E2E_WORKSPACE=1 E2E_LIVE_AI=1 npm run test:e2e -- continue-ai.spec.ts
//   (restart) npm run local:workspaces
//   E2E_CONTINUE=continue E2E_LOCAL=1 E2E_WORKSPACE=1 E2E_LIVE_AI=1 npm run test:e2e -- continue-ai.spec.ts
// The first phase can finish, or fail before any file is staged; run it again until it stops.
const phase = process.env.E2E_CONTINUE
const saved = join(tmpdir(), 'rally-continue-e2e.json')
const auth = join(tmpdir(), 'rally-continue-e2e-auth.json')
test.skip(
  process.env.E2E_LOCAL !== '1' ||
    process.env.E2E_LIVE_AI !== '1' ||
    process.env.E2E_WORKSPACE !== '1' ||
    (phase !== 'stop' && phase !== 'continue'),
  'Set E2E_LOCAL=1, E2E_WORKSPACE=1, E2E_LIVE_AI=1 and E2E_CONTINUE=stop or continue',
)
// The second phase signs in as the same local user as the first.
if (phase === 'continue') test.use({ storageState: auth })

const prompt =
  'Build a small habit tracker. Put pure functions in src/habits.ts: addHabit, toggleDay and streak, which counts consecutive done days ending today. Cover them with Vitest tests in src/habits.test.ts. Add src/HabitForm.tsx to add a habit and src/HabitList.tsx to show each habit with its last 7 days as toggles and its streak. Render both in src/App.tsx, keep state in App, and add simple styles to src/style.css. Make sure the project checks pass.'

test('a stopped task keeps its draft across a restart and Continue finishes it', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(900_000)
  const origin = new URL(baseURL!).origin
  const articles = page.locator('article')
  const settle = async (n: number) => {
    const tag = articles.nth(n).locator('.tag')
    await expect(tag).toHaveText(/review|Stopped|failed|done|Waiting for input/i, {
      timeout: 600_000,
    })
    return (await tag.textContent())!
  }
  const remove = (id: string, name: string) =>
    page.request.post('/api/' + id + '/action', {
      data: { type: 'deleteProject', name },
      headers: { origin },
    })
  if (phase === 'stop') {
    await register(page)
    await page.getByRole('button', { name: 'New project' }).click()
    const name = 'Live continue ' + randomUUID()
    await page.getByRole('textbox', { name: 'Project name' }).fill(name)
    await page.getByText('React + Vite').click()
    await page.getByRole('button', { name: 'Create project' }).click()
    await expect(page).toHaveURL(/\/p\//)
    const id = new URL(page.url()).pathname.split('/')[2]
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill(prompt)
    await page.getByLabel('Send message').click()
    const state = await settle(0)
    console.log('STOP', state, '\n' + (await articles.nth(0).locator('.markdown').innerText()))
    if (state !== 'Stopped') {
      await remove(id, name)
      throw Error('The task ended as ' + state + ' instead of stopping with a draft. Run again.')
    }
    await expect(
      articles.nth(0).getByRole('button', { name: /Inspect \d+ file changes?/ }),
    ).toBeVisible()
    writeFileSync(saved, JSON.stringify({ id, name }))
    await page.context().storageState({ path: auth })
    return
  }
  const { id, name } = JSON.parse(readFileSync(saved, 'utf8'))
  try {
    await page.goto('/p/' + id)
    let n = 0,
      state = 'Stopped'
    while (/Stopped|Partial/.test(state) && n < 3) {
      // The first time in words of its own, which the helper model has to understand, then the button.
      if (n) await articles.nth(n).getByRole('button', { name: 'Continue' }).click()
      else {
        await page
          .getByRole('textbox', { name: 'Message', exact: true })
          .fill('Fix whatever is still broken and finish it. The page heading must say Daily Habits.')
        await page.getByLabel('Send message').click()
      }
      n++
      await expect(articles).toHaveCount(n + 1)
      state = await settle(n)
      // The list is collapsed once the task ends, which hides it from innerText.
      const lines = articles.nth(n).locator('details:not(.context)').last()
      const activity = (await lines.textContent())!
      console.log('CONTINUE ' + n, state, '\n' + activity)
      expect(activity).toMatch(/Continuing from the unfinished draft · \d+ changed files/)
      // The earlier draft is closed once its successor holds it.
      await expect(articles.nth(n - 1).getByRole('button', { name: 'Continue' })).toHaveCount(0)
    }
    const reply = await articles.nth(n).locator('.markdown').innerText()
    console.log('REPLY\n' + reply)
    expect(state).toBe('review')
    expect(reply).toMatch(/src\/habits\.ts/)
    expect(reply).toMatch(/passed in a private copy/)
  } finally {
    expect((await remove(id, name)).status()).toBe(200)
  }
})
