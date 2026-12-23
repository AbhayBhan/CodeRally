// Vite selects this adapter only when serving the local demo: a fake API with sample data.
import { sample, shell, unavailable, user } from './data.ts'
export { ApiError, fetchSourceArchive } from '../services/api.ts'

export async function api<T>(path: string): Promise<T> {
  if (path === 'me') return { user, shell } as T
  if (path === 'projects') return [sample] as T
  if (path.endsWith('/invites')) return [] as T
  throw Error(unavailable)
}
