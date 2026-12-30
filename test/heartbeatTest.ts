import { expect, vi } from 'vitest'
import * as helper from './testHelper.ts'
import { assertTruthy } from './testHelper.ts'
import { delay } from '../src/tools.ts'
import { ctx } from './hooks.ts'
import Manager from '../src/manager.ts'

describe('heartbeat', function () {
  it('should auto-heartbeat during work and complete normally', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 10 })

    const jobId = await ctx.boss.send(ctx.schema, { value: 1 })
    assertTruthy(jobId)

    let processedId: string | undefined

    // Use short heartbeatRefreshSeconds so the timer fires during the handler
    await ctx.boss.work(ctx.schema, { heartbeatRefreshSeconds: 0.5 }, async ([job]) => {
      processedId = job.id
      expect(job.heartbeatSeconds).toBe(10)

      // Record heartbeat_on before the timer fires
      const db = await helper.getDb()
      const { rows: before } = await db.executeSql(
        `SELECT heartbeat_on FROM ${ctx.schema}.job WHERE id = $1`,
        [jobId]
      )

      // Wait long enough for the heartbeat timer to fire
      await delay(1000)

      const { rows: after } = await db.executeSql(
        `SELECT heartbeat_on FROM ${ctx.schema}.job WHERE id = $1`,
        [jobId]
      )
      await db.close()

      // heartbeat_on should have been updated by the timer
      expect(after[0].heartbeat_on.getTime()).toBeGreaterThan(before[0].heartbeat_on.getTime())
    })

    await delay(2000)

    expect(processedId).toBe(jobId)
    const job = await ctx.boss.getJobById(ctx.schema, jobId)
    assertTruthy(job)
    expect(job.state).toBe('completed')
  })

  it('should fail job by heartbeat timeout when no heartbeat is sent', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, monitorIntervalSeconds: 1, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 10, retryLimit: 0 })

    const jobId = await ctx.boss.send(ctx.schema)
    assertTruthy(jobId)

    // fetch without completing - no automatic heartbeat in fetch mode
    const [job] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(job)

    // manually backdate heartbeat_on to simulate timeout
    const db = await helper.getDb()
    await db.executeSql(
      `UPDATE ${ctx.schema}.job SET heartbeat_on = now() - interval '20 seconds' WHERE id = $1`,
      [jobId]
    )
    await db.close()

    await ctx.boss.supervise(ctx.schema)

    const failedJob = await ctx.boss.getJobById(ctx.schema, jobId)
    assertTruthy(failedJob)
    expect(failedJob.state).toBe('failed')
    expect(failedJob.output).toEqual({ value: { message: 'job heartbeat timeout' } })
  })

  it('should fail job by heartbeat timeout through the standard (non-distributed) path', async function () {
    // Pin the standard maintenance path even under DISTRIBUTED=true (mirror of distributedDatabaseTest
    // pinning __test__distributed:true). The distributed CI run otherwise routes this through
    // failJobsByHeartbeatDistributed, leaving boss.ts's standard failJobsByHeartbeat branch +
    // plans.failJobsByHeartbeat uncovered on that flag.
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__distributed: false, monitorIntervalSeconds: 1, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 10, retryLimit: 0 })

    const jobId = await ctx.boss.send(ctx.schema)
    assertTruthy(jobId)

    const [job] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(job)

    const db = await helper.getDb()
    await db.executeSql(
      `UPDATE ${ctx.schema}.job SET heartbeat_on = now() - interval '20 seconds' WHERE id = $1`,
      [jobId]
    )
    await db.close()

    await ctx.boss.supervise(ctx.schema)

    const failedJob = await ctx.boss.getJobById(ctx.schema, jobId)
    assertTruthy(failedJob)
    expect(failedJob.state).toBe('failed')
    expect(failedJob.output).toEqual({ value: { message: 'job heartbeat timeout' } })
  })

  it('should extend heartbeat via manual touch', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 10 })

    const jobId = await ctx.boss.send(ctx.schema)
    assertTruthy(jobId)

    const [job] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(job)

    const result = await ctx.boss.touch(ctx.schema, jobId)
    expect(result.affected).toBe(1)

    // Verify heartbeat_on was updated
    const db = await helper.getDb()
    const { rows } = await db.executeSql(
      `SELECT heartbeat_on FROM ${ctx.schema}.job WHERE id = $1`,
      [jobId]
    )
    await db.close()

    expect(rows[0].heartbeat_on).toBeTruthy()
  })

  it('should cascade heartbeat config from queue to job', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 30 })

    const jobId = await ctx.boss.send(ctx.schema)
    assertTruthy(jobId)

    const [job] = await ctx.boss.fetch(ctx.schema, { includeMetadata: true })
    assertTruthy(job)

    expect(job.heartbeatSeconds).toBe(30)
    expect(job.heartbeatOn).toBeTruthy()
  })

  it('should not affect jobs without heartbeat config', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, monitorIntervalSeconds: 1, noDefault: true })

    // Queue without heartbeat
    await ctx.boss.createQueue(ctx.schema, { retryLimit: 0 })

    const jobId = await ctx.boss.send(ctx.schema)
    assertTruthy(jobId)

    const [job] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(job)
    expect(job.heartbeatSeconds).toBeNull()

    // Supervise should not fail it via heartbeat
    await ctx.boss.supervise(ctx.schema)

    const activeJob = await ctx.boss.getJobById(ctx.schema, jobId)
    assertTruthy(activeJob)
    expect(activeJob.state).toBe('active')
  })

  it('should fail by heartbeat for a per-job heartbeat on a queue without queue-level heartbeat', async function () {
    // Per-job heartbeatSeconds must be enforced even when the queue itself has no heartbeat config.
    // Supervision previously only monitored queues whose queue row set heartbeatSeconds, so a job
    // that opted in via send() was never heartbeat-failed on a plain queue.
    ctx.boss = await helper.start({ ...ctx.bossConfig, monitorIntervalSeconds: 1, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { retryLimit: 0 })

    const jobId = await ctx.boss.send(ctx.schema, null, { heartbeatSeconds: 10 })
    assertTruthy(jobId)

    const [job] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(job)
    expect(job.heartbeatSeconds).toBe(10)

    // backdate heartbeat_on past the per-job window
    const db = await helper.getDb()
    await db.executeSql(
      `UPDATE ${ctx.schema}.job SET heartbeat_on = now() - interval '20 seconds' WHERE id = $1`,
      [jobId]
    )
    await db.close()

    await ctx.boss.supervise(ctx.schema)

    const failedJob = await ctx.boss.getJobById(ctx.schema, jobId)
    assertTruthy(failedJob)
    expect(failedJob.state).toBe('failed')
    expect(failedJob.output).toEqual({ value: { message: 'job heartbeat timeout' } })
  })

  it('should allow per-job heartbeat override', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 30 })

    const jobId = await ctx.boss.send(ctx.schema, null, { heartbeatSeconds: 60 })
    assertTruthy(jobId)

    const [job] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(job)
    expect(job.heartbeatSeconds).toBe(60)
  })

  it('should return correct count from touch with multiple ids', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 10 })

    const id1 = await ctx.boss.send(ctx.schema)
    const id2 = await ctx.boss.send(ctx.schema)
    assertTruthy(id1)
    assertTruthy(id2)

    const jobs = await ctx.boss.fetch(ctx.schema, { batchSize: 2 })
    expect(jobs.length).toBe(2)

    const result = await ctx.boss.touch(ctx.schema, [id1, id2])
    expect(result.affected).toBe(2)
  })

  it('touch should return 0 affected for non-active job', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 10 })

    const jobId = await ctx.boss.send(ctx.schema)
    assertTruthy(jobId)

    // Job is in created state, not active
    const result = await ctx.boss.touch(ctx.schema, jobId)
    expect(result.affected).toBe(0)
  })

  it('should retry job on heartbeat timeout and preserve heartbeat config', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 10, retryLimit: 1 })

    const jobId = await ctx.boss.send(ctx.schema)
    assertTruthy(jobId)

    const [job] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(job)

    // backdate heartbeat_on to simulate timeout
    const db = await helper.getDb()
    await db.executeSql(
      `UPDATE ${ctx.schema}.job SET heartbeat_on = now() - interval '20 seconds' WHERE id = $1`,
      [jobId]
    )
    await db.close()

    await ctx.boss.supervise(ctx.schema)

    const retriedJob = await ctx.boss.getJobById(ctx.schema, jobId)
    assertTruthy(retriedJob)
    expect(retriedJob.state).toBe('retry')

    // Fetch the retried job and verify heartbeat config is preserved
    const [job2] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(job2)
    expect(job2.id).toBe(jobId)
    expect(job2.heartbeatSeconds).toBe(10)
  })

  it('should reject heartbeatSeconds less than 10', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema)

    await expect(
      ctx.boss.send(ctx.schema, null, { heartbeatSeconds: 5 })
    ).rejects.toThrow('heartbeatSeconds must be an integer >= 10')
  })

  it('should reject non-integer heartbeatSeconds', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema)

    await expect(
      ctx.boss.send(ctx.schema, null, { heartbeatSeconds: 10.5 })
    ).rejects.toThrow('heartbeatSeconds must be an integer >= 10')
  })

  it('should emit error when heartbeat timer fails', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 10 })

    const jobId = await ctx.boss.send(ctx.schema)
    assertTruthy(jobId)

    const errors: any[] = []
    ctx.boss.on('error', (err: any) => errors.push(err))

    const spy = vi.spyOn(Manager.prototype, 'touch').mockRejectedValue(new Error('touch test error'))

    await ctx.boss.work(ctx.schema, { heartbeatRefreshSeconds: 0.5 }, async ([job]) => {
      await delay(1000)
    })

    await delay(2000)

    spy.mockRestore()

    expect(errors.length).toBeGreaterThan(0)
  })

  it('should wait for a heartbeat already running before settling the batch', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 10 })

    const jobId = await ctx.boss.send(ctx.schema)
    assertTruthy(jobId)

    const boss = ctx.boss
    const touch = Manager.prototype.touch
    let touchStarted!: () => void
    const started = new Promise<void>(resolve => { touchStarted = resolve })
    const seen: (string | undefined)[] = []
    let touchRecorded!: () => void
    const recorded = new Promise<void>(resolve => { touchRecorded = resolve })

    // Each touch waits up to a second for the job to leave active, then records the state it finds.
    // A settle that runs beside the touch completes the job inside that window.
    const spy = vi.spyOn(Manager.prototype, 'touch').mockImplementation(async function (this: Manager, ...args: Parameters<Manager['touch']>) {
      touchStarted()
      for (let i = 0; i < 10 && (await boss.getJobById(ctx.schema, jobId))?.state === 'active'; i++) {
        await delay(100)
      }
      seen.push((await boss.getJobById(ctx.schema, jobId))?.state)
      touchRecorded()
      return touch.apply(this, args)
    })

    await ctx.boss.work(ctx.schema, { heartbeatRefreshSeconds: 0.1, perJobResults: true }, async (jobs) => {
      await started
      return jobs.map(job => ({ id: job.id, status: 'completed' as const }))
    })

    for (let i = 0; i < 50 && (await ctx.boss.getJobById(ctx.schema, jobId))?.state !== 'completed'; i++) {
      await delay(100)
    }

    await recorded
    spy.mockRestore()

    const job = await ctx.boss.getJobById(ctx.schema, jobId)
    assertTruthy(job)
    expect(job.state).toBe('completed')
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every(state => state === 'active')).toBe(true)
  })

  it('should reject invalid heartbeatSeconds on createQueue', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await expect(
      ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 5 })
    ).rejects.toThrow('heartbeatSeconds must be an integer >= 10')
  })

  it('should reject invalid heartbeatRefreshSeconds on work', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { heartbeatSeconds: 30 })

    await expect(
      ctx.boss.work(ctx.schema, { heartbeatRefreshSeconds: 0 }, async () => {})
    ).rejects.toThrow('heartbeatRefreshSeconds must be a number > 0')
  })

  it('should support heartbeatSeconds via insert', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema)

    await ctx.boss.insert(ctx.schema, [
      { data: { index: 1 }, heartbeatSeconds: 20 },
      { data: { index: 2 }, heartbeatSeconds: 30 }
    ])

    const jobs = await ctx.boss.fetch<{ index: number }>(ctx.schema, { batchSize: 2 })
    expect(jobs.length).toBe(2)

    const sorted = jobs.sort((a, b) => a.data.index - b.data.index)
    expect(sorted[0].heartbeatSeconds).toBe(20)
    expect(sorted[1].heartbeatSeconds).toBe(30)
  })

  it('should update queue heartbeatSeconds', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema)

    // Initially no heartbeat
    let queue = await ctx.boss.getQueue(ctx.schema)
    assertTruthy(queue)
    expect(queue.heartbeatSeconds).toBeNull()

    // Update with heartbeat
    await ctx.boss.updateQueue(ctx.schema, { heartbeatSeconds: 30 })

    queue = await ctx.boss.getQueue(ctx.schema)
    assertTruthy(queue)
    expect(queue.heartbeatSeconds).toBe(30)

    // Job should inherit updated config
    const jobId = await ctx.boss.send(ctx.schema)
    assertTruthy(jobId)

    const [job] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(job)
    expect(job.heartbeatSeconds).toBe(30)
  })
})
