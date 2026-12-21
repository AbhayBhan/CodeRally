import { createHash, randomBytes } from 'node:crypto'

// A random, URL-safe secret for session cookies and invitation links.
export const token = () => randomBytes(32).toString('base64url')
// Sessions and invitations are stored by this hash, never by the secret itself.
export const hash = (s: string) => createHash('sha256').update(s).digest('hex')
