import test from 'node:test'
import assert from 'node:assert/strict'
import { action, isWorkspaceProject, path, validateTree, type Source } from '@rally/shared'
import { preferredPort, pushFor, textHash, workspaceChanges } from '../../backend/src/runtime/sync.ts'
import { containerSpec } from '../../backend/src/runtime/spec.ts'
import { starter } from '../../backend/src/services/starter.ts'
import { ignored, valid } from '../../runner/src/files.ts'

const file = (path: string, text: string, id = path): Source => ({ id, path, text, folder: false })
const none = () => undefined

test('workspace edits become project changes when the shared file is unchanged', () => {
  const pkg = file('package.json', '{}\n')
  const { changes, conflicts } = workspaceChanges(
    [pkg],
    {
      files: [
        {
          path: 'package.json',
          text: '{"dependencies":{"express":"^5.1.0"}}\n',
          base: textHash(pkg.text),
        },
        { path: 'package-lock.json', text: '{}\n', base: null },
      ],
      deletes: [],
    },
    none,
  )
  assert.deepEqual(conflicts, [])
  assert.equal(changes.length, 2)
  assert.equal(changes[0].before?.id, 'package.json')
  assert.equal(changes[0].after?.id, 'package.json')
  assert.equal(changes[1].before, null)
})

test('concurrent editor and terminal edits merge from the last shared version', () => {
  const base = 'a\nb\nc\n'
  const shared = file('server.js', 'A\nb\nc\n')
  const disk = 'a\nb\nC\n'
  const { changes, conflicts } = workspaceChanges(
    [shared],
    { files: [{ path: 'server.js', text: disk, base: textHash(base) }], deletes: [] },
    (p, h) => (p === 'server.js' && h === textHash(base) ? base : undefined),
  )
  assert.deepEqual(conflicts, [])
  assert.equal(changes[0].after?.text, 'A\nb\nC\n')
})

test('the editor version wins when edits overlap or the base is unknown', () => {
  const shared = file('server.js', 'editor\n')
  const report = {
    files: [{ path: 'server.js', text: 'terminal\n', base: textHash('original\n') }],
    deletes: [],
  }
  assert.deepEqual(workspaceChanges([shared], report, () => 'original\n').conflicts, ['server.js'])
  assert.deepEqual(workspaceChanges([shared], report, none).conflicts, ['server.js'])
  const deleted = { files: [], deletes: [{ path: 'server.js', base: textHash('original\n') }] }
  assert.deepEqual(workspaceChanges([shared], deleted, none).conflicts, ['server.js'])
})

test('identical text, invalid paths and folders are not committed', () => {
  const shared = [file('a.txt', 'same'), { id: 'f', path: 'src', text: '', folder: true }]
  const result = workspaceChanges(
    shared,
    {
      files: [
        { path: 'a.txt', text: 'same', base: null },
        { path: 'bad\\name', text: 'x', base: null },
        { path: 'src', text: 'x', base: null },
      ],
      deletes: [],
    },
    none,
  )
  assert.deepEqual(result.changes, [])
  assert.deepEqual(result.refresh, ['a.txt'])
  assert.deepEqual(result.invalid, ['bad\\name'])
  assert.deepEqual(result.conflicts, ['src'])
})

test('committed moves, writes and deletions become workspace writes and deletes', () => {
  const a = file('a.js', '1', 'x')
  const b = file('b.js', '2', 'y')
  const batch = pushFor([
    { before: a, after: { ...a, path: 'lib/a.js' } },
    { before: b, after: null },
    { before: null, after: { id: 'z', path: 'lib', text: '', folder: true } },
  ])
  assert.deepEqual(batch.files, [{ path: 'lib/a.js', text: '1' }])
  assert.deepEqual(batch.deletes.sort(), ['a.js', 'b.js'])
})

test('the webview uses the configured port, then the first listening port', () => {
  assert.equal(preferredPort([file('rally.json', '{"port": 5173}')], [3000, 5173]), 5173)
  assert.equal(preferredPort([file('rally.json', '{"run":"npm start"}')], [8080, 9000]), 8080)
  assert.equal(preferredPort([file('rally.json', 'not json')], []), undefined)
})

test('workspace containers drop privileges and publish the runner on loopback only', () => {
  const spec = containerSpec({
    name: 'rally-ws-p',
    image: 'img',
    token: 't'.repeat(48),
    project: 'p',
    network: 'rally-workspaces',
    host: '127.0.0.1',
    memoryMb: 1536,
    cpus: 1,
    pids: 512,
  })
  assert.deepEqual(spec.HostConfig.CapDrop, ['ALL'])
  assert.deepEqual(spec.HostConfig.SecurityOpt, ['no-new-privileges'])
  assert.equal(spec.HostConfig.PortBindings['8800/tcp'][0].HostIp, '127.0.0.1')
  assert.equal(spec.HostConfig.PidsLimit, 512)
  assert.equal(spec.HostConfig.Memory, 1536 * 1024 * 1024)
  assert.equal(spec.HostConfig.Mounts[0].Target, '/home/node')
  assert.ok(!JSON.stringify(spec).includes('docker.sock'))
  assert.ok(!('Privileged' in spec.HostConfig))
})

test('templates are valid projects and only workspace templates carry rally.json', () => {
  for (const t of ['react', 'vite', 'node'] as const) {
    const files = starter(t)
    validateTree(files)
    assert.equal(isWorkspaceProject(files), t !== 'react')
  }
  const vite = starter('vite')
  const scripts = JSON.parse(vite.find((f) => f.path === 'package.json')!.text).scripts
  assert.deepEqual([scripts.typecheck, scripts.test], ['tsc --noEmit', 'vitest run --passWithNoTests'])
  assert.ok(vite.some((f) => f.path === 'tsconfig.json'))
  const node = starter('node')
  assert.match(node.find((f) => f.path === 'package.json')!.text, /"express"/)
  assert.ok(node.some((f) => f.path === 'public' && f.folder))
  assert.equal(action.safeParse({ type: 'runtime', op: 'run' }).success, true)
  assert.equal(action.safeParse({ type: 'runtime', op: 'exec' }).success, false)
})

test('framework file names are valid paths and the runner applies the same rules', () => {
  for (const p of ['app/[id]/page.tsx', 'app/(group)/layout.tsx', 'src/~utils.ts', 'a=b,c!.txt'])
    assert.equal(path.safeParse(p).success && valid(p), true, p)
  for (const p of ['../x', 'a/../b', 'node_modules/x', '.git/config', '/abs'])
    assert.equal(valid(p), false, p)
})

test('runner sync skips dependencies, build output, secrets and logs', () => {
  for (const p of [
    'node_modules/a/index.js',
    'dist/app.js',
    '.env',
    '.env.local',
    'logs/a.log',
    'venv/x.py',
    '.next/x',
  ])
    assert.equal(ignored(p), true, p)
  for (const p of ['.env.example', 'src/env.ts', 'package-lock.json', 'build.js', 'src/dist.ts'])
    assert.equal(ignored(p), false, p)
  assert.equal(ignored('tmp/cache.json', ['tmp/']), true)
})
