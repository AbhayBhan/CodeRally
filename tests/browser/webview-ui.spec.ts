import { expect, test, type WebSocketRoute } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { Project, Runtime } from '@rally/shared'

test('Webview renews expired addresses on reload and reconnect', async ({ page }) => {
  const id = randomUUID()
  const user = { id: randomUUID(), name: 'Avery' }
  const project: Project = {
    id,
    name: 'Webview recovery',
    revision: 1,
    updated: Date.now(),
    items: [{ id: randomUUID(), path: 'rally.json', folder: false }],
    members: [{ ...user, color: 0, role: 'owner' }],
    threads: [{ id: randomUUID(), title: 'Getting started' }],
    build: { state: 'stopped', errors: [] },
  }
  const runtime: Runtime = { state: 'ready', running: true, ports: [5173], port: 5173 }
  let socket: WebSocketRoute
  let connections = 0
  const expired = 'https://expired.preview.test'
  const refreshed = 'https://refreshed.preview.test'
  const reconnected = 'https://reconnected.preview.test'
  let address = expired

  await page.routeWebSocket('**/api/*/live', (ws) => {
    socket = ws
    ws.send(
      JSON.stringify({
        type: 'init',
        peer: 'peer-' + ++connections,
        project,
        docs: {},
        posts: [],
        history: [],
        runtime,
      }),
    )
  })
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/me')) return route.fulfill({ json: { user } })
    if (url.pathname.endsWith('/webview')) return route.fulfill({ json: { url: address } })
    if (url.pathname.endsWith('/older')) return route.fulfill({ json: [] })
    return route.abort()
  })
  await page.route('https://*.preview.test/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: route.request().url().startsWith(expired) ? 'This preview link expired.' : 'Running app',
    }),
  )

  await page.goto('/p/' + id)
  const preview = page.getByTitle('Running app')
  const frame = preview.contentFrame()
  await expect(frame.getByText('This preview link expired.')).toBeVisible()

  address = refreshed
  await page.getByRole('button', { name: 'Reload', exact: true }).click()
  await expect(preview).toHaveAttribute('src', refreshed + '/')
  await expect(frame.getByText('Running app')).toBeVisible()

  const path = page.getByRole('textbox', { name: 'Preview path' })
  await path.fill('/level-2')
  await path.press('Enter')
  await expect(preview).toHaveAttribute('src', refreshed + '/level-2')

  address = reconnected
  await socket!.close({ code: 1012 })
  await expect(preview).toHaveAttribute('src', reconnected + '/level-2')
  await expect(frame.getByText('Running app')).toBeVisible()
})
