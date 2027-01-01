import { expect } from 'vitest'
import * as helper from './testHelper.ts'
import { TestClock } from '../src/index.ts'
import { ctx } from './hooks.ts'

// Sends two debounced jobs halfway through a five-minute slot. Returns them in slot order.
async function debounceTwice (startAfter: number | string) {
  const clock = new TestClock('2026-01-01T12:02:30Z')
  ctx.boss = await helper.start({ ...ctx.bossConfig, clock })

  await ctx.boss.sendDebounced(ctx.schema, null, { startAfter }, 300)
  await ctx.boss.sendDebounced(ctx.schema, null, { startAfter }, 300)

  const jobs = await ctx.boss.findJobs(ctx.schema)
  return jobs.sort((a, b) => a.singletonOn!.getTime() - b.singletonOn!.getTime())
}

describe('throttle', function () {
  it('rejects invalid singleton intervals before creating jobs', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    for (const seconds of [0, -1, 1.5, NaN, Infinity, 2147483648]) {
      await expect(ctx.boss.send(ctx.schema, null, { singletonSeconds: seconds })).rejects.toThrow(/singletonSeconds/)
      await expect(ctx.boss.sendThrottled(ctx.schema, null, null, seconds)).rejects.toThrow(/singletonSeconds/)
      await expect(ctx.boss.sendDebounced(ctx.schema, null, null, seconds)).rejects.toThrow(/singletonSeconds/)
    }
    // JavaScript callers can omit the required interval.
    await expect(ctx.boss.sendThrottled(ctx.schema, null, null, undefined as any)).rejects.toThrow(/singletonSeconds/)
    await expect(ctx.boss.sendDebounced(ctx.schema, null, null, undefined as any)).rejects.toThrow(/singletonSeconds/)
    expect(await ctx.boss.findJobs(ctx.schema)).toHaveLength(0)
  })

  it('accepts an omitted singleton interval and the largest PostgreSQL integer', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await expect(ctx.boss.send(ctx.schema, null, { singletonSeconds: undefined })).resolves.toBeTruthy()
    await expect(ctx.boss.send(ctx.schema, null, { singletonSeconds: 2147483647 })).resolves.toBeTruthy()
  })

  it('should only create 1 job for interval', async function () {
    const clock = new TestClock()
    ctx.boss = await helper.start({ ...ctx.bossConfig, clock })

    const singletonSeconds = 2
    const sendCount = 4

    for (let i = 0; i < sendCount; i++) {
      await ctx.boss.send(ctx.schema, null, { singletonSeconds })
      await clock.tick(1000)
    }

    const { length } = await ctx.boss.fetch(ctx.schema, { batchSize: sendCount })

    expect(length < sendCount).toBeTruthy()
  })

  it('should process at most 1 job per second', async function () {
    const clock = new TestClock()
    ctx.boss = await helper.start({ ...ctx.bossConfig, clock })

    const singletonSeconds = 1
    const jobCount = 3
    const sendInterval = 100
    const assertTimeout = jobCount * 1000

    const sendCount = 0
    let processCount = 0

    ctx.boss.work(ctx.schema, async () => processCount++)

    for (let i = 0; i < sendCount; i++) {
      await ctx.boss.send(ctx.schema, null, { singletonSeconds })
      await clock.tick(sendInterval)
    }

    await clock.tick(assertTimeout)

    expect(processCount <= jobCount + 1).toBeTruthy()
  })

  it('should debounce', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobId = await ctx.boss.send(ctx.schema, null, { singletonSeconds: 300 })

    expect(jobId).toBeTruthy()

    const jobId2 = await ctx.boss.send(ctx.schema, null, { singletonSeconds: 300, singletonNextSlot: true })

    expect(jobId2).toBeTruthy()
  })

  it('should debounce via sendDebounced()', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    // Wide enough bucket that wall-clock jitter between sequential sends can't cross a
    // singleton_on time-slot boundary under heavy parallel-suite load (avoids flakiness).
    const seconds = 300

    const jobId = await ctx.boss.sendDebounced(ctx.schema, null, null, seconds)

    expect(jobId).toBeTruthy()

    const jobId2 = await ctx.boss.sendDebounced(ctx.schema, null, null, seconds)

    expect(jobId2).toBeTruthy()

    const jobId3 = await ctx.boss.sendDebounced(ctx.schema, null, null, seconds)

    expect(jobId3).toBe(null)
  })

  it('should keep a startAfter later than the next slot when debounced', async function () {
    const [held, next] = await debounceTwice('24 hours')

    expect(next.singletonOn!.getTime() - held.singletonOn!.getTime()).toBe(300_000)
    expect(next.startAfter).toEqual(new Date('2026-01-02T12:02:30Z'))
  })

  it('should wait for the next slot when a debounced startAfter is earlier', async function () {
    const [held, next] = await debounceTwice(1)

    expect(next.singletonOn!.getTime() - held.singletonOn!.getTime()).toBe(300_000)
    // The debounce delay ends one second into the next slot.
    expect(next.startAfter).toEqual(new Date('2026-01-01T12:05:01Z'))
  })

  it('should send debounced jobs with the same statement text whatever the delay', async function () {
    const clock = new TestClock('2026-01-01T12:02:30Z')
    ctx.boss = await helper.start({ ...ctx.bossConfig, clock })

    const statements: string[] = []
    const db = {
      executeSql: (text: string, values?: unknown[]) => {
        statements.push(text)
        return ctx.boss!.getDb().executeSql(text, values)
      }
    }

    await ctx.boss.send(ctx.schema, null, { singletonSeconds: 300 })
    await ctx.boss.sendDebounced(ctx.schema, null, { db }, 300)
    await clock.tick(20_000)
    await ctx.boss.sendDebounced(ctx.schema, null, { db }, 300)

    // Each send tries its own slot, then the next one.
    expect(statements).toHaveLength(4)
    expect(statements[3]).toBe(statements[1])
    expect(statements[1]).not.toBe(statements[0])
  })

  it('should reject 2nd request in the same time slot', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobId1 = await ctx.boss.send(ctx.schema, null, { singletonSeconds: 300 })

    expect(jobId1).toBeTruthy()

    const jobId2 = await ctx.boss.send(ctx.schema, null, { singletonSeconds: 300 })

    expect(jobId2).toBe(null)
  })

  it('should throttle via sendThrottled()', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    // Wide enough bucket that wall-clock jitter between the two sequential sends can't cross a
    // singleton_on time-slot boundary under heavy parallel-suite load (avoids flakiness).
    const seconds = 300

    const jobId1 = await ctx.boss.sendThrottled(ctx.schema, null, null, seconds)

    expect(jobId1).toBeTruthy()

    const jobId2 = await ctx.boss.sendThrottled(ctx.schema, null, null, seconds)

    expect(jobId2).toBe(null)
  })

  it('should not allow more than 1 complete job with the same key with an interval', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const singletonKey = 'a'
    // Wide bucket avoids a time-slot boundary crossing between the two sends under load.
    const singletonSeconds = 300

    await ctx.boss.send(ctx.schema, null, { singletonKey, singletonSeconds })
    const [job] = await ctx.boss.fetch(ctx.schema)

    await ctx.boss.complete(ctx.schema, job.id)

    const jobId = await ctx.boss.send(ctx.schema, null, { singletonKey, singletonSeconds })

    expect(jobId).toBe(null)
  })
})
