import { expect, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'

// Registers a new company owner with a unique example.com address and lands on the dashboard.
// Test companies are named "E2E Company …" so they are easy to clean up.
export async function register(page: Page, who = 'Tester') {
  const tag = randomUUID().slice(0, 8)
  await page.goto('/signup')
  await page.getByLabel('Company name').fill('E2E Company ' + tag)
  await page.getByLabel('Your name').fill(who)
  await page.getByLabel('Email').fill(`${who.toLowerCase().replace(/\W+/g, '')}+${tag}@example.com`)
  await page.getByLabel('Password').fill('correct horse battery')
  await page.getByRole('button', { name: 'Create company' }).click()
  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible()
}
