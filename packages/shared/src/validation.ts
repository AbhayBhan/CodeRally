import { z } from 'zod'

// Validated ids, names and project paths.
export const id = z.uuid()
export const name = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\x00-\x1f]+$/)
export const path = z
  .string()
  .max(180)
  .refine(
    (v) =>
      v
        .split('/')
        .every(
          (s) =>
            /^[\w.@+\-[\]()~,=!][\w .@+\-[\]()~,=!]*$/.test(s) &&
            !['.', '..', 'node_modules', '.git'].includes(s) &&
            s.trim() === s,
        ),
    'Use a relative path with valid names',
  )
