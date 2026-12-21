// Hardening for every project workspace container. Kept free of configuration imports so the
// policy can be tested and reviewed on its own.
export type Spec = {
  name: string
  image: string
  token: string
  project: string
  network: string
  host: string
  memoryMb: number
  cpus: number
  pids: number
}
export function containerSpec(s: Spec) {
  return {
    Image: s.image,
    Env: ['RALLY_RUNNER_TOKEN=' + s.token],
    Labels: { 'rally.managed': '1', 'rally.project': s.project, 'rally.token': s.token },
    ExposedPorts: { '8800/tcp': {} },
    HostConfig: {
      PortBindings: { '8800/tcp': [{ HostIp: s.host, HostPort: '' }] },
      Mounts: [{ Type: 'volume', Source: s.name, Target: '/home/node' }],
      NetworkMode: s.network,
      Memory: s.memoryMb * 1024 * 1024,
      MemorySwap: s.memoryMb * 1024 * 1024,
      NanoCpus: Math.round(s.cpus * 1e9),
      PidsLimit: s.pids,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      Init: true,
      Tmpfs: { '/tmp': 'rw,nosuid,size=512m' },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '5m', 'max-file': '1' } },
    },
  }
}
