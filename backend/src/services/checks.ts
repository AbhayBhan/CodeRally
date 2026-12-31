import { isWorkspaceProject, type Diagnostic, type Source } from '@rally/shared'
import { validateDraft } from '../agent/compile.ts'
import { failures } from '../agent/test-output.ts'
import { env } from '../config.ts'
import { enabled, workspaceFor } from '../runtime/workspace.ts'
import type { Room } from './room.ts'

// The checks a project has to pass before Rally's changes reach the shared files.

// Workspace projects are checked with their own scripts in a private copy in the container:
// typecheck, test and build, whichever exist. A test script Rally adds is run too.
export function verifyCommand(sources: Source[]) {
  const manifest = sources.find((f) => f.path === 'package.json' && !f.folder)
  let scripts: Record<string, unknown> = {}
  try {
    scripts = (manifest && JSON.parse(manifest.text).scripts) || {}
  } catch {}
  const steps = [
    typeof scripts.typecheck === 'string' && 'npm run typecheck',
    typeof scripts.test === 'string' && !/no test specified/i.test(scripts.test) && 'npm test',
    typeof scripts.build === 'string' && 'npm run build',
  ].filter(Boolean)
  return steps.length ? steps.join(' && ') : undefined
}

export async function runChecks(
  r: Room,
  sources: Source[],
  command: string,
  signal?: AbortSignal,
): Promise<{ passed: boolean; errors: Diagnostic[]; output: string }> {
  const files = sources.filter((f) => !f.folder).map(({ path, text }) => ({ path, text }))
  const { exitCode, install, timedOut, output } = await workspaceFor(r).exec(files, command, 300, signal)
  const failed = (errors: Diagnostic[]) => ({ passed: false, errors, output })
  if (exitCode === 0) return { passed: true, errors: [], output }
  if (install && install.exitCode !== 0)
    return failed([{ message: 'Installing dependencies failed:\n' + install.output.slice(-3000) }])
  if (timedOut) return failed([{ message: command + ' timed out:\n' + output.slice(-1500) }])
  return failed(
    failures(
      output,
      files.map((f) => f.path),
    ),
  )
}

// Checks a proposal merged onto files that changed since Rally checked it.
export async function checkMerged(r: Room, sources: Source[], changed?: string[]) {
  if (!isWorkspaceProject(sources)) return validateDraft(env.COMPILER_URL, sources, undefined, changed)
  const command = enabled ? verifyCommand(sources) : undefined
  return command ? (await runChecks(r, sources, command)).errors : []
}
