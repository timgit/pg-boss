import { delay } from '../src/tools.ts'
import { expect } from 'vitest'
import * as helper from './testHelper.ts'
import { assertTruthy } from './testHelper.ts'
import { ctx } from './hooks.ts'
import { TestClock } from '../src/index.ts'

describe('spy', function () {
  it('should track job creation', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    const jobId = await ctx.boss.send(ctx.schema, { value: 'test' })

    assertTruthy(jobId)
    const job = await spy.waitForJobWithId(jobId, 'created')

    expect(job.id).toBe(jobId)
    expect(job.name).toBe(ctx.schema)
    expect(job.data).toEqual({ value: 'test' })
    expect(job.state).toBe('created')
  })

  it('should track job completion', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    const jobId = await ctx.boss.send(ctx.schema, { value: 'test' })

    await ctx.boss.work(ctx.schema, async () => ({ result: 'success' }))

    assertTruthy(jobId)
    const job = await spy.waitForJobWithId(jobId, 'completed')

    expect(job.id).toBe(jobId)
    expect(job.state).toBe('completed')
    expect(job.output).toEqual({ result: 'success' })
  })

  it('should track job failure', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    const jobId = await ctx.boss.send(ctx.schema, { value: 'test' })

    await ctx.boss.work(ctx.schema, async () => {
      throw new Error('test error')
    })

    assertTruthy(jobId)
    const job = await spy.waitForJobWithId(jobId, 'failed')

    expect(job.id).toBe(jobId)
    expect(job.state).toBe('failed')
    expect((job.output as any).message).toBe('test error')
  })

  it('should track a manual failure inside the handler as failed, not completed', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    // retryLimit 0 so the manual fail lands in the terminal failed state (not retry)
    const jobId = await ctx.boss.send(ctx.schema, { value: 'test' }, { retryLimit: 0 })
    assertTruthy(jobId)

    // Handler manually fails the job (e.g. a validation error) but returns normally
    await ctx.boss.work(ctx.schema, async ([job]) => {
      await ctx.boss!.fail(ctx.schema, job.id, new Error('validation failed'))
    })

    // Spy must reflect the real persisted state, not infer completion from the
    // handler returning without throwing
    const job = await spy.waitForJobWithId(jobId, 'failed')
    expect(job.id).toBe(jobId)
    expect(job.state).toBe('failed')
    expect((job.output as any).message).toBe('validation failed')

    // It must never have been recorded as completed
    const completedResult = await Promise.race([
      spy.waitForJobWithId(jobId, 'completed'),
      delay(500).then(() => 'timeout')
    ])
    expect(completedResult).toBe('timeout')

    // And the database agrees
    const persisted = await ctx.boss.getJobById(ctx.schema, jobId)
    expect((persisted as any).state).toBe('failed')
  })

  it('should not record a transient failure as failed when the job later succeeds on retry', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    // retryLimit 1 + no delay: first attempt throws (job → retry), second attempt succeeds.
    const jobId = await ctx.boss.send(ctx.schema, { value: 'test' }, { retryLimit: 1, retryDelay: 0 })
    assertTruthy(jobId)

    let attempts = 0
    await ctx.boss.work(ctx.schema, async () => {
      attempts++
      if (attempts === 1) {
        throw new Error('transient error')
      }
      return { result: 'success' }
    })

    // The job ultimately succeeds, so the spy must report it as completed...
    const job = await spy.waitForJobWithId(jobId, 'completed')
    expect(job.id).toBe(jobId)
    expect(job.state).toBe('completed')
    expect(job.output).toEqual({ result: 'success' })

    // ...and must never have recorded the transient first-attempt failure as a terminal failure.
    const failedResult = await Promise.race([
      spy.waitForJobWithId(jobId, 'failed'),
      delay(500).then(() => 'timeout')
    ])
    expect(failedResult).toBe('timeout')
  })

  it('should record a failure as failed only once retries are exhausted', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    // retryLimit 1 + no delay: both the initial attempt and its single retry throw.
    const jobId = await ctx.boss.send(ctx.schema, { value: 'test' }, { retryLimit: 1, retryDelay: 0 })
    assertTruthy(jobId)

    await ctx.boss.work(ctx.schema, async () => {
      throw new Error('always fails')
    })

    const job = await spy.waitForJobWithId(jobId, 'failed')
    expect(job.id).toBe(jobId)
    expect(job.state).toBe('failed')
    expect((job.output as any).message).toBe('always fails')

    // The database agrees the job is terminally failed (retries exhausted).
    const persisted = await ctx.boss.getJobById(ctx.schema, jobId)
    expect((persisted as any).state).toBe('failed')
    expect((persisted as any).retryCount).toBe(1)
  })

  it('should track job as active', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    const jobId = await ctx.boss.send(ctx.schema, { value: 'test' })

    let resolveWorker!: () => void
    const workerBlocked = new Promise<void>(resolve => { resolveWorker = resolve })

    await ctx.boss.work(ctx.schema, async () => {
      resolveWorker()
      await delay(1000)
    })

    await workerBlocked

    assertTruthy(jobId)
    const job = await spy.waitForJobWithId(jobId, 'active')

    expect(job.id).toBe(jobId)
    expect(job.state).toBe('active')
  })

  it('should resolve immediately if job already in requested state', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    const jobId = await ctx.boss.send(ctx.schema, { value: 'test' })

    // Wait for job to be created first
    assertTruthy(jobId)
    await spy.waitForJobWithId(jobId, 'created')

    // Now request the same state again - should resolve immediately
    const start = Date.now()
    const job = await spy.waitForJobWithId(jobId, 'created')
    const duration = Date.now() - start

    expect(job.id).toBe(jobId)
    expect(duration < 100).toBeTruthy()
  })

  it('should support waitForJob with data selector', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy<{ value: string }>(ctx.schema)

    await ctx.boss.send(ctx.schema, { value: 'first' })
    await ctx.boss.send(ctx.schema, { value: 'second' })

    await ctx.boss.work(ctx.schema, async () => {})

    const job = await spy.waitForJob(
      (data) => data.value === 'second',
      'completed'
    )

    expect(job.data).toEqual({ value: 'second' })
    expect(job.state).toBe('completed')
  })

  it('should await job that completes after calling waitForJob', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy<{ value: string }>(ctx.schema)

    // Start waiting before job exists
    const waitPromise = spy.waitForJob(
      (data) => data.value === 'awaited',
      'completed'
    )

    // Send and process job after
    await ctx.boss.send(ctx.schema, { value: 'awaited' })
    await ctx.boss.work(ctx.schema, async () => {})

    const job = await waitPromise

    expect(job.data).toEqual({ value: 'awaited' })
    expect(job.state).toBe('completed')
  })

  it('should track multiple jobs independently', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    const jobId1 = await ctx.boss.send(ctx.schema, { value: 'job1' })
    const jobId2 = await ctx.boss.send(ctx.schema, { value: 'job2' })

    await ctx.boss.work(ctx.schema, async () => {})

    assertTruthy(jobId1)
    assertTruthy(jobId2)
    const [job1, job2] = await Promise.all([
      spy.waitForJobWithId(jobId1, 'completed'),
      spy.waitForJobWithId(jobId2, 'completed')
    ])

    expect(job1.id).toBe(jobId1)
    expect(job2.id).toBe(jobId2)
    expect(job1.data).toEqual({ value: 'job1' })
    expect(job2.data).toEqual({ value: 'job2' })
  })

  it('should clear spy data', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    const jobId = await ctx.boss.send(ctx.schema, { value: 'test' })

    assertTruthy(jobId)
    await spy.waitForJobWithId(jobId, 'created')

    spy.clear()

    // Start waiting for a job that will never arrive (cleared data)
    const timeoutPromise = Promise.race([
      spy.waitForJobWithId(jobId, 'created'),
      delay(500).then(() => 'timeout')
    ])

    const result = await timeoutPromise

    expect(result).toBe('timeout')
  })

  it('should work with insert (bulk send)', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy<{ value: string }>(ctx.schema)

    // Use explicit IDs for bulk insert
    const { randomUUID } = await import('node:crypto')
    const id1 = randomUUID()
    const id2 = randomUUID()
    const id3 = randomUUID()

    await ctx.boss.insert(ctx.schema, [
      { id: id1, data: { value: 'bulk1' } },
      { id: id2, data: { value: 'bulk2' } },
      { id: id3, data: { value: 'bulk3' } }
    ])

    // All jobs should be tracked as created
    const jobs = await Promise.all([
      spy.waitForJobWithId(id1, 'created'),
      spy.waitForJobWithId(id2, 'created'),
      spy.waitForJobWithId(id3, 'created')
    ])

    expect(jobs[0].data).toEqual({ value: 'bulk1' })
    expect(jobs[1].data).toEqual({ value: 'bulk2' })
    expect(jobs[2].data).toEqual({ value: 'bulk3' })
  })

  it('should protect against data mutation', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy<{ value: string }>(ctx.schema)

    const jobId = await ctx.boss.send(ctx.schema, { value: 'original' })

    assertTruthy(jobId)
    const job1 = await spy.waitForJobWithId(jobId, 'created')
    job1.data.value = 'mutated'

    const job2 = await spy.waitForJobWithId(jobId, 'created')

    expect(job2.data.value).toBe('original')
  })

  it('should work with separate spies per queue', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const queueA = ctx.schema + '_a'
    const queueB = ctx.schema + '_b'

    await ctx.boss.createQueue(queueA)
    await ctx.boss.createQueue(queueB)

    const spyA = ctx.boss.getSpy(queueA)
    const spyB = ctx.boss.getSpy(queueB)

    const jobIdA = await ctx.boss.send(queueA, { queue: 'A' })
    const jobIdB = await ctx.boss.send(queueB, { queue: 'B' })

    assertTruthy(jobIdA)
    assertTruthy(jobIdB)
    const jobA = await spyA.waitForJobWithId(jobIdA, 'created')
    const jobB = await spyB.waitForJobWithId(jobIdB, 'created')

    expect(jobA.data).toEqual({ queue: 'A' })
    expect(jobB.data).toEqual({ queue: 'B' })
  })

  it('should clearSpies on boss instance', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    const jobId = await ctx.boss.send(ctx.schema, { value: 'test' })

    assertTruthy(jobId)
    await spy.waitForJobWithId(jobId, 'created')

    ctx.boss.clearSpies()

    // After clearSpies, getting spy again should return a fresh one
    const newSpy = ctx.boss.getSpy(ctx.schema)

    const timeoutPromise = Promise.race([
      newSpy.waitForJobWithId(jobId, 'created'),
      delay(500).then(() => 'timeout')
    ])

    const result = await timeoutPromise

    expect(result).toBe('timeout')
  })

  it('should handle race condition - await before job creation', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy<{ value: string }>(ctx.schema)

    // Start awaiting before job is even created
    const waitPromise = spy.waitForJob(
      (data) => data.value === 'race-test',
      'created'
    )

    await ctx.boss.send(ctx.schema, { value: 'race-test' })

    const job = await waitPromise

    expect(job.data).toEqual({ value: 'race-test' })
  })

  it('should handle batch processing with spy', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)
    const batchSize = 3

    const jobIds: string[] = []
    for (let i = 0; i < batchSize; i++) {
      const id: string | null = await ctx.boss.send(ctx.schema, { index: i })
      assertTruthy(id)
      jobIds.push(id)
    }

    await ctx.boss.work(ctx.schema, { batchSize }, async () => {
      return { batch: true }
    })

    // All jobs should complete
    const jobs = await Promise.all(
      jobIds.map(id => spy.waitForJobWithId(id, 'completed'))
    )

    expect(jobs.length).toBe(batchSize)
    for (const job of jobs) {
      expect(job.state).toBe('completed')
    }
  })

  it('should track a job the cron pass sends', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:50Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, clock, schedule: true, cronMonitorIntervalSeconds: 30, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    await ctx.boss.schedule(ctx.schema, '* * * * *', { value: 'scheduled' })

    const created = spy.waitForJob(() => true, 'created')

    // The pass at 12:01:20 sends the 12:01 occurrence.
    await clock.tick(30_000)

    const job = await created

    expect(job.name).toBe(ctx.schema)
    expect(job.data).toEqual({ value: 'scheduled' })
  })

  it('should throw error when spy is not enabled', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    expect(
      () => ctx.boss!.getSpy(ctx.schema)
    ).toThrow(/Spy is not enabled/)
  })

  it('should track job creation via singletonNextSlot retry path', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy(ctx.schema)

    // First job creates the singleton slot
    const jobId1 = await ctx.boss.send(ctx.schema, { value: 'first' }, { singletonSeconds: 300 })
    expect(jobId1).toBeTruthy()

    assertTruthy(jobId1)
    const job1 = await spy.waitForJobWithId(jobId1, 'created')
    expect(job1.id).toBe(jobId1)

    // Second job with singletonNextSlot triggers the retry path (try2)
    // because the first insert conflicts with the existing singleton
    const jobId2 = await ctx.boss.send(ctx.schema, { value: 'second' }, { singletonSeconds: 300, singletonNextSlot: true })
    expect(jobId2).toBeTruthy()

    assertTruthy(jobId2)
    const job2 = await spy.waitForJobWithId(jobId2, 'created')
    expect(job2.id).toBe(jobId2)
    expect(job2.data).toEqual({ value: 'second' })
  })

  it('should track job creation via upsert insert-on-miss', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy<{ value: string }>(ctx.schema)

    const { randomUUID } = await import('node:crypto')
    const id = randomUUID()

    // Nothing matches this id yet, so upsert falls through to the insert branch.
    const result = await ctx.boss.upsert(ctx.schema, { value: 'upserted' }, { id })
    expect(result.inserted).toBe(1)
    expect(result.jobs).toEqual([id])

    const job = await spy.waitForJobWithId(id, 'created')
    expect(job.id).toBe(id)
    expect(job.name).toBe(ctx.schema)
    expect(job.data).toEqual({ value: 'upserted' })
    expect(job.state).toBe('created')
  })

  it('should not record a new creation when upsert updates an existing job in place', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const spy = ctx.boss.getSpy<{ value: string }>(ctx.schema)

    const { randomUUID } = await import('node:crypto')
    const id = randomUUID()

    // First upsert inserts and is tracked as created.
    const first = await ctx.boss.upsert(ctx.schema, { value: 'original' }, { id })
    expect(first.inserted).toBe(1)
    await spy.waitForJobWithId(id, 'created')

    // Clear so any spurious 'created' from the update branch would be observable.
    spy.clear()

    // Second upsert matches the pre-active job and edits it in place (no insert).
    const second = await ctx.boss.upsert(ctx.schema, { value: 'edited' }, { id })
    expect(second.updated).toBe(1)
    expect(second.inserted).toBe(0)

    // The update branch must not emit a 'created' spy entry.
    const result = await Promise.race([
      spy.waitForJobWithId(id, 'created'),
      delay(500).then(() => 'timeout')
    ])
    expect(result).toBe('timeout')
  })

  it('should track the creation of every job in a flow', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const childQueue = ctx.schema + '_child'
    await ctx.boss.createQueue(childQueue)

    const parentSpy = ctx.boss.getSpy(ctx.schema)
    const childSpy = ctx.boss.getSpy(childQueue)

    const ids = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema, data: { step: 1 } },
      { ref: 'child', name: childQueue, data: { step: 2 }, dependsOn: ['parent'] }
    ])

    const parent = await parentSpy.waitForJobWithId(ids.parent, 'created')
    const child = await childSpy.waitForJobWithId(ids.child, 'created')

    expect(parent.data).toEqual({ step: 1 })
    expect(child.data).toEqual({ step: 2 })
  })
})
