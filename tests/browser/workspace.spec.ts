import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { register } from './accounts'
import type { Action, History, Reply } from '@rally/shared'

// Needs `npm run workspace:image` and `npm run local:workspaces` with Docker (OrbStack on macOS).
// Installs packages from the public npm registry. Makes no model requests.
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
async function invite(owner: Page, page: Page, role: 'editor' | 'viewer') {
  const { url } = await act(owner, { type: 'invite', role })
  await page.goto(url!)
  await page.getByRole('button', { name: /Join as/ }).click()
  await expect(page).toHaveURL(owner.url())
}
const app = (page: Page) => page.frameLocator('iframe[title="Running app"]')
const terminal = (page: Page) => page.locator('.term-panel')
async function shell(page: Page, command: string) {
  await page.getByRole('button', { name: 'Shell', exact: true }).click()
  const pane = page.locator('.term-panel .xterm-host:visible')
  await pane.click()
  await page.keyboard.type(command)
  await page.keyboard.press('Enter')
}
function container(project: string) {
  return execFileSync('docker', [
    'ps',
    '-a',
    '--filter',
    'name=rally-ws-' + project,
    '--format',
    '{{.Names}}',
  ])
    .toString()
    .trim()
}

test('workspace: server, webview, terminals, packages, sync, roles and cleanup', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(420_000)
  const contexts = await Promise.all(
    [0, 1, 2].map(() => browser.newContext({ baseURL, viewport: { width: 1440, height: 950 } })),
  )
  const [owner, editor, viewer] = await Promise.all(contexts.map((c) => c.newPage()))
  let id = ''
  try {
    await Promise.all([owner, editor, viewer].map(signIn))
    await owner.getByRole('button', { name: 'New project' }).click()
    await owner.getByRole('textbox', { name: 'Project name' }).fill('Workspace ' + randomUUID())
    await owner.getByText('Node.js + Express').click()
    await owner.getByRole('button', { name: 'Create project' }).click()
    await expect(owner).toHaveURL(/\/p\//)
    id = projectId(owner)
    await invite(owner, editor, 'editor')
    await invite(owner, viewer, 'viewer')

    // Opening a project starts nothing. Containers run only after someone asks for one.
    await expect(owner.getByRole('button', { name: 'Start workspace' })).toBeVisible()
    await expect(
      viewer.getByText('The workspace is stopped. An owner or editor can start it.'),
    ).toBeVisible()
    await viewer.waitForTimeout(2000)
    expect(container(id)).toBe('')

    // Run installs express inside the container and starts the server.
    await owner.getByRole('button', { name: 'Run project' }).click()
    await expect(terminal(owner)).toContainText('API listening on port 3000', { timeout: 180_000 })
    await expect(app(owner).getByRole('heading', { name: 'Tasks' })).toBeVisible({ timeout: 30_000 })
    await expect(owner.getByRole('button', { name: 'Stop project' })).toBeVisible()

    // The page talks to the Express API through the owner's private preview origin.
    await app(owner).getByPlaceholder('New task').fill('Ship workspaces')
    await app(owner).getByRole('button', { name: 'Add' }).click()
    await expect(app(owner).getByText('Ship workspaces')).toBeVisible()
    // Each member's webview reaches the same server. The template page loads tasks once, so reload.
    for (const page of [editor, viewer]) {
      await expect(app(page).getByRole('heading', { name: 'Tasks' })).toBeVisible({ timeout: 30_000 })
      await page.getByRole('button', { name: 'Reload' }).click()
      await expect(app(page).getByText('Ship workspaces')).toBeVisible({ timeout: 30_000 })
    }
    const origins = await Promise.all(
      [owner, editor, viewer].map(
        async (p) => new URL((await p.locator('iframe[title="Running app"]').getAttribute('src'))!).host,
      ),
    )
    expect(new Set(origins).size).toBe(3)
    for (const host of origins) expect(host).toMatch(/^[a-z2-7]{24}\.preview\.localhost:4500$/)

    // The viewer sees the shared console read-only and cannot open a shell or start containers.
    await expect(terminal(viewer)).toContainText('API listening on port 3000')
    await expect(viewer.getByRole('button', { name: 'New shell' })).toHaveCount(0)
    await expect(viewer.getByRole('button', { name: 'Shell', exact: true })).toHaveCount(0)
    const refused = await viewer.evaluate(
      (project) =>
        new Promise<number>((resolve) => {
          const ws = new WebSocket('ws://' + location.host + '/api/' + project + '/terminal?session=s1')
          ws.onclose = (e) => resolve(e.code)
        }),
      id,
    )
    expect(refused).toBe(4403)
    await act(viewer, { type: 'runtime', op: 'stop' }, 403)

    // Packages installed in a shell sync package.json and the lockfile to everyone.
    await shell(owner, 'npm install cowsay@1.6.0 --no-audit --no-fund && echo DONE-$((40+2))')
    await expect(terminal(owner)).toContainText('DONE-42', { timeout: 180_000 })
    await expect(editor.locator('.side').getByText('package-lock.json', { exact: true })).toBeVisible({
      timeout: 20_000,
    })
    await editor.locator('.side').getByText('package.json', { exact: true }).click()
    await expect(editor.locator('.monaco-editor').getByText('"cowsay"')).toBeVisible({ timeout: 20_000 })

    // Files created in the editor appear in the workspace.
    await act(editor, {
      type: 'create',
      path: 'notes/todo.md',
      folder: false,
      text: 'from the editor\n',
    })
    await shell(editor, 'cat notes/todo.md; echo SEEN-$((1+1))')
    await expect(terminal(editor)).toContainText('from the editor', { timeout: 20_000 })
    await expect(terminal(editor)).toContainText('SEEN-2')

    // Undo the dependency change: the shared project and the workspace disk both revert.
    const log = (await (
      await owner.request.get('/api/' + id + '/older?kind=history&before=100000')
    ).json()) as History[]
    const change = log.find(
      (h) =>
        h.label.startsWith('Workspace') &&
        h.changes.some((c) => c.after?.path === 'package.json' && c.after.text.includes('cowsay')),
    )
    expect(change, 'workspace history entry for package.json').toBeTruthy()
    await act(owner, { type: 'undo', id: change!.id })
    await shell(owner, 'echo COWSAY-$(grep -c cowsay package.json)')
    await expect(terminal(owner)).toContainText('COWSAY-0', { timeout: 20_000 })

    // Removing a member closes their open shell immediately.
    const editorId = ((await (await editor.request.get('/api/me')).json()) as { user: { id: string } })
      .user.id
    await act(owner, { type: 'member', id: editorId, role: null })
    await expect(editor.getByText('Access removed').first()).toBeVisible({ timeout: 20_000 })

    // Stop the app, then delete the project: the container and its volume go away.
    await owner.getByRole('button', { name: 'Stop project' }).click()
    await expect(owner.getByText('Press Run to start the app.')).toBeVisible({ timeout: 20_000 })
    expect(container(id)).toBe('rally-ws-' + id)
  } finally {
    if (id) {
      const name = (await (await owner.request.get('/api/projects')).json()).find(
        (p: { id: string }) => p.id === id,
      )?.name
      if (name) await act(owner, { type: 'deleteProject', name })
      await expect.poll(() => container(id), { timeout: 30_000 }).toBe('')
      const volumes = execFileSync('docker', ['volume', 'ls', '-q', '--filter', 'name=rally-ws-' + id])
        .toString()
        .trim()
      expect(volumes).toBe('')
    }
    await Promise.all(contexts.map((c) => c.close()))
  }
})

