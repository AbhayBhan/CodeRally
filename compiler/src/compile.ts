import { build, type BuildOptions, type Loader, type Plugin, type BuildFailure } from 'esbuild'
import { posix } from 'node:path'
import { createRequire } from 'node:module'
import {
  bytes,
  entry,
  limit,
  packages,
  validateTree,
  type Artifact,
  type Diagnostic,
} from '@rally/shared'
const require = createRequire(import.meta.url)
const loaders: Record<string, Loader> = {
  '.tsx': 'tsx',
  '.ts': 'ts',
  '.js': 'jsx',
  '.jsx': 'jsx',
  '.css': 'css',
  '.json': 'json',
  '.svg': 'dataurl',
  '.txt': 'text',
}
// `check` lists changed source files to compile on their own as well, so a file that nothing
// imports yet cannot hide broken imports from a draft check. Their output is discarded.
export async function compile(
  files: { path: string; text: string }[],
  check: string[] = [],
): Promise<Artifact | { errors: Diagnostic[] }> {
  validateTree(files.map((file, i) => ({ ...file, id: String(i), folder: false })))
  const tree = new Map(files.map((f) => [f.path, f.text]))
  const virtual: Plugin = {
    name: 'rally',
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace === 'file' && args.kind !== 'entry-point') return
        if (args.kind === 'entry-point')
          return tree.has(args.path)
            ? { path: args.path, namespace: 'project' }
            : { errors: [{ text: 'Create ' + entry + ' to start the preview.' }] }
        if (packages.includes(args.path)) return { path: require.resolve(args.path), namespace: 'file' }
        if (args.path.startsWith('.') || args.kind === 'url-token' || args.kind === 'import-rule') {
          const base = posix.join(posix.dirname(args.importer), args.path)
          const found = [
            '',
            ...Object.keys(loaders),
            ...['.tsx', '.ts', '.jsx', '.js'].map((s) => '/index' + s),
          ]
            .map((s) => base + s)
            .find((s) => tree.has(s))
          if (found && Object.hasOwn(loaders, posix.extname(found)))
            return { path: found, namespace: 'project' }
        }
        return {
          errors: [
            {
              text:
                'Cannot import ' + args.path + '. Use a relative file or ' + packages.join(', ') + '.',
            },
          ],
        }
      })
      b.onLoad({ filter: /.*/, namespace: 'project' }, (args) => ({
        contents: tree.get(args.path),
        loader: loaders[posix.extname(args.path)],
      }))
    },
  }
  const options = {
    plugins: [virtual],
    bundle: true,
    write: false,
    outdir: 'out',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
    legalComments: 'none',
  } satisfies BuildOptions
  const extra = [...new Set(check)].filter(
    (p) => p !== entry && tree.has(p) && /\.(tsx?|jsx?|css)$/.test(p),
  )
  try {
    if (extra.length) await build({ ...options, entryPoints: extra.slice(0, 40) })
    const result = await build({ ...options, entryPoints: [entry] })
    const js = result.outputFiles.find((f) => f.path.endsWith('.js'))?.text ?? ''
    const css = result.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? ''
    if (bytes(JSON.stringify({ js, css })) > limit.bundle)
      return { errors: [{ message: 'Reduce the compiled bundle below 5 MB.' }] }
    return { js, css }
  } catch (e) {
    const messages = (e as BuildFailure).errors
    if (!messages?.length) throw e
    return {
      errors: messages.slice(0, 30).map(({ text, location }) => ({
        message: text.slice(0, 2000),
        path: location?.file.replace(/^project:/, '').slice(0, 256),
        line: location?.line,
        column: location ? location.column + 1 : undefined,
      })),
    }
  }
}
