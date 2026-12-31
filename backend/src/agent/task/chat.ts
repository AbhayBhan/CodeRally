import { ensure } from '@rally/shared'
import { stageSchema } from '../build-plan.ts'
import { brokenReply } from '../replies.ts'
import { viewOf } from '../view.ts'
import { readingFiles } from './open-files.ts'
import type { Task } from './task.ts'
import type { Result } from './types.ts'

// Chat is a normal conversation: one model call with no tools, no draft and no checks.
export async function chat(task: Task): Promise<Result> {
  const { o, draft } = task
  o.guard()
  const response = await o.call(
    JSON.stringify({
      ...viewOf(draft.sources, {
        open: new Map(),
        focus: task.focus,
        request: o.context.request,
        budget: task.fileRoom(readingFiles),
      }),
      earlier: o.context.earlier,
      recent: o.context.recent,
      ...o.context,
      paths: draft.paths,
    }),
    {
      final: false,
      stage: { type: 'chat' },
      used: (tokens) => task.log.record({ stage: 'chat', tokens }),
    },
  )
  o.guard()
  const parsed = stageSchema({ type: 'chat' }).safeParse(response)
  ensure(
    parsed.success &&
      'message' in parsed.data &&
      parsed.data.message.trim() &&
      !brokenReply(parsed.data.message),
    'The model returned an empty answer. Try again.',
  )
  return {
    kind: 'answer',
    reply: parsed.data.message.trim(),
    suggestion: parsed.data.suggestion.trim() || undefined,
  }
}
