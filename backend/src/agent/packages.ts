import { ensure, Problem } from '@rally/shared'

// A deprecated package, such as @types stubs for packages that ship their own types.
export class Deprecated extends Problem {}

// npm package names: lowercase, optional scope, no paths, URLs or version specs.
const name = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/

// A published version, and the separate package that holds its types when it ships none itself.
// Facts about current versions that models often get wrong, because their training holds older ones.
const notes: Record<string, string> = {
  three:
    'Use the types of three itself, such as Vector3, Color, Scene and PerspectiveCamera, and never declare your own with those names. Use renderer.outputColorSpace = SRGBColorSpace; outputEncoding and sRGBEncoding are gone. mesh.material has a general type, so keep your own typed reference to a material you change later. A model faces +Z when it uses lookAt, but a camera looks along -Z. An InstancedMesh needs setMatrixAt for every instance, then instanceMatrix.needsUpdate = true. Give the main meshes a name, such as road or car body. Add renderer.domElement to the page. Triangles are visible only from the side where their corners run counterclockwise, so give surfaces you build by hand, such as a road, side: DoubleSide. A function that is given the scene declares it as Scene, which is not a Group. To turn or place a part, set position and rotation of its mesh; a Matrix4 has no rotate methods, so for instances use a dummy Object3D and its updateMatrix(). Keep typed references to parts instead of finding them in children. Only one or two lights may cast shadows, and at most about eight lights in all: with more, every material fails and the screen stays blank, so street lamps are emissive meshes. AmbientLight or HemisphereLight plus a DirectionalLight need an intensity of 1 to 3.',
}
export function packageNotes(manifest: string | undefined) {
  try {
    const { dependencies = {} } = JSON.parse(manifest ?? '{}') as { dependencies?: object }
    const known = Object.keys(dependencies).filter((name) => Object.hasOwn(notes, name))
    return known.length ? known.map((name) => name + ': ' + notes[name]) : undefined
  } catch {
    return undefined
  }
}

export type Resolved = { version: string; types?: { name: string; version: string } }
type Manifest = {
  version?: unknown
  deprecated?: unknown
  types?: unknown
  typings?: unknown
  exports?: unknown
}

async function manifest(pkg: string, signal?: AbortSignal) {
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
  return (await res.json()) as Manifest
}
const published = (info: Manifest) =>
  typeof info.version === 'string' && /^\d+\.\d+\.\d+/.test(info.version) ? info.version : undefined
const typed = (info: Manifest) =>
  !!info.types || !!info.typings || /"types(?:@[^"]*)?":/.test(JSON.stringify(info.exports ?? null))
export const typesOf = (pkg: string) =>
  '@types/' + (pkg.startsWith('@') ? pkg.slice(1).replace('/', '__') : pkg)

// Look up the current published version so the agent never guesses version numbers, and whether its
// types come in a package of their own. Only the package name is sent to the public registry.
export async function resolvePackage(pkg: string, signal?: AbortSignal): Promise<Resolved> {
  ensure(
    pkg.length <= 214 && name.test(pkg),
    'Use a plain npm package name, such as antd or @ant-design/icons.',
  )
  const info = await manifest(pkg, signal)
  const version = published(info)
  ensure(version, 'No published version of ' + pkg + '.')
  if (info.deprecated)
    throw new Deprecated(pkg + ' is deprecated: ' + String(info.deprecated).slice(0, 200))
  if (pkg.startsWith('@types/') || typed(info)) return { version }
  // Without its types, every use of the package is a type error. Most packages with none are fine.
  const types = await manifest(typesOf(pkg), signal).catch(() => {
    signal?.throwIfAborted()
    return undefined
  })
  const found = types && !types.deprecated ? published(types) : undefined
  return { version, ...(found ? { types: { name: typesOf(pkg), version: found } } : {}) }
}

// Add or update one dependency. package.json is rewritten with two-space indentation.
export function withDependency(manifest: string, pkg: string, version: string, dev = false) {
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
  const [into, from] = dev
    ? (['devDependencies', 'dependencies'] as const)
    : (['dependencies', 'devDependencies'] as const)
  // A package the app already uses stays where it is.
  if (dev && data.dependencies?.[pkg]) return withDependency(manifest, pkg, version)
  if (data[from]?.[pkg]) delete data[from][pkg]
  data[into] = Object.fromEntries(
    Object.entries({ ...data[into], [pkg]: '^' + version }).sort(([a], [b]) => a.localeCompare(b)),
  )
  return JSON.stringify(data, null, 2) + '\n'
}
