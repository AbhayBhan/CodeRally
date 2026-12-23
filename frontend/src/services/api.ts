// JSON requests to the Code Rally API. Errors carry the server's message and HTTP status.
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
  }
}
export async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(
    '/api/' + path,
    body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
  )
  const value = await res.json()
  if (!res.ok) throw new ApiError(value.message ?? 'Request failed', res.status)
  return value
}

export async function fetchSourceArchive(project: string) {
  const res = await fetch('/api/' + project + '/source.zip')
  if (!res.ok) {
    const error = await res.json().catch(() => null)
    throw new ApiError(error?.message ?? 'Unable to download project source', res.status)
  }
  if (res.headers.get('content-type') !== 'application/zip')
    throw Error('Unable to download project source')
  const disposition = res.headers.get('content-disposition') ?? ''
  const filename = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1]
  return { blob: await res.blob(), name: filename ? decodeURIComponent(filename) : 'project.zip' }
}
