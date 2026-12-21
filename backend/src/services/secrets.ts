import { hkdfSync } from 'node:crypto'
import { ensure, Problem, type User } from '@rally/shared'
import { env, local } from '../config.ts'
import { transaction } from '../repository/database.ts'
import { secrets } from '../repository/collections.ts'
import { seal, unseal, type Secret } from '../utils/sealed.ts'

export { redact, secretList, type Secret } from '../utils/sealed.ts'

// Local development derives a stable key so the panel works without setup. Deployments set
// SECRETS_KEY, ideally from a key vault, and keep it apart from the database.
const key =
  env.SECRETS_KEY ??
  (local
    ? Buffer.from(hkdfSync('sha256', env.AZURE_OPENAI_KEY, 'code-rally', 'local project secrets', 32))
    : undefined)
const unavailable = 'Secrets are unavailable. Set SECRETS_KEY on the server.'

export async function readSecrets(project: string): Promise<Secret[]> {
  const row = await secrets.findOne({ _id: project })
  if (!row) return []
  ensure(key, unavailable, 503)
  try {
    return unseal(project, row, key)
  } catch {
    throw new Problem(
      'Saved secrets cannot be decrypted with the current key. Save new values to replace them.',
      409,
    )
  }
}
export async function writeSecrets(project: string, list: Secret[], user: User) {
  ensure(key, unavailable, 503)
  await transaction(async (session) => {
    if (!list.length) await secrets.deleteOne({ _id: project }, { session })
    else
      await secrets.replaceOne(
        { _id: project },
        { project, ...seal(project, list, key), updated: Date.now(), by: user.id },
        { session, upsert: true },
      )
  })
}
// Names only, for Rally's context. Unreadable secrets count as none.
export async function secretNames(project: string) {
  try {
    return (await readSecrets(project)).map((s) => s.name)
  } catch {
    return []
  }
}
