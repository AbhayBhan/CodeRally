import { z } from 'zod'

export const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email('Enter a valid email address'))
export const password = z
  .string()
  .min(10, 'Use at least 10 characters for the password')
  .max(200, 'Use at most 200 characters for the password')
// A password typed to log in: only its length is checked.
export const typedPassword = z.string().max(200)
// The secret part of an invitation link, as made by utils/crypto.ts token().
export const linkKey = z.string().regex(/^[\w-]{43}$/)
