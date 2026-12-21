import test from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../../compiler/src/compile.ts'
import { starter } from '../../backend/src/services/starter.ts'
import { entry } from '@rally/shared'

test('starter bundles TypeScript, JSX, pinned React and CSS', async () => {
  const result = await compile(starter().filter((f) => !f.folder))
  assert.ok('js' in result)
  assert.match(result.js, /Hello, Rally/)
  assert.match(result.css, /min-height/)
})
test('unsupported dependencies produce a navigable diagnostic', async () => {
  const result = await compile([{ path: entry, text: "import 'unknown-package'" }])
  assert.ok('errors' in result)
  assert.equal(result.errors[0].path, entry)
  assert.equal(result.errors[0].line, 1)
  assert.match(result.errors[0].message, /Cannot import/)
})
test('an absent entry does not silently produce an empty build', async () => {
  const result = await compile([])
  assert.ok('errors' in result)
  assert.match(result.errors[0].message, /main.tsx/)
})

test('draft checks compile changed files that nothing imports yet', async () => {
  const files = [
    ...starter().filter((f) => !f.folder),
    {
      path: 'src/components/Topbar.tsx',
      text: "import { Layout } from 'antd'\nexport default () => <Layout />\n",
    },
  ]
  assert.ok(
    !('errors' in (await compile(files))),
    'the preview build only follows imports from the entry',
  )
  const result = await compile(files, ['src/components/Topbar.tsx'])
  assert.ok('errors' in result)
  assert.match(result.errors[0].message, /Cannot import antd/)
  assert.equal(result.errors[0].path, 'src/components/Topbar.tsx')
})
