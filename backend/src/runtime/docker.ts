import http from 'node:http'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { env } from '../config.ts'
import { containerSpec, type Spec } from './spec.ts'

// Minimal Docker Engine API client. Only the application holds the socket.
// Workspace containers never receive it.
export function socketPath() {
  if (env.RUNTIME_DOCKER_SOCKET) return env.RUNTIME_DOCKER_SOCKET
  const fromEnv = process.env.DOCKER_HOST?.startsWith('unix://') && process.env.DOCKER_HOST.slice(7)
  if (fromEnv) return fromEnv
  const orb = join(homedir(), '.orbstack/run/docker.sock')
  return existsSync(orb) ? orb : '/var/run/docker.sock'
}
export class DockerError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}
export function docker<T = unknown>(method: string, path: string, body?: unknown, timeout = 30000) {
  return new Promise<T>((resolve, reject) => {
    const req = http.request(
      {
        socketPath: socketPath(),
        method,
        path,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        timeout,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode ?? 500
          let value: unknown = text
          try {
            value = text ? JSON.parse(text) : undefined
          } catch {}
          if (status >= 400)
            reject(
              new DockerError(
                (value as { message?: string })?.message ?? 'Docker error ' + status,
                status,
              ),
            )
          else resolve(value as T)
        })
      },
    )
    req.on('timeout', () => req.destroy(new DockerError('Docker did not respond', 504)))
    req.on('error', (e) =>
      reject(e instanceof DockerError ? e : new DockerError('Docker unavailable: ' + e.message, 503)),
    )
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
const missing = (e: unknown) => e instanceof DockerError && e.status === 404

export type Inspect = {
  Id: string
  Image: string
  State: { Running: boolean; Status: string }
  Config: { Labels: Record<string, string> }
  NetworkSettings: { Ports: Record<string, { HostIp: string; HostPort: string }[] | null> }
}
export async function inspect(name: string) {
  try {
    return await docker<Inspect>('GET', '/containers/' + encodeURIComponent(name) + '/json')
  } catch (e) {
    if (missing(e)) return undefined
    throw e
  }
}
export async function imageId(name: string) {
  try {
    return (await docker<{ Id: string }>('GET', '/images/' + encodeURIComponent(name) + '/json')).Id
  } catch (e) {
    if (missing(e)) return undefined
    throw e
  }
}
// Containers on this network cannot reach each other. They still reach the internet for package
// registries and APIs, like a hosted development environment.
export async function ensureNetwork(name: string) {
  try {
    await docker('GET', '/networks/' + encodeURIComponent(name))
  } catch (e) {
    if (!missing(e)) throw e
    await docker('POST', '/networks/create', {
      Name: name,
      Driver: 'bridge',
      Options: { 'com.docker.network.bridge.enable_icc': 'false' },
      Labels: { 'rally.managed': '1' },
    }).catch((err) => {
      if (!(err instanceof DockerError && err.status === 409)) throw err
    })
  }
}
export async function create(s: Spec) {
  await docker('POST', '/containers/create?name=' + encodeURIComponent(s.name), containerSpec(s))
}
export const start = (name: string) =>
  docker('POST', '/containers/' + encodeURIComponent(name) + '/start').catch((e) => {
    if (!(e instanceof DockerError && e.status === 304)) throw e
  })
export const stop = (name: string) =>
  docker('POST', '/containers/' + encodeURIComponent(name) + '/stop?t=5', undefined, 20000).catch(
    (e) => {
      if (!(e instanceof DockerError && (e.status === 304 || e.status === 404))) throw e
    },
  )
export const remove = (name: string) =>
  docker('DELETE', '/containers/' + encodeURIComponent(name) + '?force=true').catch((e) => {
    if (!missing(e)) throw e
  })
export const removeVolume = (name: string) =>
  docker('DELETE', '/volumes/' + encodeURIComponent(name) + '?force=true').catch((e) => {
    if (!missing(e)) throw e
  })
export async function managed() {
  return docker<{ Names: string[]; State: string; Labels: Record<string, string> }[]>(
    'GET',
    '/containers/json?all=true&filters=' +
      encodeURIComponent(JSON.stringify({ label: ['rally.managed=1'] })),
  )
}
