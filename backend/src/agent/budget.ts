import { bytes, Problem } from '@rally/shared'

export class BudgetLimit extends Problem {}
export class OutputLimit extends Problem {
  // kept holds the parts of the reply that were complete before the cut.
  constructor(public kept?: Record<string, unknown>) {
    super('The model reached its output limit. The incomplete response was discarded.')
  }
}

// A reply that cannot be used, such as one cut off or not a valid step. Nothing in it ran.
export class BadReply extends Problem {
  constructor(
    public detail: string,
    // The parts that were complete, when some were.
    public kept?: Record<string, unknown>,
  ) {
    super("The model's replies could not be used.")
  }
}

// Log an unexpected error by its type and place in the code. Its message can quote project text.
export function logFault(e: unknown) {
  const error = e instanceof Error ? e : undefined
  const at = error?.stack?.split('\n').find((line) => /^\s+at /.test(line))
  console.warn(JSON.stringify({ event: 'ai_error', name: error?.name, at: at?.trim() }))
}

// Keep the newest observation and prefer dropping unrelated results first.
export function trimResults(results: { path?: string }[], focus: string[] = []) {
  const index = results.findIndex(
    (r, i) => i < results.length - 1 && (!r.path || !focus.includes(r.path)),
  )
  results.splice(Math.max(0, index), 1)
}

// Code and JSON average three to four bytes per token. Three keeps the estimate conservative.
export const estimateTokens = (text: string) => Math.ceil(bytes(text) / 3)

// Fit one model request within the task's remaining tokens and the per-call context limit. The estimate
// covers the serialized instructions, tools and input. Older conversation goes first, then tool
// results, then the files that matter least, which the model can still open. keepFiles refuses instead of
// dropping files, for a call that judges them and would call the absent ones missing.
export function fitRequest<T extends { body: unknown }>(
  input: string,
  make: (value: string) => T,
  available: number,
  output: number,
  contextLimit = 24_000,
  keepFiles = false,
) {
  const context = JSON.parse(input)
  for (;;) {
    const request = make(input)
    const body = JSON.stringify(request.body)
    const prompt = estimateTokens(body) + 512
    const cost = prompt + output
    if (cost <= available && cost <= contextLimit) return { request, body, cost, prompt, input }
    // Bytes to remove, at three bytes per token, so long conversations shrink in one pass.
    let over = Math.max(cost - available, prompt + output - contextLimit) * 3
    const logged = (context.recent ?? []).filter((t: { steps?: unknown }) => t.steps)
    if (context.earlier?.length) context.earlier.shift()
    // The oldest turns' working logs go first; their requests, replies and summaries stay.
    else if (logged.length)
      for (const turn of logged) {
        over -= JSON.stringify(turn.steps).length
        delete turn.steps
        if (over <= 0) break
      }
    else if (context.recent?.length > 1)
      while (context.recent.length > 1 && over > 0) over -= JSON.stringify(context.recent.shift()).length
    else if (context.changeLog?.length > 1) context.changeLog.pop()
    else if (context.results?.length > 1) trimResults(context.results, context.focus)
    else if (context.projectGuidance?.length > 1) context.projectGuidance.pop()
    else if (context.files?.length > 1 && !keepFiles) context.files.pop()
    else throw new BudgetLimit('Task token or context limit reached. Narrow the request.')
    input = JSON.stringify(context)
  }
}

// Split a request's measured input tokens across its parts, in proportion to their text.
export function contextParts(system: string, input: string, used: number) {
  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(input)
  } catch {}
  const size = (keys: string[]) =>
    keys.reduce((n, k) => n + (data[k] === undefined ? 0 : JSON.stringify(data[k]).length), 0)
  const files = size(['files', 'outline', 'paths'])
  const conversation = size([
    'request',
    'recent',
    'earlier',
    'projectGuidance',
    'changeLog',
    'retry',
    'reference',
    'resume',
    'selection',
    'errors',
  ])
  const work = size([
    'log',
    'results',
    'diagnostics',
    'staged',
    'contract',
    'plan',
    'changes',
    'revision',
    'app',
  ])
  const other = Math.max(0, input.length - files - conversation - work)
  const scale = used / Math.max(1, system.length + input.length)
  const share = (n: number) => Math.round(n * scale)
  return {
    instructions: share(system.length),
    files: share(files),
    conversation: share(conversation),
    work: share(work),
    other: share(other),
  }
}
