// What a shell command Rally wants to run is for, so the server can answer the common ones without
// running them or paying for another step.

// Parts that only move or trim output, which the server does itself.
const trimmed = (command: string) =>
  command
    .trim()
    .replace(/^cd\s+\S+\s*&&\s*/, '')
    .replace(/\s*(?:2>&1\s*)?(?:\|\s*(?:head|tail)(?:\s+-n)?\s*-?\d*\s*)?$/, '')
    .trim()
const every = (command: string, pattern: RegExp) => {
  const parts = trimmed(command)
    .split(/\s*(?:&&|;)\s*/)
    .filter(Boolean)
  return parts.length > 0 && parts.every((part) => pattern.test(trimmed(part)))
}

const check =
  /^(?:(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:build|test|typecheck|type-check|tsc)|npx\s+(?:tsc|vite\s+build)|npm\s+exec\s+tsc|tsc|vite\s+build)(?:\s+(?:--?(?:noEmit|noemit|b|p|run|silent|s|if-present)|\.|tsconfig\.json))*$/
// The project's own checks. The server runs all of them on the draft at once, type errors included,
// which a Vite build alone does not report.
export const isCheck = (command: string) => every(command, check)

const server =
  /(?:^|&&|;)\s*(?:npx\s+)?(?:(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:dev|start|serve|preview)\b|vite(?:\s+(?:dev|serve|preview)\b|\s+--(?:host|port)\b|\s*$)|(?:next|astro|nuxt)\s+(?:dev|start)\b|nodemon\b|http-server\b|serve\b)/
// Commands that start a server and never end.
export const isServer = (command: string) => server.test(trimmed(command))

// An install that names no package. Checks and the next Run install what package.json lists.
export const isBareInstall = (command: string) =>
  every(
    command,
    /^(?:npm\s+(?:install|i|ci)|pnpm\s+(?:install|i)|yarn(?:\s+install)?)(?:\s+--?[\w-]+)*$/,
  )

// The packages a command such as `npm install three` adds, without their versions.
export function installed(command: string) {
  return trimmed(command)
    .split(/\s*(?:&&|;)\s*/)
    .flatMap((part) => {
      const added = /^(?:npm\s+(?:install|i|add)|pnpm\s+add|yarn\s+add)\s+(.+)$/.exec(part.trim())
      return added
        ? added[1].split(/\s+/).filter((name) => /^(?:@[\w.-]+\/)?[\w.-]+(?:@[^/]*)?$/.test(name))
        : []
    })
    .filter((name) => !name.startsWith('-'))
    .map((name) => name.replace(/(?<=.)@[^/]*$/, ''))
}
