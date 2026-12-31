import { ensure, lineChanges, Problem } from '@rally/shared'
import { Deprecated } from '../packages.ts'
import { Skipped, type Tool } from '../tools.ts'
import type { Task } from './task.ts'
import { readTools, type Batch, type Next, type Turn } from './turn.ts'
import { commandLabel } from './workspace.ts'

// What the team sees for each tool.
const labels: Record<Tool['tool'], string> = {
  list_files: 'Listed project files',
  search_files: 'Searched project files',
  read_file: 'Read',
  create_file: 'Created',
  write_file: 'Replaced',
  edit_file: 'Edited',
  delete_file: 'Deleted',
  add_package: 'Added package',
  run_command: 'Ran',
  read_logs: 'Read the app console and browser errors',
  get_diff: 'Inspected draft changes',
  compile: 'Compiled',
}

// Run the tools of a step. A bad lookup does not invalidate other observations. Any batch that
// can change the draft still rolls back in full if an operation fails.
export async function runTools(task: Task, turn: Turn): Promise<Next> {
  const { tools } = turn
  const { reading } = task
  // A step that edits or runs something resets the empty-step allowance; reads do not, so a
  // model cannot alternate empty steps and reads forever.
  if (tools.some((t) => !readTools.has(t.tool))) reading.empties = 0
  if (tools.length > task.remaining) return await task.outcome.proposal('Tool limit reached.')
  const batch: Batch = (turn.batch = {
    inspection: tools.every((t) => readTools.has(t.tool)),
    checkpoint: task.draft.fork(),
    seenWhole: new Set(task.files.shownWhole),
    progress: new Set(),
    discarded: false,
    fresh: false,
    skippedEdit: false,
    wrote: false,
    did: [],
  })
  for (const t of tools) {
    await runTool(task, turn, batch, t)
    if (batch.discarded) break
  }
  // Only the team can allow it, so more tries would only cost more.
  if (reading.refused.length > 1 && !task.draft.changes.length)
    return {
      kind: 'ask',
      reply:
        '**No files changed.** The change belongs in ' +
        [...new Set(reading.refused)].map((path) => '`' + path + '`').join(', ') +
        ', which Rally may not edit for this request. Tick it under **Files Rally may edit** and send the request again.' +
        (task.help.finding ? '\n\nLikely cause: ' + task.help.finding.cause : ''),
    }
}

async function runTool(task: Task, turn: Turn, batch: Batch, t: Tool) {
  const { o, files, log, reading, checks } = task
  o.guard()
  task.remaining--
  const inContext = t.tool === 'read_file' && files.shownWhole.has(t.path)
  if (t.tool === 'read_file') reading.visit(t.path)
  if (!inContext && !['search_files', 'list_files', 'get_diff'].includes(t.tool)) batch.fresh = true
  if ('path' in t && !readTools.has(t.tool)) reading.attempted = true
  const key = JSON.stringify([task.draft.version, t])
  batch.progress.add(key)
  if (t.tool === 'compile' && !task.draft.changes.length) {
    o.activity('Nothing to check yet · no file has changed')
    batch.did.push('asked for the checks before changing anything')
    log.remember({
      tool: t.tool,
      result: { note: 'Nothing has changed yet, so there was nothing to check. Make the edits first.' },
    })
    return
  }
  if (t.tool === 'compile') {
    await checks.compile(false)
    batch.did.push('ran the checks')
    // The diagnostics field already carries errors for the checked draft.
    log.remember({ tool: t.tool, success: checks.errors.length === 0 })
    return
  }
  // A file that this message showed whole stays in view, so the next one shows it again.
  if (inContext) {
    files.inspect(t.path, true)
    log.remember({
      tool: t.tool,
      path: t.path,
      result: { unchanged: true, note: 'Its whole current text is already in this message.' },
    })
    o.activity('Reused ' + t.path)
    batch.did.push(`asked for ${t.path}, which was already shown`)
    return
  }
  try {
    const before = 'path' in t ? task.textOf(t.path) : undefined
    const { result, said } = await perform(task, batch, t)
    // Writing the text a file already has is not an edit. Say so to the team and the model.
    const unchanged = 'path' in t && !!(result as { unchanged?: boolean })?.unchanged
    if ('path' in t && t.tool !== 'read_file') {
      if (unchanged) batch.did.push(`sent ${t.path} without any change`)
      else {
        batch.wrote = true
        const after = task.textOf(t.path)
        files.follow(t.path, before, after)
        batch.did.push(changeOf(t.path, before, after))
      }
    }
    if (!said)
      o.activity(
        unchanged && 'path' in t
          ? 'No change to ' + t.path + ' · identical text'
          : (t.tool === 'write_file' || t.tool === 'create_file'
              ? before === undefined
                ? labels.create_file
                : labels.write_file
              : labels[t.tool]) + ('path' in t ? ' ' + t.path : 'name' in t ? ' ' + t.name : ''),
      )
    log.remember({
      tool: t.tool,
      path: 'path' in t ? t.path : undefined,
      command: 'command' in t ? t.command : undefined,
      query: 'query' in t ? t.query : undefined,
      ...(t.tool === 'read_file' ? { start: t.start, end: t.end } : {}),
      result,
    })
  } catch (e) {
    if (!(e instanceof Problem)) throw e
    failed(task, turn, batch, t, key, e)
  }
}

