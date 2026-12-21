import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { hash, ignored, read, root, stateDir, valid, walk } from './files.ts'
import { config, dependencyHash, environment } from './terminals.ts'

// Rally's commands run in a private copy of the project that contains its unapplied draft.
// The copy lives outside the synced workspace, so nothing reaches the shared project until a
// person approves the proposal. Its node_modules persist between tasks to keep installs fast.
const sandbox = join(stateDir, 'agent')
const installedFile = join(stateDir, 'agent-install.json')
const MAX_OUTPUT = 200_000
let queue: Promise<unknown> = Promise.resolve()

export type ExecInput = { files: { path: string; text: string }[]; command: string; timeout: number }
export type ExecResult = {
  exitCode: number | null
  timedOut: boolean
  output: string
  install?: { command: string; exitCode: number | null; output: string }
  files: { path: string; text: string }[]
  deletes: string[]
  seconds: number
}

// One command at a time per workspace. Each call rewrites the copy to its own draft first.
export function exec(input: ExecInput, signal: AbortSignal) {
  const result = queue.then(() => execute(input, signal))
  queue = result.catch(() => {})
  return result
}

const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r(?!\n)/g, '\n')
const tail = (s: string, n: number) => (s.length > n ? '…' + s.slice(-n) : s)

function shell(command: string, env: Record<string, string>, seconds: number, signal: AbortSignal) {
  return new Promise<{ exitCode: number | null; timedOut: boolean; output: string }>((resolve) => {
    let output = ''
    let timedOut = false
    const child = spawn('/bin/bash', ['-lc', command], {
      cwd: sandbox,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: environment({
        ...env,
        CI: '1',
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        npm_config_fund: 'false',
        npm_config_audit: 'false',
      }),
    })
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-MAX_OUTPUT)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    // Kill the whole process group, including servers or watchers the command left behind.
    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {}
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, seconds * 1000)
    const abort = () => kill()
    signal.addEventListener('abort', abort, { once: true })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      kill()
      resolve({ exitCode: code, timedOut, output: strip(output) })
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ exitCode: null, timedOut, output: e.message })
    })
  })
}

async function execute(input: ExecInput, signal: AbortSignal): Promise<ExecResult> {
  const started = Date.now()
  for (const f of input.files)
    if (!valid(f.path) || typeof f.text !== 'string') throw Error('Invalid file ' + f.path)
  await fs.mkdir(sandbox, { recursive: true })
  // Match the draft exactly: write its files and remove tracked files it does not have.
  const draft = new Map(input.files.map((f) => [f.path, f.text]))
  const { found } = await walk([], sandbox)
  for (const path of found.keys())
    if (!draft.has(path)) await fs.rm(join(sandbox, path), { force: true })
  for (const [path, text] of draft) {
    const file = join(sandbox, path)
    if ((await read(path, sandbox)) === text) continue
    await fs.mkdir(dirname(file), { recursive: true })
    await fs.rm(file, { force: true, recursive: true })
    await fs.writeFile(file, text)
  }
  const before = new Map([...draft].map(([path, text]) => [path, hash(text)]))
  const cfg = await config(sandbox)
  const timeout = Math.min(600, Math.max(5, Math.floor(input.timeout)))

  // Install when the draft's dependencies differ from what this copy last installed,
  // unless the command is itself an install.
  let install: ExecResult['install']
  const deps = await dependencyHash(sandbox)
  const installing = /^\s*(npm|pnpm|yarn|bun)\s+(i|install|ci|add|remove|rm|uninstall)\b/.test(
    input.command,
  )
  if (deps && cfg.install && !installing) {
    let installed: string | undefined
    try {
      installed = JSON.parse(await fs.readFile(installedFile, 'utf8')).hash
    } catch {}
    const modules = await fs.stat(join(sandbox, 'node_modules')).then(
      () => true,
      () => false,
    )
    if (installed !== deps || !modules) {
      const r = await shell(cfg.install, cfg.env, 300, signal)
      install = { command: cfg.install, exitCode: r.exitCode, output: tail(r.output, 3000) }
      if (r.exitCode === 0)
        await fs.writeFile(installedFile, JSON.stringify({ hash: await dependencyHash(sandbox) }))
      // A lockfile the automatic install wrote belongs to the draft only when the draft changed
      // dependencies. Otherwise the shared workspace creates the same one on its next Run.
      if (r.exitCode === 0 && deps === (await dependencyHash(root)))
        for (const path of (await walk(cfg.ignore, sandbox)).found.keys()) {
          const text = await read(path, sandbox)
          if (text !== null) before.set(path, hash(text))
        }
    }
  }
  const result =
    install && install.exitCode !== 0
      ? { exitCode: null, timedOut: false, output: 'Skipped because the dependency install failed.' }
      : await shell(input.command, cfg.env, timeout, signal)
  if (installing && result.exitCode === 0)
    await fs.writeFile(installedFile, JSON.stringify({ hash: await dependencyHash(sandbox) }))

  // Report text files the command created, changed or deleted, with the workspace sync rules.
  const after = await walk(cfg.ignore, sandbox)
  const files: ExecResult['files'] = []
  for (const path of after.found.keys()) {
    if (!valid(path)) continue
    const text = await read(path, sandbox)
    if (text !== null && before.get(path) !== hash(text)) files.push({ path, text })
  }
  const deletes = [...before.keys()].filter((p) => !after.found.has(p) && !ignored(p, cfg.ignore))
  return {
    ...result,
    output: tail(result.output, 8000),
    install,
    files: files.slice(0, 50),
    deletes,
    seconds: Math.round((Date.now() - started) / 1000),
  }
}
