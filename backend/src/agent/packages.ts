import { ensure, Problem } from '@rally/shared'

// A deprecated package, such as @types stubs for packages that ship their own types.
export class Deprecated extends Problem {}

// npm package names: lowercase, optional scope, no paths, URLs or version specs.
const name = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/

// Look up the current published version so the agent never guesses version numbers.
// Only the package name is sent to the public registry.
export async function latestVersion(pkg: string, signal?: AbortSignal) {
  ensure(
    pkg.length <= 214 && name.test(pkg),
    'Use a plain npm package name, such as antd or @ant-design/icons.',
  )
  let res: Response
  try {
    res = await fetch('https://registry.npmjs.org/' + pkg.replace('/', '%2F') + '/latest', {
      headers: { accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    })
  } catch {
    signal?.throwIfAborted()
    throw new Problem('The npm registry did not respond. Try again shortly.')
  }
  ensure(res.status !== 404, 'No npm package is named ' + pkg + '.')
  ensure(res.ok, 'The npm registry is unavailable. Try again shortly.')
  const info = (await res.json()) as { version?: unknown; deprecated?: unknown }
  ensure(
    typeof info.version === 'string' && /^\d+\.\d+\.\d+/.test(info.version),
    'No published version of ' + pkg + '.',
  )
  if (info.deprecated)
    throw new Deprecated(pkg + ' is deprecated: ' + String(info.deprecated).slice(0, 200))
  return info.version
}

// Add or update one dependency. package.json is rewritten with two-space indentation.
export function withDependency(manifest: string, pkg: string, version: string) {
  let data: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
  try {
    data = JSON.parse(manifest)
  } catch {
    throw new Problem('package.json is not valid JSON. Fix it before adding packages.')
  }
  ensure(
    data && typeof data === 'object' && !Array.isArray(data),
    'package.json must contain an object.',
  )
  const dependencies = { ...(data.dependencies ?? {}), [pkg]: '^' + version }
  if (data.devDependencies?.[pkg]) delete data.devDependencies[pkg]
  data.dependencies = Object.fromEntries(
    Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)),
  )
  return JSON.stringify(data, null, 2) + '\n'
}
