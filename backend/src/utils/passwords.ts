import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

// Passwords are stored as scrypt hashes with a random salt: scrypt$N$r$p$salt$key, base64.
// N = 2^15 costs about 32 MB and tens of milliseconds per attempt.
const cost = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
function derive(password: string, salt: Buffer, options = cost) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, 64, options, (e, key) => (e ? reject(e) : resolve(key))),
  )
}
export async function hashPassword(password: string) {
  const salt = randomBytes(16)
  const key = await derive(password, salt)
  return ['scrypt', cost.N, cost.r, cost.p, salt.toString('base64'), key.toString('base64')].join('$')
}
export async function verifyPassword(password: string, stored: string | undefined) {
  const [kind, N, r, p, salt, key] = (stored ?? '').split('$')
  // Spend the same work on unknown accounts, so timing does not reveal which emails exist.
  if (kind !== 'scrypt' || !salt || !key) {
    await derive(password, Buffer.alloc(16))
    return false
  }
  const expected = Buffer.from(key, 'base64')
  const actual = await derive(password, Buffer.from(salt, 'base64'), {
    N: Number(N),
    r: Number(r),
    p: Number(p),
    maxmem: cost.maxmem,
  })
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
