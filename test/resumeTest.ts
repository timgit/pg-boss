import { expect } from 'vitest'
import * as helper from './testHelper.ts'
import { assertTruthy } from './testHelper.ts'
import { TestClock } from '../src/index.ts'
import { ctx } from './hooks.ts'

describe('cancel', function () {
  it('should reject missing id argument', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await expect(async () => {
      // @ts-ignore
      await ctx.boss.resume()
    }).rejects.toThrow()
  })

  it('should cancel and resume a pending job', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobId = await ctx.boss.send(ctx.schema, null, { startAfter: 1 })

    expect(jobId).toBeTruthy()

    assertTruthy(jobId)
    await ctx.boss.cancel(ctx.schema, jobId)

    const job = await ctx.boss.getJobById(ctx.schema, jobId)

    expect(job && job.state === 'cancelled').toBeTruthy()

    await ctx.boss.resume(ctx.schema, jobId)

    const job2 = await ctx.boss.getJobById(ctx.schema, jobId)

    expect(job2 && job2.state === 'created').toBeTruthy()
  })

  it('should move startAfter up to the resume, keeping one still ahead', async function () {
    const clock = new TestClock()
    ctx.boss = await helper.start({ ...ctx.bossConfig, clock })

    const pastId = await ctx.boss.send(ctx.schema)
    const futureId = await ctx.boss.send(ctx.schema, null, { startAfter: 7200 })
    assertTruthy(pastId)
    assertTruthy(futureId)
    const future = await ctx.boss.getJobById(ctx.schema, futureId)
    assertTruthy(future)

    await ctx.boss.cancel(ctx.schema, [pastId, futureId])
    await clock.tick(60_000)
    await ctx.boss.resume(ctx.schema, [pastId, futureId])

    const past = await ctx.boss.getJobById(ctx.schema, pastId)
    assertTruthy(past)
    expect(past.startAfter.getTime()).toBe(clock.now())

    const stillAhead = await ctx.boss.getJobById(ctx.schema, futureId)
    assertTruthy(stillAhead)
    expect(stillAhead.startAfter.getTime()).toBe(future.startAfter.getTime())
  })

  it('should resume the newer of two jobs with one key when the older one has a taken throttle slot', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    await ctx.boss.createQueue(ctx.schema, { policy: 'short' })

    const cancelled = async () => {
      const id = await ctx.boss!.send(ctx.schema, null, { singletonKey: 'a' })
      assertTruthy(id)
      await ctx.boss!.cancel(ctx.schema, id)
      return id
    }

    const older = await cancelled()
    const newer = await cancelled()
    const holder = await ctx.boss.send(ctx.schema, null, { singletonKey: 'a' })
    assertTruthy(holder)
    await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, holder)

    // The completed job no longer holds the key, and it still holds the older job's slot.
    const db = await helper.getDb()
    await db.executeSql(`UPDATE ${ctx.schema}.job SET singleton_on = '2020-01-01' WHERE id = ANY($1::uuid[])`, [[older, holder]])
    await db.executeSql(`UPDATE ${ctx.schema}.job SET singleton_on = '2020-01-02' WHERE id = $1`, [newer])
    await db.close()

    expect((await ctx.boss.resume(ctx.schema, [older, newer])).affected).toBe(1)

    const states = Object.fromEntries((await ctx.boss.findJobs(ctx.schema)).map(job => [job.id, job.state]))
    expect(states).toEqual({ [older]: 'cancelled', [newer]: 'created', [holder]: 'completed' })
  })

  it('should skip a job whose throttle slot was taken while it was cancelled', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const throttled = { singletonSeconds: 3600, singletonKey: 'a' }
    const singletonOn = new Date(Date.UTC(2020, 0, 1))
    const first = await ctx.boss.send(ctx.schema, null, throttled)
    assertTruthy(first)
    await ctx.boss.cancel(ctx.schema, first)

    const second = await ctx.boss.send(ctx.schema, null, throttled)
    assertTruthy(second)
    const other = await ctx.boss.send(ctx.schema)
    assertTruthy(other)
    await ctx.boss.cancel(ctx.schema, other)

    // The two sends can fall on either side of an hour. This puts both jobs in one slot.
    const db = await helper.getDb()
    await db.executeSql(`UPDATE ${ctx.schema}.job SET singleton_on = $1 WHERE id = ANY($2::uuid[])`, [singletonOn, [first, second]])
    await db.close()

    const { affected } = await ctx.boss.resume(ctx.schema, [first, other])
    expect(affected).toBe(1)

    const states = Object.fromEntries((await ctx.boss.findJobs(ctx.schema)).map(job => [job.id, job.state]))
    expect(states).toEqual({ [first]: 'cancelled', [second]: 'created', [other]: 'created' })
  })

  it('should keep a resumed job past the retention window it had when cancelled', async function () {
    const clock = new TestClock()
    ctx.boss = await helper.start({ ...ctx.bossConfig, clock })

    const jobId = await ctx.boss.send(ctx.schema, null, { retentionSeconds: 600 })
    assertTruthy(jobId)
    await ctx.boss.cancel(ctx.schema, jobId)

    // A jump rather than a tick: nothing in between needs its timers fired, and ticking an hour
    // replays every interval timer of the instance, which outlasts the test timeout under load.
    await clock.setTime(clock.now() + 3_600_000)
    await ctx.boss.resume(ctx.schema, jobId)
    await clock.tick(60_000)
    await ctx.boss.supervise(ctx.schema)

    const [job] = await ctx.boss.fetch(ctx.schema)
    expect(job?.id).toBe(jobId)
  })

  helper.itPglite('should cancel and resume a pending job with custom connection', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobId = await ctx.boss.send(ctx.schema, null, { startAfter: 1 })

    expect(jobId).toBeTruthy()

    let callCount = 0
    const _db = await helper.getDb()
    const db = {
      // @ts-ignore
      async executeSql (sql, values) {
        callCount++
        // @ts-ignore
        return _db.pool.query(sql, values)
      }
    }

    assertTruthy(jobId)
    await ctx.boss.cancel(ctx.schema, jobId, { db })

    const job = await ctx.boss.getJobById(ctx.schema, jobId, { db })

    expect(job && job.state === 'cancelled').toBeTruthy()

    await ctx.boss.resume(ctx.schema, jobId, { db })

    const job2 = await ctx.boss.getJobById(ctx.schema, jobId, { db })

    expect(job2 && job2.state === 'created').toBeTruthy()
    expect(callCount).toBe(4)
  })
})
