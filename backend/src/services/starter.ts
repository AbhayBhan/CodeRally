import { randomUUID } from 'node:crypto'
import type { Source, Template } from '@rally/shared'
export function starter(template: Template = 'react'): Source[] {
  if (template !== 'react') return toSources(template === 'vite' ? vite : node)
  const files: Record<string, string> = {
    'src/main.tsx': `import { createRoot } from 'react-dom/client'
import App from './App'
import './style.css'

createRoot(document.getElementById('root')!).render(<App />)
`,
    'src/App.tsx': `import { useState } from 'react'

export default function App() {
  const [count, setCount] = useState(0)

  return (
    <main>
      <span>01 / PLAYGROUND</span>
      <h1>Hello, Rally.</h1>
      <button onClick={() => setCount(count + 1)}>
        Clicks · {count}
      </button>
      <p>Each preview has its own count. Refresh to reset.</p>
    </main>
  )
}
`,
    'src/style.css': `body {
  margin: 0;
  background: #f5f5ed;
  color: #202721;
  font: 15px system-ui, sans-serif;
}
main {
  display: grid;
  justify-items: center;
  align-content: center;
  min-height: 100vh;
  text-align: center;
}
span { font: 12px monospace; letter-spacing: .1em }
h1 { font-size: clamp(32px, 8vw, 68px); margin: 12px 0 24px; letter-spacing: -.06em }
button {
  border: 0;
  background: #263f32;
  color: #dcffa3;
  padding: 12px 26px;
  border-radius: 30px;
  font: inherit;
  cursor: pointer;
}
p { font-size: 13px; color: #596359 }
`,
  }
  return toSources(files)
}
function toSources(files: Record<string, string>): Source[] {
  const folders = new Set<string>()
  for (const path of Object.keys(files))
    for (let i = path.indexOf('/'); i > 0; i = path.indexOf('/', i + 1)) folders.add(path.slice(0, i))
  return [
    ...[...folders].map((path) => ({ id: randomUUID(), path, folder: true, text: '' })),
    ...Object.entries(files).map(([path, text]) => ({ id: randomUUID(), path, text, folder: false })),
  ]
}

const vite: Record<string, string> = {
  'rally.json': `{
  "run": "npm run dev",
  "port": 5173
}
`,
  'package.json': `{
  "name": "vite-react-app",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "preview": "vite preview",
    "typecheck": "tsc --noEmit",
    "test": "vitest run --passWithNoTests"
  },
  "dependencies": {
    "react": "19.2.3",
    "react-dom": "19.2.3"
  },
  "devDependencies": {
    "@types/react": "^19.3.4",
    "@types/react-dom": "^19.3.0",
    "@vitejs/plugin-react": "^6.3.1",
    "typescript": "^7.1.2",
    "vite": "^8.4.4",
    "vitest": "^5.1.2"
  }
}
`,
  'tsconfig.json': `{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "isolatedModules": true,
    "allowImportingTsExtensions": true,
    "types": ["vite/client"]
  },
  "include": ["src", "vite.config.ts"]
}
`,
  'vite.config.ts': `import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The Code Rally preview reaches this server through a proxy, so accept any host name.
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, strictPort: true, allowedHosts: true },
})
`,
  'index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Vite + React + TypeScript</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,
  'src/main.tsx': `import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './style.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
`,
  'src/App.tsx': `import { useState } from 'react'

export default function App() {
  const [count, setCount] = useState(0)

  return (
    <main>
      <span>VITE + REACT</span>
      <h1>Hello, Rally.</h1>
      <button onClick={() => setCount(count + 1)}>Clicks · {count}</button>
      <p>Edit src/App.tsx and save. Install packages from the Shell tab with npm install.</p>
    </main>
  )
}
`,
  'src/style.css': `body {
  margin: 0;
  background: #f5f5ed;
  color: #202721;
  font: 15px system-ui, sans-serif;
}
main {
  display: grid;
  justify-items: center;
  align-content: center;
  min-height: 100vh;
  text-align: center;
  padding: 0 24px;
}
span { font: 12px monospace; letter-spacing: .1em }
h1 { font-size: clamp(32px, 8vw, 68px); margin: 12px 0 24px; letter-spacing: -.06em }
button {
  border: 0;
  background: #263f32;
  color: #dcffa3;
  padding: 12px 26px;
  border-radius: 30px;
  font: inherit;
  cursor: pointer;
}
p { font-size: 13px; color: #596359 }
`,
}

