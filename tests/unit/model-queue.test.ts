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

test('small requests can share a minute and capacity returns as each request expires', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  const queue = new ModelQueue(0, 18_000)
  const times: number[] = []
  const submit = (tokens: number) =>
    queue.run({ ...task(), tokens }, async (markSent) => {
      markSent()
      times.push(Date.now())
    })

  await assert.rejects(submit(18_001), BudgetLimit)
  await submit(7_000)
  t.mock.timers.tick(15_000)
  await submit(3_000)
  await submit(8_000)
  const waiting = submit(7_000)
  t.mock.timers.tick(44_999)
  assert.deepEqual(times, [0, 15_000, 15_000])
  t.mock.timers.tick(1)
  await waiting
  assert.deepEqual(times, [0, 15_000, 15_000, 60_000])
})
