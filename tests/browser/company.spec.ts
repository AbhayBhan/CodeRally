import { expect, test, type Browser, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'

// Needs npm run local. No AI calls. Accounts use unique example.com addresses.
test.skip(process.env.E2E_LOCAL !== '1', 'Set E2E_LOCAL=1 and run npm run local')

const password = 'correct horse battery'
async function person(browser: Browser) {
  const context = await browser.newContext()
  return context.newPage()
}
async function join(page: Page, link: string, name: string) {
  await page.goto(link)
  await expect(page.getByRole('heading', { name: /^Join E2E Company/ })).toBeVisible()
  await page.getByLabel('Your name').fill(name)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: /^Join E2E Company/ }).click()
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible()
}
async function invite(owner: Page, email: string, role: 'admin' | 'member' | 'viewer') {
  await owner.getByLabel('Email to invite').fill(email)
  await owner.getByLabel('Role for the invite').selectOption(role)
  await owner.getByRole('button', { name: 'Create invite link' }).click()
  // Wait for this invite's link, not the previous one still on screen.
  await expect(owner.locator('.invite-link')).toContainText(email)
  const link = owner.getByLabel('Invite link')
  await expect(link).toHaveValue(/\/invite\/[\w-]{43}$/)
  return link.inputValue()
}

test('sign up, invite the team, company-wide projects, roles, removal and log in', async ({
  browser,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin
  const tag = randomUUID().slice(0, 8)
  const company = 'E2E Company ' + tag
  const mail = (who: string) => `${who}+${tag}@example.com`
  const owner = await person(browser)

  // The owner registers the company.
  await owner.goto('/signup')
  await owner.getByLabel('Company name').fill(company)
  await owner.getByLabel('Your name').fill('Olivia Owner')
  await owner.getByLabel('Email').fill(mail('olivia'))
  await owner.getByLabel('Password').fill(password)
  await owner.getByRole('button', { name: 'Create company' }).click()
  await expect(owner.getByRole('link', { name: company })).toBeVisible()

  // A project the owner creates belongs to the company.
  await owner.getByRole('button', { name: 'New project' }).first().click()
  await owner.getByLabel('Project name').fill('Shared board ' + tag)
  await owner.getByRole('button', { name: 'Create project' }).click()
  await expect(owner).toHaveURL(/\/p\//)
  const project = new URL(owner.url()).pathname.split('/')[2]

  // The owner invites a member and a viewer from the company page.
  await owner.goto('/company')
  await expect(owner.getByText('You are owner')).toBeVisible()
  const memberLink = await invite(owner, mail('mike'), 'member')
  const viewerLink = await invite(owner, mail('vera'), 'viewer')
  await expect(owner.getByText('Pending invitations · 2')).toBeVisible()

  // Each joins through their link and sees the company project with their role.
  const member = await person(browser)
  await join(member, memberLink, 'Mike Member')
  const card = (page: Page) => page.locator('.card', { hasText: 'Shared board ' + tag })
  await expect(card(member).locator('.tag')).toHaveText('editor')
  const viewer = await person(browser)
  await join(viewer, viewerLink, 'Vera Viewer')
  await expect(card(viewer).locator('.tag')).toHaveText('viewer')

  // A used link cannot be used again.
  const again = await person(browser)
  await again.goto(memberLink)
  await expect(again.getByRole('heading', { name: 'Invitation unavailable' })).toBeVisible()

  // Viewers cannot create projects; members can open and edit company projects.
  const denied = await viewer.request.post('/api/projects', {
    data: { name: 'Not allowed' },
    headers: { origin },
  })
  expect(denied.status()).toBe(403)
  await member.goto('/p/' + project)
  await expect(member.getByRole('button', { name: /^Shared board/ })).toBeVisible()

  // The owner sees everyone, changes a role and removes someone.
  await owner.goto('/company')
  await expect(owner.getByText('People · 3')).toBeVisible()
  // Wait for the role change to be saved before Mike reloads.
  await Promise.all([
    owner.waitForResponse(
      (r) => r.url().includes('/api/company/members/') && r.request().method() === 'POST',
    ),
    owner.getByLabel('Role of Mike Member').selectOption('viewer'),
  ])
  await member.goto('/')
  await expect(card(member).locator('.tag')).toHaveText('viewer')
  await owner
    .getByRole('listitem')
    .filter({ hasText: 'Vera Viewer' })
    .getByRole('button', { name: 'Remove' })
    .click()
  await owner.getByRole('button', { name: 'Remove Vera Viewer' }).click()
  await expect(owner.getByText('People · 2')).toBeVisible()
  // Removal ends the viewer's session and project access.
  await viewer.goto('/')
  await expect(viewer.getByRole('heading', { name: 'Welcome back' })).toBeVisible()

  // Logging out and back in; wrong passwords and duplicate sign-ups are refused.
  const fresh = await person(browser)
  await fresh.goto('/login')
  await fresh.getByLabel('Email').fill(mail('olivia'))
  await fresh.getByLabel('Password').fill('wrong password!')
  await fresh.getByRole('button', { name: 'Log in' }).click()
  await expect(fresh.getByText('Email or password is incorrect.')).toBeVisible()
  await fresh.getByLabel('Password').fill(password)
  await fresh.getByRole('button', { name: 'Log in' }).click()
  await expect(fresh.getByRole('link', { name: company })).toBeVisible()
  const duplicate = await fresh.request.post('/api/signup', {
    data: { company: 'Other', name: 'Copy', email: mail('olivia'), password },
    headers: { origin },
  })
  expect(duplicate.status()).toBe(409)

  // Clean up the project.
  const deleted = await owner.request.post('/api/' + project + '/action', {
    data: { type: 'deleteProject', name: 'Shared board ' + tag },
    headers: { origin },
  })
  expect(deleted.status()).toBe(200)
})