const node: Record<string, string> = {
  'rally.json': `{
  "run": "npm start",
  "port": 3000,
  "env": { "NODE_ENV": "development" }
}
`,
  'package.json': `{
  "name": "express-api",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node --watch server.js",
    "test": "node --test"
  },
  "dependencies": {
    "express": "^5.1.0"
  }
}
`,
  'app.js': `import express from 'express'
import { fileURLToPath } from 'node:url'

// Builds the app without starting it, so tests can run it on a free port.
// In-memory data resets when the server restarts. Connect a database for persistent storage.
export function createApp() {
  const app = express()
  app.use(express.json())
  app.use(express.static(fileURLToPath(new URL('./public', import.meta.url))))

  let nextId = 3
  const tasks = [
    { id: 1, title: 'Open the Shell tab', done: true },
    { id: 2, title: 'Add an endpoint to app.js', done: false },
  ]

  app.get('/api/tasks', (req, res) => res.json(tasks))
  app.post('/api/tasks', (req, res) => {
    const title = String(req.body?.title ?? '').trim()
    if (!title) return res.status(400).json({ error: 'Title is required' })
    const task = { id: nextId++, title, done: false }
    tasks.push(task)
    res.status(201).json(task)
  })
  app.patch('/api/tasks/:id', (req, res) => {
    const task = tasks.find((t) => t.id === Number(req.params.id))
    if (!task) return res.status(404).json({ error: 'Not found' })
    task.done = !!req.body?.done
    res.json(task)
  })
  return app
}
`,
  'server.js': `import { createApp } from './app.js'

const port = Number(process.env.PORT ?? 3000)
createApp().listen(port, '0.0.0.0', () => console.log('API listening on port ' + port))
`,
  'test/tasks.test.js': `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../app.js'

// Each test gets a fresh app on a free port. Run with npm test.
async function start(t) {
  const server = createApp().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(() => server.close())
  return 'http://127.0.0.1:' + server.address().port
}
const json = (method, body) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

test('lists the starter tasks', async (t) => {
  const url = await start(t)
  const res = await fetch(url + '/api/tasks')
  assert.equal(res.status, 200)
  assert.equal((await res.json()).length, 2)
})

test('adds a task', async (t) => {
  const url = await start(t)
  const res = await fetch(url + '/api/tasks', json('POST', { title: ' Write tests ' }))
  assert.equal(res.status, 201)
  assert.deepEqual(await res.json(), { id: 3, title: 'Write tests', done: false })
  assert.equal((await (await fetch(url + '/api/tasks')).json()).length, 3)
})

test('rejects a task without a title', async (t) => {
  const url = await start(t)
  const res = await fetch(url + '/api/tasks', json('POST', { title: '  ' }))
  assert.equal(res.status, 400)
})

test('marks a task done', async (t) => {
  const url = await start(t)
  const res = await fetch(url + '/api/tasks/2', json('PATCH', { done: true }))
  assert.equal(res.status, 200)
  assert.equal((await res.json()).done, true)
  assert.equal((await fetch(url + '/api/tasks/99', json('PATCH', { done: true }))).status, 404)
})
`,
  'public/index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Express API</title>
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <main>
      <span>NODE.JS + EXPRESS</span>
      <h1>Tasks</h1>
      <form id="add"><input name="title" placeholder="New task" required /><button>Add</button></form>
      <ul id="list"></ul>
      <p>The page calls <code>/api/tasks</code>, defined in app.js. Tests are in test/.</p>
    </main>
    <script src="/app.js"></script>
  </body>
</html>
`,
  'public/app.js': `const list = document.querySelector('#list')
const form = document.querySelector('#add')

async function load() {
  const tasks = await (await fetch('/api/tasks')).json()
  list.replaceChildren(
    ...tasks.map((task) => {
      const item = document.createElement('li')
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.checked = task.done
      box.onchange = async () => {
        await fetch('/api/tasks/' + task.id, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ done: box.checked }),
        })
      }
      const label = document.createElement('label')
      label.append(box, ' ', task.title)
      item.append(label)
      return item
    }),
  )
}
form.onsubmit = async (e) => {
  e.preventDefault()
  const title = new FormData(form).get('title')
  await fetch('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title }),
  })
  form.reset()
  load()
}
load()
`,
  'public/style.css': `body { margin: 0; background: #f5f5ed; color: #202721; font: 15px system-ui, sans-serif }
main { max-width: 520px; margin: 0 auto; padding: 48px 24px }
span { font: 12px monospace; letter-spacing: .1em }
h1 { font-size: 44px; margin: 8px 0 20px; letter-spacing: -.04em }
form { display: flex; gap: 8px }
input[name=title] { flex: 1; padding: 10px 14px; border: 1px solid #c9cfc1; border-radius: 20px; font: inherit }
button { border: 0; background: #263f32; color: #dcffa3; padding: 10px 20px; border-radius: 20px; font: inherit; cursor: pointer }
ul { list-style: none; padding: 0 }
li { padding: 10px 0; border-bottom: 1px solid #e2e6dc }
p { font-size: 13px; color: #596359 }
`,
}
