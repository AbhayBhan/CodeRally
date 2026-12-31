import { takeStock } from './task/after-tools.ts'
import { send } from './task/call.ts'
import { chat } from './task/chat.ts'
import { finish } from './task/finish.ts'
import { readReply } from './task/reply.ts'
import { runTools } from './task/run-tools.ts'
import { chooseCall, readStage } from './task/stages.ts'
import { Task } from './task/task.ts'
import { again, inOrder, Turn, type Phase } from './task/turn.ts'
import type { Options, Result } from './task/types.ts'

export type { Spent, Step } from './task/types.ts'

// One step of a task. Each phase can end the step or the whole task, and otherwise passes it on.
const step: Phase[] = [chooseCall, send, readStage, readReply, runTools, takeStock, finish]

// Run a task to its end: an answer, a question, or changes for the team to review.
export async function runAgent(o: Options): Promise<Result> {
  const task = new Task(o)
  if (o.chat) return await chat(task)
  try {
    for (let n = 0; n < o.calls; n++) {
      o.guard()
      task.stepNumber = n + 1
      const next = await inOrder(step, task, new Turn(task, n))
      if (next && next !== again) return next
    }
    return await task.outcome.proposal('Agent call limit reached.')
  } catch (e) {
    return task.outcome.rescue(e)
  }
}
