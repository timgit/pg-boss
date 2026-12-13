import { setImmediate } from 'node:timers/promises'
import { expect } from 'vitest'
import * as helper from './testHelper.ts'
import { assertTruthy } from './testHelper.ts'
import * as Attorney from '../src/attorney.ts'
import { systemClock } from '../src/clock.ts'
import Manager from '../src/manager.ts'
import { delay } from '../src/tools.ts'
import { ctx } from './hooks.ts'

describe('work', function () {
  it('should fail with no arguments', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(async () => {
      // @ts-ignore
      await ctx.boss.work()
    }).rejects.toThrow()
  })

  it('should fail if no callback provided', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(async () => {
      // @ts-ignore
      await ctx.boss.work('foo')
    }).rejects.toThrow()
  })

  it('should fail if options is not an object', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(async () => {
      // @ts-ignore
      await ctx.boss.work('foo', async () => {}, 'nope')
    }).rejects.toThrow()
  })

  it('should fail if notifyPollingIntervalSeconds is below the minimum', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(async () => {
      await ctx.boss!.work(ctx.schema, { notifyPollingIntervalSeconds: 0.1 }, async () => {})
    }).rejects.toThrow(/notifyPollingIntervalSeconds must be at least/)
  })

  it('should fail if notifyPollingIntervalSeconds is smaller than pollingIntervalSeconds', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(async () => {
      await ctx.boss!.work(ctx.schema, { pollingIntervalSeconds: 10, notifyPollingIntervalSeconds: 5 }, async () => {})
    }).rejects.toThrow(/notifyPollingIntervalSeconds must be at least pollingIntervalSeconds/)
  })

  it('allows notifyPollingIntervalSeconds equal to pollingIntervalSeconds', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    // Equal is fine; only strictly-smaller is a misconfiguration.
    const id = await ctx.boss.work(ctx.schema, { pollingIntervalSeconds: 10, notifyPollingIntervalSeconds: 10 }, async () => {})
    expect(id).toBeTruthy()
  })

  it('floors the default notify interval at the base poll when base exceeds 30s', function () {
    // No notifyPollingIntervalSeconds set: the default must not fall below a larger base poll.
    const { options } = Attorney.checkWorkArgs(ctx.schema, [{ pollingIntervalSeconds: 40 }, async () => {}])
    expect(options.pollingInterval).toBe(40000)
    expect(options.notifyPollingInterval).toBe(40000) // max(30000, 40000)
  })

  it('defaults the notify interval to 30s when the base poll is below it', function () {
    const { options } = Attorney.checkWorkArgs(ctx.schema, [{ pollingIntervalSeconds: 5 }, async () => {}])
    expect(options.notifyPollingInterval).toBe(30000)
  })

  it('should fail if burstWhenReadyExceeds is not a positive integer', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(async () => {
      await ctx.boss!.work(ctx.schema, { burstWhenReadyExceeds: 0 }, async () => {})
    }).rejects.toThrow(/burstWhenReadyExceeds/)
  })

  it('should fail if burstWhenBatchFull is not a boolean', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(async () => {
      // @ts-ignore
      await ctx.boss!.work(ctx.schema, { burstWhenBatchFull: 'yes' }, async () => {})
    }).rejects.toThrow(/burstWhenBatchFull/)
  })

  it('fetches continuously when the ready count exceeds burstWhenReadyExceeds', async function () {
    // The ready count is read from the cached queue stats, which are refreshed by the monitor
    // (supervise/monitor intervals) and then copied into memory (queue cache interval).
    // Turn all three down so the worker sees the ready count quickly in this test.
    ctx.boss = await helper.start({
      ...ctx.bossConfig,
      supervise: true,
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
      queueCacheIntervalSeconds: 1
    })

    const jobCount = 10
    for (let i = 0; i < jobCount; i++) {
      await ctx.boss.send(ctx.schema)
    }

    // Let the monitor compute the stats and the queue cache pick them up before the worker
    // starts, so its first resolveInterval() already sees a ready count over the threshold.
    await delay(3000)

    let processed = 0
    // A 30s base poll means that without the burst bypass at most ~1 job would be processed in
    // the window below. A ready count of 10 > 5 should fetch all 10 continuously instead.
    await ctx.boss.work(ctx.schema, { pollingIntervalSeconds: 30, burstWhenReadyExceeds: 5 }, async () => { processed++ })

    for (let i = 0; i < 30; i++) {
      if (processed >= jobCount) break
      await delay(100)
    }

    expect(processed).toBe(jobCount)
  })

  it('fetches continuously while fetches return a full batch with burstWhenBatchFull at batchSize 5', async function () {
    // burstWhenBatchFull reads only the fetch result, not the cached stats.
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobCount = 12
    for (let i = 0; i < jobCount; i++) {
      await ctx.boss.send(ctx.schema)
    }

    let processed = 0
    // batchSize 5 fetches 5, 5, then 2. The full batches keep the worker fetching with no delay,
    // and the short fetch ends it. Without the burst, the 30s base poll would let at most one
    // batch through in the window below.
    await ctx.boss.work(ctx.schema, { batchSize: 5, pollingIntervalSeconds: 30, burstWhenBatchFull: true }, async (jobs) => { processed += jobs.length })

    for (let i = 0; i < 30; i++) {
      if (processed >= jobCount) break
      await delay(100)
    }

    expect(processed).toBe(jobCount)
  })

  it('fetches continuously with burstWhenBatchFull at the default batchSize until a fetch comes back empty', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobCount = 12
    for (let i = 0; i < jobCount; i++) {
      await ctx.boss.send(ctx.schema)
    }

    let processed = 0
    // batchSize is left at its default of 1. Each fetch of 1 job is a full batch, and the empty
    // fetch after the twelfth job ends the burst.
    await ctx.boss.work(ctx.schema, { pollingIntervalSeconds: 30, burstWhenBatchFull: true }, async (jobs) => { processed += jobs.length })

    for (let i = 0; i < 30; i++) {
      if (processed >= jobCount) break
      await delay(100)
    }

    expect(processed).toBe(jobCount)

    // The burst is over. A job sent now waits on the 30s poll.
    await ctx.boss.send(ctx.schema)
    await delay(1200)
    expect(processed).toBe(jobCount)
  })

  it('resumes normal polling when a fetch returns fewer jobs than the batch size', async function () {
    ctx.boss = await helper.start({
      ...ctx.bossConfig,
      supervise: true,
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
      queueCacheIntervalSeconds: 1
    })

    // Seed jobs so the cached ready count is over the threshold.
    const seeded = 5
    for (let i = 0; i < seeded; i++) {
      await ctx.boss.send(ctx.schema)
    }
    await delay(3000) // let the monitor + queue cache reflect the ready count

    let processed = 0
    // batchSize 10 > the 5 seeded jobs, so the first fetch comes back short (5 < 10). Even
    // though the cached ready count (5) exceeds burstWhenReadyExceeds (1), a short fetch must NOT
    // keep the worker in burst mode. It should fall back to the 3s poll.
    await ctx.boss.work(ctx.schema, { batchSize: 10, pollingIntervalSeconds: 3, burstWhenReadyExceeds: 1 }, async (jobs) => { processed += jobs.length })

    // The first fetch grabs all seeded jobs in one batch.
    await delay(500)
    expect(processed).toBe(seeded)

    // A new job sent now must wait out the 3s fallback poll. If the short-batch gate were
    // missing, the stale cache would keep the worker hot-looping at 0 and grab it immediately.
    await ctx.boss.send(ctx.schema)
    await delay(1200)
    expect(processed).toBe(seeded)
  })

  it('offWork should fail without a name', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(async () => {
      // @ts-ignore
      await ctx.boss.offWork()
    }).rejects.toThrow()
  })

  it('should honor a custom polling interval', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const pollingIntervalSeconds = 1
    const timeout = 5000
    let processCount = 0
    const jobCount = 10

    for (let i = 0; i < jobCount; i++) {
      await ctx.boss.send(ctx.schema)
    }

    await ctx.boss.work(ctx.schema, { pollingIntervalSeconds }, async () => {
      processCount++
    })

    await delay(timeout)

    // The worker polls immediately and then every pollingIntervalSeconds, so the
    // exact count lands on a boundary (the final poll races the delay above).
    // Allow ±1 to keep this from being flaky while still proving the interval is honored.
    const expected = timeout / 1000 / pollingIntervalSeconds
    expect(processCount).toBeGreaterThanOrEqual(expected - 1)
    expect(processCount).toBeLessThanOrEqual(expected + 1)
  })

  it('should provide abort signal to job handler', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)
    let receivedSignal = {}

    const jobId = await ctx.boss.send(ctx.schema)

    await ctx.boss.work(ctx.schema, async ([job]) => {
      receivedSignal = job.signal
    })

    assertTruthy(jobId)
    await spy.waitForJobWithId(jobId, 'completed')

    expect(receivedSignal).toBeInstanceOf(AbortSignal)
  })

  it('should honor when a worker is notified', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)
    let processCount = 0

    const jobId1 = await ctx.boss.send(ctx.schema)

    const workerId = await ctx.boss.work(ctx.schema, { pollingIntervalSeconds: 5 }, async () => processCount++)

    assertTruthy(jobId1)
    await spy.waitForJobWithId(jobId1, 'completed')

    expect(processCount).toBe(1)

    const jobId2 = await ctx.boss.send(ctx.schema)

    ctx.boss.notifyWorker(workerId)

    assertTruthy(jobId2)
    await spy.waitForJobWithId(jobId2, 'completed')

    expect(processCount).toBe(2)
  })

  it('should remove a worker', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    let receivedCount = 0

    ctx.boss.work(ctx.schema, async () => {
      receivedCount++
      await ctx.boss!.offWork(ctx.schema)
    })

    await ctx.boss.send(ctx.schema)
    await ctx.boss.send(ctx.schema)

    await delay(5000)

    expect(receivedCount).toBe(1)
  })

  it('should remove a worker by id', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    let receivedCount = 0

    await ctx.boss.send(ctx.schema)
    await ctx.boss.send(ctx.schema)

    const id = await ctx.boss.work(ctx.schema, { pollingIntervalSeconds: 0.5 }, async () => {
      receivedCount++
      await ctx.boss!.offWork(ctx.schema, { id })
    })

    await delay(2000)

    expect(receivedCount).toBe(1)
  })

  it.each([
    { wait: true, byId: true },
    { wait: false, byId: true },
    { wait: true, byId: false },
    { wait: false, byId: false }
  ])('offWork waits for an already stopping worker (initial wait: $wait, by id: $byId)', async function ({ wait, byId }) {
    ctx.boss = await helper.start(ctx.bossConfig)
    const boss = ctx.boss
    let startHandler: () => void = () => { throw new Error('Handler promise not initialized') }
    let releaseHandler: () => void = () => { throw new Error('Release promise not initialized') }
    const started = new Promise<void>(resolve => { startHandler = resolve })
    const release = new Promise<void>(resolve => { releaseHandler = resolve })
    await boss.send(ctx.schema)
    const id = await boss.work(ctx.schema, { pollingIntervalSeconds: 0.5 }, async () => {
      startHandler()
      await release
    })
    await started
    const options = byId ? { id } : {}
    let firstDrained = false
    const first = boss.offWork(ctx.schema, { ...options, wait }).then(() => { firstDrained = true })
    let drained = false
    const second = boss.offWork(ctx.schema, { ...options, wait: true }).then(() => { drained = true })
    try {
      await setImmediate()
      expect(firstDrained).toBe(!wait)
      expect(drained).toBe(false)
    } finally {
      releaseHandler()
      await Promise.all([first, second])
    }
    expect(drained).toBe(true)
    expect(boss.getWipData().filter(worker => worker.id === id)).toHaveLength(0)
  })

  it('a second non-waiting offWork also drains the worker the first one is stopping', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const boss = ctx.boss

    let startHandler: () => void = () => { throw new Error('Handler promise not initialized') }
    let releaseHandler: () => void = () => { throw new Error('Release promise not initialized') }
    const started = new Promise<void>(resolve => { startHandler = resolve })
    const release = new Promise<void>(resolve => { releaseHandler = resolve })

    await boss.send(ctx.schema)

    let finished = false
    const id = await boss.work(ctx.schema, { pollingIntervalSeconds: 0.5 }, async () => {
      startHandler()
      await release
      finished = true
    })

    await started

    // Both calls opt out of waiting, so neither may block on the held handler - but the second one
    // must still queue a real cleanup rather than short-circuiting, because that cleanup is what
    // stop({ graceful: true }) drains through settleCleanups().
    await boss.offWork(ctx.schema, { wait: false })
    await boss.offWork(ctx.schema, { wait: false })

    expect(finished).toBe(false)
    expect(boss.getWipData().filter(worker => worker.id === id)).toHaveLength(1)

    releaseHandler()

    // stop() waits out the pending cleanups both calls registered.
    await boss.stop({ timeout: 5000 })
    ctx.boss = undefined

    expect(finished).toBe(true)
  })

  describe('settleCleanups', function () {
    const newManager = () => new Manager({ executeSql: async () => ({ rows: [] }) }, { clock: systemClock } as any)

    function gate () {
      let open: () => void = () => { throw new Error('Gate not initialized') }
      const promise = new Promise<void>(resolve => { open = resolve })
      return { promise, open }
    }

    // Settling on a timer instead of on the cleanups would lose to one set at the same moment.
    const beforeATimer = async (settling: Promise<void>) => {
      const timer = new Promise<string>(resolve => setTimeout(() => resolve('timer'), 0))
      return await Promise.race([settling.then(() => 'settled'), timer])
    }

    it('resolves at once when nothing is pending', async function () {
      expect(await beforeATimer(newManager().settleCleanups())).toBe('settled')
    })

    it('waits for a held cleanup and resolves as soon as it settles', async function () {
      const manager = newManager()
      const held = gate()
      manager.trackCleanup(held.promise)

      let settled = false
      const settling = manager.settleCleanups().then(() => { settled = true })

      await setImmediate()
      await setImmediate()
      expect(settled).toBe(false)

      held.open()
      expect(await beforeATimer(settling)).toBe('settled')
    })

    it('also waits for a cleanup registered while it waits', async function () {
      const manager = newManager()
      const first = gate()
      const second = gate()
      manager.trackCleanup(first.promise.then(() => manager.trackCleanup(second.promise)))

      let settled = false
      const settling = manager.settleCleanups().then(() => { settled = true })

      first.open()
      await setImmediate()
      await setImmediate()
      expect(settled).toBe(false)

      second.open()
      expect(await beforeATimer(settling)).toBe('settled')
    })
  })

  it('offWork resolves without error when no worker matches', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const boss = ctx.boss

    // Never worked, so nothing matches by name.
    await boss.offWork(ctx.schema)

    const id = await boss.work(ctx.schema, { pollingIntervalSeconds: 0.5 }, async () => {})

    // Matches the queue but not the id, and the id belongs to a worker that exists.
    await boss.offWork(ctx.schema, { id: 'e7c3a1b2-0000-4000-8000-000000000000' })
    expect(boss.getWipData().filter(worker => worker.id === id)).toHaveLength(1)

    await boss.offWork(ctx.schema)
    expect(boss.getWipData().filter(worker => worker.id === id)).toHaveLength(0)

    // Already drained: the same call again is a no-op rather than a second stop.
    await boss.offWork(ctx.schema)
  })

  it('offWork by returned id stops every worker spawned under localConcurrency', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    // work() returns only the first worker's id (shared as workId across the others). offWork({ id })
    // must match on workId too, otherwise only worker 0 stops and the rest keep polling with no
    // API to reach them.
    const id = await ctx.boss.work(ctx.schema, { localConcurrency: 3, pollingIntervalSeconds: 0.5 }, async () => {})

    const active = () => ctx.boss!.getWipData().filter(w => w.name === ctx.schema).length
    expect(active()).toBe(3)

    await ctx.boss.offWork(ctx.schema, { id, wait: true })

    expect(active()).toBe(0)
  })
})
