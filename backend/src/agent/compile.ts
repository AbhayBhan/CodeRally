import { createHash } from 'node:crypto'
import { buildResult, ensure, Problem, type Source, type Diagnostic } from '@rally/shared'

// `changed` paths are compiled individually too, so unused new files are still checked.
export type Check = (sources: Source[], changed?: string[]) => Promise<Diagnostic[]>
function payload(sources: Source[]) {
  return JSON.stringify(sources.filter((f) => !f.folder).map(({ path, text }) => ({ path, text })))
}
export function fingerprint(sources: Source[]) {
  return createHash('sha256').update(payload(sources)).digest('hex')
}

// Private builds never run the shared publication path or write to GridFS.
export async function validateDraft(
  url: string,
  sources: Source[],
  signal?: AbortSignal,
  changed: string[] = [],
) {
  const timeout = AbortSignal.timeout(15000)
  try {
    const response = await fetch(url + '/compile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"files":' + payload(sources) + ',"check":' + JSON.stringify(changed) + '}',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    ensure(response.ok, 'Compiler unavailable.')
    const result = buildResult.parse(await response.json())
    return 'errors' in result ? result.errors : []
  } catch {
    signal?.throwIfAborted()
    throw new Problem('Private compilation unavailable. Retry shortly.')
  }
}
