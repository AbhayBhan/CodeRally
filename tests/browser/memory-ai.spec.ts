import { expect, test, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { register } from './accounts'
import type { Post } from '@rally/shared'

// Billable: two short chat replies and one edit task. Needs npm run local:workspaces.
test.skip(
  process.env.E2E_LOCAL !== '1' || process.env.E2E_LIVE_AI !== '1' || process.env.E2E_WORKSPACE !== '1',
  'Set E2E_LOCAL=1, E2E_WORKSPACE=1 and E2E_LIVE_AI=1',
)
async function ask(page: Page, i: number, prompt: string, done: RegExp) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(prompt)
  await page.getByLabel('Send message').click()
  const state = page.locator('article .tag').nth(i)
  await expect(state).toHaveText(/done|review|failed|cancelled|Waiting for input/i, { timeout: 480_000 })
  const details = page.locator('article details:not(.context)').nth(i)
  await details.locator('summary').click()
  const activity = await details.innerText()
  const reply = await page.locator('article .markdown').nth(i).innerText()
  console.log(
    '\nPROMPT ' +
      prompt +
      '\nSTATE ' +
      (await state.textContent()) +
      '\n' +
      activity +
      '\nREPLY ' +
      reply,
  )
  expect(await state.textContent()).toMatch(done)
  expect(activity).not.toMatch(/^Read /m)
  return { activity, reply }
}
test('Rally remembers the conversation and knows the project without reading files', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(900_000)
  const origin = new URL(baseURL!).origin
  await register(page)
  await page.getByRole('button', { name: 'New project' }).click()
  const name = 'Live memory ' + randomUUID()
  await page.getByRole('textbox', { name: 'Project name' }).fill(name)
  await page.getByText('React + Vite').click()
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page).toHaveURL(/\/p\//)
  const id = new URL(page.url()).pathname.split('/')[2]
  try {
    await expect(page.locator('.context-meter')).toContainText(/~[\d.]+k \/ 1M/)
    const mode = page.getByRole('combobox', { name: 'Request mode' })
    await mode.selectOption('chat')
    await ask(
      page,
      0,
      'For this conversation, remember that my favourite colour is teal. Confirm in one short sentence.',
      /done/,
    )
    const second = await ask(
      page,
      1,
      'What is my favourite colour, and what text does the main heading of this project show?',
      /done/,
    )
    expect(second.reply.toLowerCase()).toContain('teal')
    expect(second.reply).toMatch(/Hello, Rally/)
    await mode.selectOption('review')
    const third = await ask(page, 2, 'Make the main heading use my favourite colour.', /review/)
    expect(third.activity).toMatch(/context [\d.]+k of 1M/)
    await expect(page.locator('.context-meter')).toContainText(/^[\d.]+k \/ 1M/)
    const thread = (await page
      .getByRole('button', { name: 'Conversations' })
      .getAttribute('data-thread'))!
    const posts = (await (
      await page.request.get(
        '/api/' + id + '/older?kind=posts&thread=' + thread + '&before=' + (Date.now() + 1000),
      )
    ).json()) as Post[]
    const proposal = posts.find((p) => p.status === 'review')!
    console.log(
      'CHANGES',
      proposal.changes!.map((c) => c.after?.path).join(', '),
      '| context',
      JSON.stringify(proposal.context),
    )
    expect(JSON.stringify(proposal.changes).toLowerCase()).toMatch(/teal|#008080|0,\s*128,\s*128/)
  } finally {
    const deleted = await page.request.post('/api/' + id + '/action', {
      data: { type: 'deleteProject', name },
      headers: { origin },
    })
    expect(deleted.status()).toBe(200)
  }
})
