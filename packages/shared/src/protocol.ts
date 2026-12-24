import { z } from 'zod'
import { limit } from './limits.ts'
import { id, name, path } from './validation.ts'
import { role } from './accounts.ts'
import type { Change, History, Project, Runtime } from './project.ts'
import type { Post, Progress } from './posts.ts'
import type { DailyUsage } from './models.ts'

// Messages between the browser and the server: live events and project actions.
const short = z.string().max(6000)
const encoded = z.string().max(512)
export const presence = z.object({
  file: id.optional(),
  thread: id.optional(),
  anchor: encoded.optional(),
  head: encoded.optional(),
  line: z.number().int().min(1).optional(),
  editing: z.boolean(),
  following: id.optional(),
})
export type Presence = z.infer<typeof presence> & { user: string; peer: string }
// What the running app looks like in a member's Webview: pictures of the page, its visible text and the
// errors its browser reported. played is set when the page is a game or scene that was started for the
// second picture. The page is project code, so all of it is untrusted.
export const pictureLimit = 700_000
export const view = z.object({
  pictures: z
    .array(
      z
        .string()
        .max(pictureLimit)
        .regex(/^data:image\/(?:jpeg|png);base64,/),
    )
    .max(2),
  text: z.string().max(3000),
  errors: z.array(z.string().max(1000)).max(5),
  played: z.boolean(),
  // What the page itself can prove: an uncaught error, nothing on the page, or a scene that does not draw.
  fault: z.enum(['error', 'blank', 'scene']).optional(),
  // What the picture cannot tell: the camera, lights and largest objects of a 3D scene, or the elements
  // of a page without text.
  scene: z.string().max(3000).optional(),
})
export type View = z.infer<typeof view>
export const client = z.discriminatedUnion('type', [
  z.object({ type: z.literal('presence'), value: presence }),
  z.object({ type: z.literal('edit'), file: id, update: z.string().max(2_000_000), nonce: id }),
  // The answer to a look event. Without a view, this browser has no Webview open or got no picture.
  z.object({ type: z.literal('looked'), id, view: view.optional() }),
])
export type ClientEvent = z.infer<typeof client>
export type ServerEvent =
  | {
      type: 'init'
      models: string[]
      windows?: Record<string, number>
      usage?: DailyUsage
      project: Project
      peer: string
      docs: Record<string, string>
      posts: Post[]
      history: History[]
      runtime?: Runtime
    }
  | { type: 'presence'; people: Presence[] }
  | { type: 'project'; project: Project; updates?: Record<string, string>; history?: History }
  | { type: 'ack'; nonce: string }
  | { type: 'post'; post: Post }
  | { type: 'delta'; id: string; delta: string }
  | { type: 'progress'; id: string; progress?: Progress }
  | { type: 'usage'; usage: DailyUsage }
  | { type: 'runtime'; runtime: Runtime }
  // Asks this browser for a picture of its Webview. Without an id, the picture is no longer needed.
  // game: the project draws with a 3D or game library, so its start button may be pressed.
  | { type: 'look'; id?: string; game?: boolean }
  | { type: 'error'; message: string; nonce?: string }

const resolution = z.object({
  revision: z.number().int(),
  files: z
    .array(
      z.object({
        id,
        text: z
          .string()
          .max(limit.fileBytes)
          .transform((s) => s.replace(/\r\n?/g, '\n'))
          .nullable(),
        path,
      }),
    )
    .max(limit.files),
})
export type Resolution = z.infer<typeof resolution>
export const action = z.discriminatedUnion('type', [
  z.object({ type: z.literal('rename'), name }),
  z.object({ type: z.literal('deleteProject'), name }),
  z.object({ type: z.literal('invite'), role }),
  z.object({ type: z.literal('revoke'), id }),
  z.object({ type: z.literal('member'), id, role: role.nullable() }),
  z.object({
    type: z.literal('create'),
    path,
    folder: z.boolean(),
    text: z.string().max(limit.fileBytes).optional(),
  }),
  z.object({ type: z.literal('move'), id, path }),
  z.object({ type: z.literal('delete'), id }),
  z.object({ type: z.literal('build'), run: z.boolean() }),
  z.object({ type: z.literal('runtime'), op: z.enum(['start', 'run', 'stop', 'shutdown']) }),
  // Without a name, the conversation is titled from its first message.
  z.object({ type: z.literal('thread'), name: name.optional() }),
  z.object({
    type: z.literal('send'),
    model: z.string().min(1).max(128).optional(),
    thread: id,
    revisionOf: id.optional(),
    // Continue a stopped task from its saved draft.
    continueOf: id.optional(),
    prompt: short.trim().min(1),
    mode: z.enum(['review', 'auto', 'plan', 'chat', 'comment']),
    reference: id.optional(),
    files: z.array(id).max(limit.files),
    selection: short.optional(),
    errors: short.optional(),
  }),
  z.object({ type: z.literal('remember'), text: short.trim().min(1).max(400) }),
  z.object({
    type: z.literal('memory'),
    id,
    version: z.number().int().positive(),
    text: z.string().trim().min(1).max(400).nullable(),
  }),
  z.object({ type: z.literal('suggestion'), id, accept: z.boolean() }),
  z.object({ type: z.literal('cancel'), id }),
  z.object({ type: z.literal('review'), id, apply: z.boolean(), resolution: resolution.optional() }),
  z.object({ type: z.literal('undo'), id, resolution: resolution.optional() }),
])
export type Action = z.infer<typeof action>
export type Reply = { id?: string; url?: string; conflicts?: Change[]; revision?: number }
