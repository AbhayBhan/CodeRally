import { ensure, Problem } from '@rally/shared'
import { installed, isBareInstall, isCheck, isServer } from '../commands.ts'
import type { Resolved } from '../packages.ts'
import type { Task } from './task.ts'
import type { CommandObservation } from './types.ts'

export const commandLabel = (text: string) => '`' + text.replace(/\s+/g, ' ').slice(0, 120) + '`'

// Commands run in a private copy of the workspace that contains this draft. Files they change
// join the draft, so Review first still decides what reaches the shared project.
export class Workspace {
  // The commands run so far and how they ended.
  readonly ran: string[] = []
  private commands = 0
  constructor(private readonly task: Task) {}
  async command(text: string): Promise<CommandObservation> {
    const { task } = this
    const { o } = task
    ensure(
      o.runCommand,
      'This instant project has no workspace for commands. Suggest starting a React + Vite project.',
    )
    ensure(
      text.trim() && text.length <= 4000,
      'Commands are limited to 4,000 characters. Change files with edit_file or write_file instead.',
    )
    const shown = commandLabel(text)
    // Some commands never help here. Answer them without running anything.
    if (isServer(text)) {
      o.activity('Skipped ' + shown + ' · servers cannot run here')
      return {
        command: text,
        note: 'Not run: it starts a server that never ends. The team runs the app with Run after your changes are applied. Checks run when you finish.',
      }
    }
    if (isBareInstall(text) && task.draft.changes.some((c) => c.after?.path === 'package.json')) {
      o.activity('Skipped ' + shown + ' · dependencies install with the checks')
      return {
        command: text,
        note: 'Not needed: the checks and the next Run install everything in package.json.',
      }
    }
    // The project's own checks report type errors that a build alone hides, and need no command.
    if (o.verifyCommand?.(task.draft.sources) && task.draft.changes.length && isCheck(text)) {
      await task.checks.compile(false)
      return {
        command: text,
        note: task.checks.errors.length
          ? 'The project checks failed. errors lists everything they found.'
          : 'typecheck, test and build all pass on the current draft. Finish if nothing is left to do.',
      }
    }
    ensure(++this.commands <= 8, 'Command limit reached for this task. Finish with the current draft.')
    o.guard()
    o.activity('Running ' + shown)
    const r = await o.runCommand(
      task.draft.sources.filter((f) => !f.folder).map(({ path, text }) => ({ path, text })),
      text,
    )
    o.guard()
    const { changed, rejected } = task.draft.applyCommand(r.files, r.deletes)
    if (r.exitCode === 0)
      for (const name of installed(text))
        await this.addTypes(name, await this.resolve(name).catch(() => {}))
    this.ran.push(shown + (r.timedOut ? ' timed out' : ' exited ' + r.exitCode))
    o.activity(
      'Ran ' +
        shown +
        ' · ' +
        (r.timedOut ? 'timed out' : r.exitCode === null ? 'not run' : 'exit ' + r.exitCode) +
        ' · ' +
        r.seconds +
        ' s' +
        (changed.length
          ? ' · changed ' +
            changed.slice(0, 4).join(', ') +
            (changed.length > 4 ? ' +' + (changed.length - 4) : '')
          : ''),
    )
    return {
      command: text,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      output: r.output.slice(-6000),
      install: r.install && { ...r.install, output: r.install.output.slice(-1500) },
      changed,
      rejected: rejected.length ? rejected : undefined,
    }
  }
  // Pin a package at its current version, with its types.
  async addPackage(name: string) {
    const found = await this.resolve(name)
    const result = this.task.draft.addPackage(name, found.version, name.startsWith('@types/'))
    return { ...result, types: await this.addTypes(name, found) }
  }
  // A package without its own types fails every type check until its types are there too.
  private async addTypes(name: string, found: Resolved | void) {
    const { task } = this
    task.o.guard()
    const manifest = task.textOf('package.json') ?? ''
    if (
      !found?.types ||
      !manifest.includes('"typescript"') ||
      manifest.includes(`"${found.types.name}"`)
    )
      return
    try {
      task.draft.addPackage(found.types.name, found.types.version, true)
      task.o.activity('Added package ' + found.types.name + ' · types for ' + name)
      return found.types.name
    } catch (e) {
      if (!(e instanceof Problem)) throw e
    }
  }
  private resolve(name: string) {
    const { o } = this.task
    ensure(
      o.resolvePackage,
      'This instant project cannot install npm packages. Suggest starting a React + Vite project, or use CSS instead.',
    )
    o.guard()
    return o.resolvePackage(name)
  }
}