test('vite workspace: npm package from the shell and hot reload through the webview', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(300_000)
  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 950 } })
  const page = await context.newPage()
  let id = ''
  const frame = () => page.frames().find((f) => f.url().includes('.preview.localhost'))!
  try {
    await signIn(page)
    await page.getByRole('button', { name: 'New project' }).click()
    await page.getByRole('textbox', { name: 'Project name' }).fill('Vite ' + randomUUID())
    await page.getByText('React + Vite').click()
    await page.getByRole('button', { name: 'Create project' }).click()
    await expect(page).toHaveURL(/\/p\//)
    id = projectId(page)
    await page.getByRole('button', { name: 'Run project' }).click()
    await expect(app(page).getByRole('heading', { name: 'Hello, Rally.' })).toBeVisible({
      timeout: 180_000,
    })

    // A component created in the editor uses a package installed from the shell.
    await act(page, {
      type: 'create',
      path: 'src/Badge.tsx',
      folder: false,
      text: 'import { Rocket } from \'lucide-react\'\n\nexport default function Badge() {\n  return <p className="badge"><Rocket size={16} /> Launched</p>\n}\n',
    })
    await shell(
      page,
      `npm install lucide-react --no-audit --no-fund && sed -i '1i import Badge from "./Badge"' src/App.tsx && sed -i 's#</h1>#</h1><Badge />#' src/App.tsx && echo PATCHED-$((3+3))`,
    )
    await expect(terminal(page)).toContainText('PATCHED-6', { timeout: 180_000 })
    await expect(app(page).locator('svg.lucide-rocket')).toBeVisible({ timeout: 60_000 })
    await expect(app(page).getByText('Launched')).toBeVisible()

    // Terminal edits reach the shared project.
    await page.locator('.side').getByText('App.tsx', { exact: true }).click()
    await expect(page.locator('.monaco .view-lines')).toContainText('Badge', { timeout: 20_000 })
    await page.locator('.side').getByText('package.json', { exact: true }).click()
    await expect(page.locator('.monaco .view-lines')).toContainText('lucide-react')

    // Editor changes reach the dev server and hot-reload the webview without a full reload.
    await frame().evaluate(() => ((window as unknown as { marker: number }).marker = 7))
    await page.locator('.side').getByText('style.css', { exact: true }).click()
    await page.locator('.monaco .view-lines').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.insertText('\nh1 { color: rgb(200, 0, 0) }\n')
    await expect(app(page).getByRole('heading', { name: 'Hello, Rally.' })).toHaveCSS(
      'color',
      'rgb(200, 0, 0)',
      { timeout: 30_000 },
    )
    expect(await frame().evaluate(() => (window as unknown as { marker?: number }).marker)).toBe(7)
  } finally {
    if (id) {
      const name = (await (await page.request.get('/api/projects')).json()).find(
        (p: { id: string }) => p.id === id,
      )?.name
      if (name) await act(page, { type: 'deleteProject', name })
      await expect.poll(() => container(id), { timeout: 30_000 }).toBe('')
    }
    await context.close()
  }
})

