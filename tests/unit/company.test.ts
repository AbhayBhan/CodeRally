import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Member } from '@rally/shared'
import { hashPassword, verifyPassword } from '../../backend/src/utils/passwords.ts'
import { admit, projectRole } from '../../backend/src/services/access.ts'

test('passwords are salted scrypt hashes that verify only the right password', async () => {
  const one = await hashPassword('correct horse battery')
  const two = await hashPassword('correct horse battery')
  assert.match(one, /^scrypt\$32768\$8\$1\$[\w+/=]+\$[\w+/=]+$/)
  assert.notEqual(one, two)
  assert.ok(!one.includes('correct horse'))
  assert.equal(await verifyPassword('correct horse battery', one), true)
  assert.equal(await verifyPassword('correct horse batterY', one), false)
  assert.equal(await verifyPassword('anything', undefined), false)
  assert.equal(await verifyPassword('anything', 'not-a-hash'), false)
})

test('company roles map to project roles and keep higher explicit roles', () => {
  assert.equal(projectRole('owner'), 'owner')
  assert.equal(projectRole('admin'), 'owner')
  assert.equal(projectRole('member'), 'editor')
  assert.equal(projectRole('viewer'), 'viewer')
  const creator: Member = { id: 'a', name: 'Ana', role: 'owner', color: 0 }
  const joined = admit([creator], { id: 'b', name: 'Ben' }, 'member')!
  assert.deepEqual(joined[1], { id: 'b', name: 'Ben', role: 'editor', color: 1, via: 'company' })
  // Nothing changes on a second visit with the same role.
  assert.equal(admit(joined, { id: 'b', name: 'Ben' }, 'member'), undefined)
  // Company role changes follow through.
  assert.equal(admit(joined, { id: 'b', name: 'Ben' }, 'viewer')![1].role, 'viewer')
  // The creator's explicit owner role outranks a lower company role.
  assert.equal(admit(joined, { id: 'a', name: 'Ana' }, 'member'), undefined)
  // A higher company role upgrades an explicit viewer.
  const shared: Member = { id: 'c', name: 'Cy', role: 'viewer', color: 2 }
  assert.deepEqual(admit([creator, shared], { id: 'c', name: 'Cy' }, 'admin')![1], {
    ...shared,
    role: 'owner',
    via: 'company',
  })
  // Leaving the company removes the person.
  assert.deepEqual(admit(joined, { id: 'b', name: 'Ben' }, null), [creator])
  assert.equal(admit([creator], { id: 'z', name: 'Zed' }, null), undefined)
})
