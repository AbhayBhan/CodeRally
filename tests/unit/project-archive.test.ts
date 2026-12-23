import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { strFromU8, unzipSync } from 'fflate'
import { sourceZip, sourceZipName } from '@rally/shared/archive'
import type { Project, Source } from '@rally/shared'
import { hash } from '../../backend/src/utils/crypto.ts'
import { stage } from '../../backend/src/utils/documents.ts'

Object.assign(process.env, {
  APP_ORIGIN: 'http://localhost:5173',
  PREVIEW_ORIGIN: 'http://localhost:5174',
  COMPILER_URL: 'http://localhost:4000',
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  AZURE_OPENAI_ENDPOINT: 'https://example.invalid',
  AZURE_OPENAI_KEY: 'test',
  AZURE_OPENAI_DEPLOYMENT: 'test',
  APPLICATIONINSIGHTS_CONNECTION_STRING: '',
  RUNTIME_PROVIDER: 'none',
})
const { accounts, documents, projects, sessions } =
  await import('../../backend/src/repository/collections.ts')
const { createServer } = await import('../../backend/src/server.ts')

test('project viewers can download the saved source tree and other users cannot', async (t) => {
  const viewer = { id: randomUUID(), name: 'June' }
  const outsider = { id: randomUUID(), name: 'Dana' }
  const userBySession = new Map([
    [hash('viewer'), viewer.id],
    [hash('outsider'), outsider.id],
  ])
  const files: Source[] = [
    { id: 'src', path: 'src', folder: true, text: '' },
    { id: 'app', path: 'src/app.ts', folder: false, text: 'export const greeting = "こんにちは 👋"\n' },
    { id: 'empty', path: 'src/empty', folder: true, text: '' },
    { id: 'env', path: '.env.example', folder: false, text: '' },
    { id: 'lock', path: 'package-lock.json', folder: false, text: '{}\n' },
    { id: 'proto', path: '__proto__', folder: false, text: 'A regular file\n' },
  ]
  const project: Project = {
    id: randomUUID(),
    name: 'Café / notes',
    updated: Date.now(),
    revision: 1,
    items: files.map(({ text, ...item }) => item),
    members: [{ ...viewer, color: 0, role: 'viewer' }],
    threads: [],
    build: { state: 'stopped', errors: [] },
  }
  t.mock.method(sessions, 'findOne', async ({ _id }: { _id: string }) => {
    const user = userBySession.get(_id)
    return user ? { user } : null
  })
  t.mock.method(accounts, 'findOne', async ({ id }: { id: string }) =>
    [viewer, outsider].find((user) => user.id === id),
  )
  t.mock.method(projects, 'findOne', async () => ({ data: project, seq: 1 }))
  t.mock.method(documents, 'find', () =>
    files
      .filter((f) => !f.folder)
      .map((f) => {
        const previous = stage(undefined, '')
        const next = stage(previous, f.text)
        return { _id: f.id, snapshot: previous.snapshot, patches: [next.delta] }
      }),
  )

  const app = await createServer()
  t.after(() => app.close())
  const url = '/api/' + project.id + '/source.zip'
  assert.equal((await app.inject({ url })).statusCode, 401)
  assert.equal((await app.inject({ url, cookies: { session: 'outsider' } })).statusCode, 403)
  const response = await app.inject({ url, cookies: { session: 'viewer' } })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['content-type'], 'application/zip')
  assert.equal(response.headers['cache-control'], 'private, no-store')
  assert.match(
    String(response.headers['content-disposition']),
    /filename\*=UTF-8''Caf%C3%A9%20-%20notes\.zip$/,
  )

  const entries = unzipSync(response.rawPayload)
  assert.deepEqual(Object.keys(entries).sort(), files.map((f) => f.path + (f.folder ? '/' : '')).sort())
  for (const f of files) assert.equal(strFromU8(entries[f.path + (f.folder ? '/' : '')]), f.text)
})

test('empty projects produce valid ZIPs and archive paths stay relative', () => {
  assert.deepEqual(Object.keys(unzipSync(sourceZip([]))), [])
  assert.throws(() => sourceZip([{ id: 'file', path: '../file', folder: false, text: '' }]))
  assert.equal(sourceZipName(' ... '), 'project.zip')
  assert.equal(sourceZipName('CON'), '_CON.zip')
})
