import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { Collection, type CountDocumentsOptions } from 'mongodb'
import { hashPassword } from '../../backend/src/utils/passwords.ts'

// Load the real account services with isolated settings and no external connections.
Object.assign(process.env, {
  APP_ORIGIN: 'http://localhost:5173',
  PREVIEW_ORIGIN: 'http://localhost:5174',
  COMPILER_URL: 'http://localhost:4000',
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  AZURE_OPENAI_ENDPOINT: 'https://example.invalid',
  AZURE_OPENAI_KEY: 'test',
  AZURE_OPENAI_DEPLOYMENT: 'test',
  APPLICATIONINSIGHTS_CONNECTION_STRING: '',
})
const { accounts, companies, companyInvites } =
  await import('../../backend/src/repository/collections.ts')
const { signUp, logIn } = await import('../../backend/src/services/accounts.ts')
const { acceptInvite } = await import('../../backend/src/services/company.ts')

const input = { name: 'Ana', company: 'Example', email: 'ana@example.org', password: 'test password' }
const closed = { statusCode: 403, message: /Signups are closed/ }

function setup(t: TestContext, count: number, atCommit = count) {
  t.mock.method(Collection.prototype, 'updateOne', async () => ({ matchedCount: 1 }))
  t.mock.method(accounts, 'countDocuments', async (filter: object, options: CountDocumentsOptions) => {
    assert.deepEqual(filter, {})
    return options.session ? atCommit : count
  })
  t.mock.method(accounts, 'findOne', async () => null)
  t.mock.method(companyInvites, 'findOne', async () => ({
    email: input.email,
    company: 'team',
    role: 'member',
  }))
  return {
    account: t.mock.method(accounts, 'insertOne', async () => ({})),
    company: t.mock.method(companies, 'insertOne', async () => ({})),
    consume: t.mock.method(companyInvites, 'deleteOne', async () => ({ deletedCount: 1 })),
  }
}

test('the 15th account can register a company', async (t) => {
  const writes = setup(t, 14)
  await signUp(input)
  assert.equal(writes.account.mock.callCount(), 1)
  assert.equal(writes.company.mock.callCount(), 1)
})

test('an invitation can create the 15th account', async (t) => {
  const writes = setup(t, 14)
  await acceptInvite('link', () => input)
  assert.equal(writes.account.mock.callCount(), 1)
  assert.equal(writes.company.mock.callCount(), 0)
  assert.equal(writes.consume.mock.callCount(), 1)
})

for (const [scenario, count] of [
  ['the site is full', 15],
  ['another signup takes the last place during hashing', 14],
] as const) {
  test(`direct and invited signups leave no changes when ${scenario}`, async (t) => {
    const writes = setup(t, count, 15)
    await assert.rejects(signUp(input), closed)
    await assert.rejects(
      acceptInvite('link', () => input),
      closed,
    )
    assert.equal(writes.account.mock.callCount(), 0)
    assert.equal(writes.company.mock.callCount(), 0)
    assert.equal(writes.consume.mock.callCount(), 0)
  })
}

test('existing users can log in and join a company when full', async (t) => {
  const writes = setup(t, 15)
  const password = await hashPassword(input.password)
  t.mock.method(accounts, 'findOne', async () => ({ id: 'existing', password }))
  assert.equal(await logIn(input.email, input.password), 'existing')
  assert.equal(await acceptInvite('link', () => input), 'existing')
  assert.equal(writes.account.mock.callCount(), 0)
  assert.equal(writes.consume.mock.callCount(), 1)
})
