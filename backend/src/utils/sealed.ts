import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { z } from 'zod'

// Project secrets, such as API keys, become environment variables for the app's run command and
// for shells in the workspace. They never enter project files, history, Rally's context or Rally's
// private commands. Editors can read and change them, as they can in a shell with `env`.
export type Secret = { name: string; value: string }

// Variables the workspace sets itself. Replacing them would break shells and installs.
const reserved = new Set([
  'HOME',
  'PATH',
  'USER',
  'SHELL',
  'PWD',
  'TERM',
  'LANG',
  'HOSTNAME',
  'COLORTERM',
  'FORCE_COLOR',
  'NPM_CONFIG_PREFIX',
  'RALLY',
])
export const secretList = z
  .array(
    z.strictObject({
      name: z
        .string()
        .trim()
        .regex(
          /^[A-Za-z_][A-Za-z0-9_]{0,127}$/,
          'Secret names use letters, digits and underscores, and cannot start with a digit.',
        )
        .refine((name) => !reserved.has(name) && !name.startsWith('RALLY_'), {
          message: 'That secret name is reserved by the workspace.',
        }),
      value: z.string().max(32_000, 'Secret values are limited to 32,000 characters.'),
    }),
  )
  .max(100, 'A project can have up to 100 secrets.')
  .refine((list) => new Set(list.map((s) => s.name)).size === list.length, {
    message: 'Each secret needs a unique name.',
  })

// AES-256-GCM, bound to the project, so a stored value cannot be moved to another project.
export function seal(project: string, list: Secret[], k: Buffer) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', k, iv)
  cipher.setAAD(Buffer.from(project))
  const data = Buffer.concat([cipher.update(JSON.stringify(list), 'utf8'), cipher.final()])
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  }
}
export function unseal(
  project: string,
  sealed: { iv: string; tag: string; data: string },
  k: Buffer,
): Secret[] {
  const decipher = createDecipheriv('aes-256-gcm', k, Buffer.from(sealed.iv, 'base64'))
  decipher.setAAD(Buffer.from(project))
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'))
  const text = Buffer.concat([
    decipher.update(Buffer.from(sealed.data, 'base64')),
    decipher.final(),
  ]).toString('utf8')
  return secretList.parse(JSON.parse(text))
}

// Hide secret values in text that leaves the workspace, such as console output sent to the model.
// Very short values would hide ordinary words, so they stay.
export function redact(text: string, list: Secret[]) {
  for (const s of [...list].sort((a, b) => b.value.length - a.value.length))
    if (s.value.length >= 4) text = text.split(s.value).join('[secret ' + s.name + ']')
  return text
}
