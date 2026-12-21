import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { register } from './accounts'

// Billable: one Azure task. Needs npm run local:workspaces and the workspace image.
test.skip(
  process.env.E2E_LOCAL !== '1' || process.env.E2E_LIVE_AI !== '1' || process.env.E2E_WORKSPACE !== '1',
  'Set E2E_LOCAL=1, E2E_WORKSPACE=1 and E2E_LIVE_AI=1',
)
test('Rally writes tests, runs commands and checks its draft in a workspace', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(600_000)
  const origin = new URL(baseURL!).origin
  await register(page)
  await page.getByRole('button', { name: 'New project' }).click()
  const name = 'Live workspace AI ' + randomUUID()
  await page.getByRole('textbox', { name: 'Project name' }).fill(name)
  await page.getByText('React + Vite').click()
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page).toHaveURL(/\/p\//)
  const id = new URL(page.url()).pathname.split('/')[2]
  try {
    if (process.env.E2E_AI_MODEL)
      await page.getByRole('combobox', { name: 'AI model' }).selectOption(process.env.E2E_AI_MODEL)
    await page
      .getByRole('textbox', { name: 'Message', exact: true })
      .fill(
        'Add a due-date helper in src/due.ts: dueLabel(days) returns "Today" for 0, "Tomorrow" for 1, "In N days" for larger numbers and "Overdue" for negative numbers. Show the labels for -1, 0, 1 and 5 in a list under the heading in src/App.tsx. Write Vitest tests for the helper and make sure the project checks pass.',
      )
    await page.getByLabel('Send message').click()
    const state = page.locator('article .tag').last()
    await expect(state).toHaveText(/review|failed|cancelled|done|Waiting for input/i, {
      timeout: 480_000,
    })
    const details = page.locator('article details').last()
    await details.locator('summary').click()
    const activity = await details.innerText()
    const reply = await page.locator('article .markdown').last().innerText()
    console.log('STATE', await state.textContent())
    console.log('ACTIVITY\n' + activity)
    console.log('REPLY\n' + reply)
    expect(await state.textContent()).toBe('review')
    expect(reply).toMatch(/src\/due\.test\.ts|\.test\.tsx?/)
    expect(reply).toMatch(/passed in a private copy/)
    expect(activity).toMatch(/Checks passed/)
    // The request needs no new packages, so no lockfile should join the proposal.
    expect(reply).not.toMatch(/package-lock\.json/)
    // Nothing reaches the shared project before review.
    await expect(page.locator('.side').getByText('due.ts', { exact: true })).toHaveCount(0)
  } finally {
    const deleted = await page.request.post('/api/' + id + '/action', {
      data: { type: 'deleteProject', name },
      headers: { origin },
    })
    expect(deleted.status()).toBe(200)
    await expect
      .poll(
        () =>
          execFileSync('docker', ['ps', '-aq', '--filter', 'name=rally-ws-' + id])
            .toString()
            .trim(),
        {
          timeout: 30_000,
        },
      )
      .toBe('')
  }
})
