import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { Source } from '@rally/shared'
import { plain } from '../../runner/src/text.ts'
import { redact, seal, secretList, unseal } from '../../backend/src/utils/sealed.ts'
import {
  inject,
  problemReport,
  reporterPath,
  reporterScript,
} from '../../backend/src/runtime/reporter.ts'
import { starter } from '../../backend/src/services/starter.ts'

test('console output reaches Rally as plain text', () => {
  assert.equal(
    plain('\x1b[32m\x1b[1mVITE\x1b[22m\x1b[39m ready in 120 ms\r\n'),
    'VITE ready in 120 ms\n',
  )
  // Progress bars redraw one line. Only the final text remains.
  assert.equal(plain('install 10%\rinstall 60%\rinstall 100%\r\ndone'), 'install 100%\ndone')
  assert.equal(plain('\x1bc\x1b]0;title\x07\x1b(B\x1b[mok\x1b[2K'), 'ok')
  assert.equal(plain('tab\there\x07\x00'), 'tab\there')
})

test('secrets are sealed per project and only open with the same key and project', () => {
  const key = randomBytes(32)
  const list = [{ name: 'API_KEY', value: 'sk-live-123456' }]
  const sealed = seal('project-a', list, key)
  assert.ok(!JSON.stringify(sealed).includes('sk-live'))
  assert.deepEqual(unseal('project-a', sealed, key), list)
  assert.throws(() => unseal('project-b', sealed, key))
  assert.throws(() => unseal('project-a', sealed, randomBytes(32)))
  const tampered = { ...sealed, data: Buffer.from('x' + sealed.data).toString('base64') }
  assert.throws(() => unseal('project-a', tampered, key))
  // A fresh nonce each time, so equal values do not produce equal records.
  assert.notEqual(seal('project-a', list, key).data, sealed.data)
})

test('secret names are validated', () => {
  assert.ok(
    secretList.safeParse([
      { name: 'STRIPE_KEY', value: 'x' },
      { name: '_x1', value: '' },
    ]).success,
  )
  for (const name of ['PATH', 'HOME', 'RALLY_RUNNER_TOKEN', '1KEY', 'MY-KEY', 'A B', ''])
    assert.equal(secretList.safeParse([{ name, value: 'v' }]).success, false, name)
  const duplicate = secretList.safeParse([
    { name: 'A', value: '1' },
    { name: 'A', value: '2' },
  ])
  assert.equal(duplicate.success, false)
  assert.equal(secretList.safeParse([{ name: 'A', value: 'v'.repeat(32_001) }]).success, false)
})

test('secret values are hidden in output shown to Rally', () => {
  const list = [
    { name: 'SHORT', value: 'on' },
    { name: 'TOKEN', value: 'abc123' },
    { name: 'LONG', value: 'abc123-extended' },
  ]
  assert.equal(
    redact('token abc123, long abc123-extended, flag on', list),
    'token [secret TOKEN], long [secret LONG], flag on',
  )
})

test('the reporter is the first script in app pages', () => {
  const tag = `<script src="${reporterPath}"></script>`
  assert.equal(
    inject(
      '<!doctype html><html><head lang="en"><script type="module" src="/src/main.tsx"></script></head>',
    ),
    '<!doctype html><html><head lang="en">' +
      tag +
      '<script type="module" src="/src/main.tsx"></script></head>',
  )
  assert.equal(inject('<html><body>x</body></html>'), '<html>' + tag + '<body>x</body></html>')
  assert.equal(inject('<!DOCTYPE html><p>x</p>'), '<!DOCTYPE html>' + tag + '<p>x</p>')
  assert.equal(inject('<p>x</p>'), tag + '<p>x</p>')
  // The header element of a page is not its head.
  assert.ok(inject('<html><header>x</header></html>').startsWith('<html>' + tag))
})

test('the reporter script parses and posts only to the editor origin', () => {
  const script = reporterScript('http://localhost:5173')
  assert.doesNotThrow(() => new Function(script))
  assert.ok(script.includes('"http://localhost:5173"'))
  assert.ok(!script.includes("'*'"))
})

test('browser reports are validated and truncated', () => {
  const ok = problemReport.parse({ kind: 'error', message: 'x'.repeat(5000), page: '/' })
  assert.equal(ok.message.length, 2000)
  assert.equal(problemReport.safeParse({ kind: 'alert', message: 'x' }).success, false)
  assert.equal(problemReport.safeParse({ kind: 'error', message: '' }).success, false)
})

test('the Express template has tests that npm test runs', () => {
  const files = new Map(
    starter('node')
      .filter((f: Source) => !f.folder)
      .map((f: Source) => [f.path, f.text]),
  )
  assert.equal(JSON.parse(files.get('package.json')!).scripts.test, 'node --test')
  assert.match(files.get('test/tasks.test.js')!, /from '\.\.\/app\.js'/)
  assert.match(files.get('app.js')!, /export function createApp/)
  assert.match(files.get('server.js')!, /createApp\(\)\.listen\(port/)
})
