import { z } from 'zod'
import { limit } from './limits.ts'
import { path } from './validation.ts'
import type { Member, User } from './accounts.ts'

// A project: its files, history, conversations, build and workspace state.
export type Item = { id: string; path: string; folder: boolean }
export type Source = Item & { text: string }
export type Change = { before: Source | null; after: Source | null }
export type History = {
  id: string
  at: number
  actor: User
  reviewer?: User
  thread?: string
  label: string
  changes: Change[]
  revision: number
  undoOf?: string
}
// auto: the title is still the default; the first message names the conversation.
export type Thread = { id: string; title: string; auto?: boolean }
// A project with this file runs in its workspace container. Others use the instant bundle preview.
export const configFile = 'rally.json'
export const templates = ['react', 'vite', 'node'] as const
export type Template = (typeof templates)[number]
export const isWorkspaceProject = (items: { path: string; folder: boolean }[]) =>
  items.some((i) => i.path === configFile && !i.folder)
export type Runtime = {
  state: 'off' | 'starting' | 'ready' | 'failed'
  running: boolean
  phase?: 'install' | 'run'
  command?: string
  exit?: number | null
  ports: number[]
  port?: number
  message?: string
}
export const diagnostic = z.object({
  message: z.string().max(2000),
  path: z.string().max(256).optional(),
  line: z.number().int().optional(),
  column: z.number().int().optional(),
})
export type Diagnostic = z.infer<typeof diagnostic>
export const artifact = z.object({ js: z.string().max(limit.bundle), css: z.string().max(limit.bundle) })
export type Artifact = z.infer<typeof artifact>
export const buildResult = z.union([artifact, z.object({ errors: z.array(diagnostic).max(30) })])
export const snapshot = z
  .array(z.object({ path, text: z.string().max(limit.fileBytes) }))
  .max(limit.files)
export type Build = {
  state: 'building' | 'ready' | 'failed' | 'stopped'
  id?: string
  revision?: number
  errors: Diagnostic[]
}
export type ProjectMemory = {
  id: string
  text: string
  author: User
  at: number
  source?: string
  sourcePrompt?: string
  version: number
  previous?: { text: string; author: User; at: number }[]
}
export type Project = {
  // The company that owns the project. Every member of it can open the project.
  company?: string
  memories?: ProjectMemory[]
  id: string
  name: string
  updated: number
  revision: number
  members: Member[]
  items: Item[]
  threads: Thread[]
  build: Build
}