// Run with the API started with RUNTIME_IDLE_MINUTES=1. Takes about two to three minutes.
test('an idle workspace stops on its own while the tab stays open', async ({ browser, baseURL }) => {
  test.skip(process.env.E2E_IDLE !== '1', 'Set E2E_IDLE=1 with RUNTIME_IDLE_MINUTES=1')
  test.setTimeout(300_000)
  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 950 } })
  const page = await context.newPage()
  let id = ''
  try {
    await signIn(page)
    await page.getByRole('button', { name: 'New project' }).click()
    await page.getByRole('textbox', { name: 'Project name' }).fill('Idle ' + randomUUID())
    await page.getByText('Node.js + Express').click()
    await page.getByRole('button', { name: 'Create project' }).click()
    await expect(page).toHaveURL(/\/p\//)
    id = projectId(page)
    await page.getByRole('button', { name: 'Run project' }).click()
    await expect(app(page).getByRole('heading', { name: 'Tasks' })).toBeVisible({ timeout: 180_000 })
    const running = () =>
      execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', 'rally-ws-' + id])
        .toString()
        .trim()
    expect(running()).toBe('true')
    // No input, edits or webview requests from here. The tab, console and webview stay open.
    await expect(page.getByText(/Stopped after 1 minute without activity/)).toBeVisible({
      timeout: 200_000,
    })
    expect(running()).toBe('false')
    await expect(page.getByRole('button', { name: 'Start workspace' })).toBeVisible()
    await expect(page.getByText('Press Run to start the app.', { exact: true })).toBeVisible()
  } finally {
    if (id) {
      const name = (await (await page.request.get('/api/projects')).json()).find(
        (p: { id: string }) => p.id === id,
      )?.name
      if (name) await act(page, { type: 'deleteProject', name })
      await expect.poll(() => container(id), { timeout: 30_000 }).toBe('')
    }
    await context.close()
  }
})
