import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ModelQueue } from '../../backend/src/agent/model-queue.ts'
import { BudgetLimit } from '../../backend/src/agent/budget.ts'

function task(controller = new AbortController()) {
  return { signal: controller.signal, deadline: Date.now() + 180000, activity(_text: string) {} }
}

test('one deployment waits for the whole stream and pauses before serving chats in order', async () => {
  const queue = new ModelQueue(40)
  const order: string[] = []
  let end = 0
  let release!: () => void
  const stream = new Promise<void>((resolve) => {
    release = resolve
  })
  const first = queue.run(task(), async () => {
    order.push('first')
    await stream
    end = Date.now()
  })
  const second = queue.run(task(), async () => {
    assert.ok(Date.now() - end >= 39)
    order.push('second')
  })
  const third = queue.run(task(), async () => order.push('third'))
  await new ModelQueue(40).run(task(), async () => order.push('other deployment'))
  assert.deepEqual(order, ['first', 'other deployment'])
  release()
  await Promise.all([first, second, third])
  assert.deepEqual(order, ['first', 'other deployment', 'second', 'third'])
})

test('cancelling a queued chat removes it immediately and a failed stream releases its slot', async () => {
  const queue = new ModelQueue(0)
  const controller = new AbortController()
  let fail!: (err: Error) => void
  const first = queue.run(
    task(),
    () =>
      new Promise((_, reject) => {
        fail = reject
      }),
  )
  const cancelled = queue.run(task(controller), async () => assert.fail('cancelled chat ran'))
  const next = queue.run(task(), async () => 'ok')
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  fail(new Error('stream interrupted'))
  await assert.rejects(first, /stream interrupted/)
  assert.equal(await next, 'ok')
})

test('a longer provider cooldown survives failure and cancellation and blocks requests past the deadline', async () => {
  const queue = new ModelQueue(5)
  await assert.rejects(
    queue.run(task(), async () => {
      queue.cooldown(60000)
      throw new BudgetLimit('Model quota reached')
    }),
    BudgetLimit,
  )
  const controller = new AbortController()
  const waiting = queue.run(task(controller), async () => assert.fail('cooldown ignored'))
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await assert.rejects(
    queue.run({ ...task(), deadline: Date.now() + 10000 }, async () =>
      assert.fail('request sent too early'),
    ),
    /cooldown exceeds/,
  )
})

test('a model serves a few requests at once, and a rate limit on one holds back the others', async () => {
  const queue = new ModelQueue(0, 2)
  let live = 0
  let most = 0
  const order: number[] = []
  const work = (n: number) =>
    queue.run(task(), async () => {
      most = Math.max(most, ++live)
      order.push(n)
      await new Promise((resolve) => setTimeout(resolve, 5))
      live--
    })
  await Promise.all([1, 2, 3, 4, 5].map(work))
  assert.equal(most, 2)
  assert.deepEqual(order, [1, 2, 3, 4, 5])
  // Every slot is free again, also after a failure.
  await assert.rejects(queue.run(task(), () => Promise.reject(new Error('dropped'))))
  most = 0
  await Promise.all([6, 7].map(work))
  assert.equal(most, 2)

  const started = Date.now()
  await queue.run(task(), async () => queue.cooldown(30))
  // Both wait. The first is then told to wait again, which the second respects.
  const at: number[] = []
  const next = async () => {
    at.push(Date.now() - started)
    queue.cooldown(30)
  }
  await Promise.all([queue.run(task(), next), queue.run(task(), next)])
  assert.ok(at[0] >= 29 && at[1] >= at[0] + 29, at.join())
})
