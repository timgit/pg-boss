import { describe, it, expect } from 'vitest'
import { ctx, createTestQueue, getBoss, insertQueueStatsHistory, makeContext } from './helpers'
import { isDeadLetterQueue } from '~/lib/queries.server'
import { action, loader } from '~/routes/queues.$name'
import { loader as metricsLoader } from '~/routes/queues.$name.metrics'

async function loadQueue (name: string) {
  return loader({
    params: { name },
    context: makeContext(ctx),
    request: new Request(`http://localhost/queues/${name}`),
  } as Parameters<typeof loader>[0])
}

async function loadMetrics (name: string) {
  return metricsLoader({
    params: { name },
    context: makeContext(ctx),
    request: new Request(`http://localhost/queues/${name}/metrics`),
  })
}

async function post (name: string, intent: string) {
  const body = new FormData()
  body.set('intent', intent)
  return action({
    params: { name },
    context: makeContext(ctx),
    request: new Request(`http://localhost/queues/${name}`, { method: 'POST', body }),
  } as Parameters<typeof action>[0])
}

describe('isDeadLetterQueue', () => {
  it('reports a queue another queue dead-letters into', async () => {
    await createTestQueue('test-dlq')
    await createTestQueue('test-queue', { deadLetter: 'test-dlq' })

    expect(await isDeadLetterQueue(ctx.connectionString, ctx.schema, 'test-dlq')).toBe(true)
    expect(await isDeadLetterQueue(ctx.connectionString, ctx.schema, 'test-queue')).toBe(false)
  })
})

describe('queue page loader', () => {
  // What the header's overlay slot is told, so it can offer an action on a dead letter queue.
  it('says whether the queue is a dead letter queue', async () => {
    await createTestQueue('test-dlq')
    await createTestQueue('test-queue', { deadLetter: 'test-dlq' })

    expect((await loadQueue('test-dlq')).isDeadLetter).toBe(true)
    expect((await loadQueue('test-queue')).isDeadLetter).toBe(false)
  })
})

describe('queue page loader, backlog', () => {
  // The backlog chart's hour, and nothing from before it.
  it('reads the last hour of the queue\'s stats', async () => {
    await createTestQueue('test-queue')
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000)
    await insertQueueStatsHistory(ctx.schema, 'test-queue', [
      { capturedOn: ago(90), readyCount: 1 },
      { capturedOn: ago(30), readyCount: 4 },
      { capturedOn: ago(5), readyCount: 9 },
    ])

    const { backlog } = await loadQueue('test-queue')

    expect(backlog.history.map((p) => p.readyCount)).toEqual([4, 9])
    expect(backlog.until).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) - 5)
  })
})

describe('queue metrics loader', () => {
  it('says whether the queue is paused', async () => {
    await createTestQueue('test-queue')
    expect((await loadMetrics('test-queue')).paused).toBe(false)

    await getBoss().pauseQueue('test-queue')
    expect((await loadMetrics('test-queue')).paused).toBe(true)
  })
})

describe('pausing and resuming a queue', () => {
  it('pauses the queue, and resumes it', async () => {
    await createTestQueue('test-queue')

    expect(await post('test-queue', 'pause')).toEqual({ ok: true })
    expect((await getBoss().getQueue('test-queue'))?.paused).toBe(true)

    expect(await post('test-queue', 'resume')).toEqual({ ok: true })
    expect((await getBoss().getQueue('test-queue'))?.paused).toBe(false)
  })

  it('says why when the queue doesn\'t exist', async () => {
    expect(await post('no-such-queue', 'pause')).toEqual({ error: 'Failed to pause the queue: Queue no-such-queue does not exist' })
  })

  it('refuses any other intent', async () => {
    expect(await post('test-queue', 'drop')).toEqual({ error: 'Unknown action' })
  })
})