const changeOf = (path: string, before: string | undefined, after: string | undefined) => {
  if (after === undefined) return 'deleted ' + path
  if (before === undefined) return `created ${path} (${after.split('\n').length} lines)`
  const { added, removed } = lineChanges(before, after)
  return `edited ${path} (+${added.length} -${removed.length})`
}

// Do what one tool asks. said is set when the team was already told about it.
async function perform(
  task: Task,
  { did }: Batch,
  t: Tool,
): Promise<{ result: unknown; said?: boolean }> {
  const { o, workspace } = task
  if (t.tool === 'add_package')
    try {
      const result = await workspace.addPackage(t.name)
      did.push('added package ' + result.dependency)
      if (result.unchanged) o.activity('Package already up to date · ' + t.name)
      return { result, said: !!result.unchanged }
    } catch (e) {
      // Type stubs are deprecated once a package ships its own types. Skip them, keep the batch.
      if (!(e instanceof Deprecated && t.name.startsWith('@types/'))) throw e
      o.activity('Skipped package ' + t.name + ' · deprecated type stubs')
      return { result: { skipped: true, note: e.message }, said: true }
    }
  if (t.tool === 'run_command') {
    // The private copy has no git history. Answer from the draft instead of failing.
    if (/^\s*git\s+(?:diff|status)\b/.test(t.command)) {
      const changes = task.draft.run({ tool: 'get_diff' })
      o.activity('Inspected draft changes')
      return {
        result: {
          note: 'The private copy has no git history. These are your staged changes, as get_diff shows them.',
          changes,
        },
        said: true,
      }
    }
    const ran = await workspace.command(t.command)
    did.push(
      ran.note
        ? commandLabel(t.command) + ': ' + ran.note
        : `ran ${commandLabel(t.command)}, exit ${ran.timedOut ? 'after a timeout' : ran.exitCode}` +
            (ran.changed?.length ? ', changed ' + ran.changed.slice(0, 5).join(', ') : ''),
    )
    return { result: ran, said: true }
  }
  if (t.tool === 'read_file') {
    // The next message shows the lines from the draft itself, so they are always current and are
    // sent once. A short file is shown whole, and a range gets some lines around it.
    const { start, totalLines } = task.draft.run(t) as { start: number; totalLines: number }
    const end = Math.min(t.end || totalLines, totalLines)
    const all = (start <= 1 && end >= totalLines) || totalLines <= 150
    task.files.inspect(t.path, all || [[Math.max(1, start - 8), Math.min(totalLines, end + 8)]])
    did.push(`opened ${t.path}` + (all ? '' : ` ${start}-${end}`))
    return { result: { shown: all ? 'the whole file' : `lines ${start}-${end} of ${totalLines}` } }
  }
  if (t.tool === 'read_logs') {
    ensure(o.readLogs, 'This instant project has no running app. Use the errors field instead.')
    const result = await o.readLogs()
    did.push('read the app logs')
    return { result }
  }
  const result = task.draft.run(t)
  if (t.tool === 'search_files')
    did.push(`searched ${JSON.stringify(t.query)}, ${(result as unknown[]).length} matches`)
  if (t.tool === 'get_diff') did.push('looked at the staged changes')
  return { result }
}

// A tool that failed costs only itself when the rest can stand without it, and the whole batch otherwise.
function failed(task: Task, turn: Turn, batch: Batch, t: Tool, key: string, e: Problem) {
  const { o, log, checks } = task
  const label = 'path' in t ? t.tool + ' ' + t.path.slice(0, 180) : t.tool
  if (batch.inspection) {
    o.activity('Skipped ' + label + ' · ' + e.message)
    log.remember({
      ...t,
      error: e.message,
      retry: 'Use the exact paths listed. Other successful reads remain available.',
    })
    return
  }
  // An operation that could not be done on its own changes nothing, so the rest of the batch
  // stays. Only that one is sent again, with the file in view, and a finish waits for it.
  if (e instanceof Skipped && 'path' in t) {
    o.activity('Skipped ' + label + ' · ' + e.message)
    log.remember({
      tool: t.tool,
      path: t.path,
      error: e.message,
      retry:
        'Only this operation was skipped; the rest of the batch was kept. The file is in this message. Send just this change again, matching its current text exactly.',
    })
    batch.did.push(`could not change ${t.path}: ${e.message}`)
    task.files.inspect(t.path, true)
    batch.skippedEdit = true
    return
  }
  batch.failureKey = key
  task.draft = batch.checkpoint
  log.results = []
  if (!turn.fixing && checks.checked !== task.draft.version) {
    checks.checked = -1
    checks.errors = []
  } else task.calls.groupError = e.message
  o.activity('Batch discarded · ' + label + ' · ' + e.message)
  log.remember({
    tool: t.tool,
    error: e.message,
    path: 'path' in t ? t.path : undefined,
    retry: 'The whole batch was discarded. Correct the error and resubmit all its operations.',
  })
  batch.did = ['nothing was changed, because ' + label + ' failed: ' + e.message]
  batch.discarded = true
  if ('path' in t && e.message.startsWith('Read-only file')) task.reading.refused.push(t.path)
}
