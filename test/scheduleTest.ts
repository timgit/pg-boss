import { delay } from '../src/tools.ts'
import { expect, vi } from 'vitest'
import Manager from '../src/manager.ts'
import { DateTime } from 'luxon'
import * as helper from './testHelper.ts'
import { PgBoss, TestClock } from '../src/index.ts'
import Timekeeper, { QUEUES } from '../src/timekeeper.ts'
import { systemClock } from '../src/clock.ts'
import { ctx } from './hooks.ts'
import { cursorManager } from './cursorManager.ts'

describe('schedule', function () {
  const cronConfig = () => ({
    ...ctx.bossConfig,
    clock: new TestClock(),
    cronMonitorIntervalSeconds: 1,
    schedule: true
  })

  // Drives the cron chain on a TestClock until `expected` jobs reach the queue: each one-second tick
  // fires the cron pass and waits for the statements it starts. A schedule owes nothing from before
  // it was stored, so the first job can be up to a minute away.
  async function runCronCycle (clock: TestClock, expected = 1) {
    for (let i = 0; i < 70; i++) {
      await clock.tick(1000)
      if ((await helper.countJobs(ctx.schema, 'job', 'name = $1', [ctx.schema])) >= expected) return
    }
    throw new Error(`cron did not enqueue ${expected} job(s)`)
  }

  it('should send job based on every minute expression', async function () {
    const config = cronConfig()

    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *')

    await runCronCycle(config.clock)

    const [job] = await ctx.boss.fetch(ctx.schema)

    expect(job).toBeTruthy()
  })

  it('runs scheduled jobs after retrying a failed scheduler start', async function () {
    const config = cronConfig()
    ctx.boss = new PgBoss(config)
    const spy = vi.spyOn(Manager.prototype, 'createQueue').mockRejectedValueOnce(new Error('queue creation failed'))

    try {
      await ctx.boss.start({ attempts: 2 })
      expect(spy).toHaveBeenNthCalledWith(1, QUEUES.SEND_IT)
      expect(spy).toHaveBeenNthCalledWith(2, QUEUES.SEND_IT)
    } finally {
      spy.mockRestore()
    }

    await ctx.boss.createQueue(ctx.schema)
    await ctx.boss.schedule(ctx.schema, '* * * * *')
    await runCronCycle(config.clock)

    const [job] = await ctx.boss.fetch(ctx.schema)
    expect(job).toBeTruthy()
  })

  it('should set job metadata correctly', async function () {
    const config = cronConfig()

    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *', {}, { retryLimit: 42, singletonSeconds: 5 })

    await runCronCycle(config.clock)

    const [job] = await ctx.boss.fetch(ctx.schema, { includeMetadata: true })

    expect(job).toBeTruthy()
    expect(job.retryLimit).toBe(42)
    expect(job.singletonOn).toBeTruthy()
  })

  it.each([
    { data: ['a', 'b'] },
    { data: [{ id: 1 }] },
    { data: [] }
  ])('should send the array $data as the job data', async function ({ data }) {
    const config = cronConfig()

    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *', data)

    const [schedule] = await ctx.boss.getSchedules(ctx.schema)
    expect(schedule.data).toEqual(data)

    await runCronCycle(config.clock)

    const [job] = await ctx.boss.fetch(ctx.schema)
    expect(job.data).toEqual(data)
  })

  it('should send a job whose throttle slot is taken to the next slot under singletonNextSlot', async function () {
    // 30 seconds into a 10-minute slot. The next minute's occurrence falls in the same slot. A clock
    // in the slot's last minute puts the occurrence in the next slot with no conflict to resolve.
    const config = { ...cronConfig(), clock: new TestClock(Math.floor(Date.now() / 600_000) * 600_000 + 30_000) }

    ctx.boss = await helper.start(config)

    // A job already holds the current 10-minute slot, so the scheduled one conflicts with it and
    // goes to the slot after, as send() sends it.
    await ctx.boss.send(ctx.schema, null, { singletonSeconds: 600 })
    await ctx.boss.schedule(ctx.schema, '* * * * *', null, { singletonSeconds: 600, singletonNextSlot: true })

    await runCronCycle(config.clock, 2)

    const jobs = await ctx.boss.findJobs(ctx.schema)
    const [held, next] = jobs.map(job => job.singletonOn!.getTime()).sort((a, b) => a - b)

    expect(jobs).toHaveLength(2)
    expect(next - held).toBe(600_000)
  })

  it('should fail to schedule a queue that does not exist', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await expect(async () => {
      await ctx.boss!.schedule(ctx.schema, '* * * * *')
    }).rejects.toThrow()
  })

  it('should send job based on every minute expression after a restart', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, schedule: false })

    await ctx.boss.schedule(ctx.schema, '* * * * *')

    await ctx.boss.stop({ graceful: false })

    const config = cronConfig()
    ctx.boss = await helper.start(config)

    await runCronCycle(config.clock)

    const [job] = await ctx.boss.fetch(ctx.schema)

    expect(job).toBeTruthy()

    await ctx.boss.stop({ graceful: false })
  })

  it('should remove previously scheduled job', async function () {
    const config = {
      ...ctx.bossConfig
    }
    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *')
    await ctx.boss.unschedule(ctx.schema)

    const scheduled = await ctx.boss.getSchedules()

    expect(scheduled.length).toBe(0)
  })

  it('should send job based on current minute in UTC', async function () {
    const config = cronConfig()

    ctx.boss = await helper.start(config)

    const nowUtc = DateTime.fromMillis(config.clock.now(), { zone: 'utc' })

    const currentMinute = nowUtc.minute
    const currentHour = nowUtc.hour

    const nextUtc = nowUtc.plus({ minutes: 1 })

    const nextMinute = nextUtc.minute
    const nextHour = nextUtc.hour

    // using current and next minute because the clock is ticking
    const minute = currentMinute === nextMinute ? currentMinute : `${currentMinute},${nextMinute}`
    const hour = currentHour === nextHour ? currentHour : `${currentHour},${nextHour}`

    const cron = `${minute} ${hour} * * *`

    await ctx.boss.schedule(ctx.schema, cron)

    await runCronCycle(config.clock)

    const [job] = await ctx.boss.fetch(ctx.schema)

    expect(job).toBeTruthy()
  })

  it('should send job based on current minute in a specified time zone', async function () {
    const config = cronConfig()

    ctx.boss = await helper.start(config)

    const tz = 'America/Los_Angeles'

    const nowLocal = DateTime.fromMillis(config.clock.now(), { zone: tz })

    const currentMinute = nowLocal.minute
    const currentHour = nowLocal.hour

    const nextLocal = nowLocal.plus({ minutes: 1 })

    const nextMinute = nextLocal.minute
    const nextHour = nextLocal.hour

    // using current and next minute because the clock is ticking
    const minute = currentMinute === nextMinute ? currentMinute : `${currentMinute},${nextMinute}`
    const hour = currentHour === nextHour ? currentHour : `${currentHour},${nextHour}`

    const cron = `${minute} ${hour} * * *`

    await ctx.boss.schedule(ctx.schema, cron, null, { tz })

    await runCronCycle(config.clock)

    const [job] = await ctx.boss.fetch(ctx.schema)

    expect(job).toBeTruthy()
  })

  it('should force a clock skew warning', async function () {
    const config = {
      ...ctx.bossConfig,
      schedule: true,
      __test__force_clock_skew_warning: true
    }

    // @ts-ignore
    ctx.boss = new PgBoss(config)

    let warningCount = 0

    ctx.boss.once('warning', (warning) => {
      expect(warning.type).toBe('clock_skew')
      expect(warning.message).toContain('Clock skew')
      warningCount++
    })

    await ctx.boss.start()

    expect(warningCount).toBe(1)
  })

  it('errors during clock skew monitoring should emit', async function () {
    const clock = new TestClock()
    const config = {
      ...ctx.bossConfig,
      clock,
      clockMonitorIntervalSeconds: 1,
      schedule: true,
      __test__force_clock_monitoring_error: 'pg-boss mock error: clock skew monitoring'
    }

    let errorCount = 0

    ctx.boss = new PgBoss(config)

    ctx.boss.on('error', error => {
      expect(error.message).toBe(config.__test__force_clock_monitoring_error)
      errorCount++
    })

    await ctx.boss.start()

    await clock.tick(2000)

    expect(errorCount).toBeGreaterThanOrEqual(1)
  })

  it('errors during cron monitoring should emit', async function () {
    const clock = new TestClock()
    const config = {
      ...ctx.bossConfig,
      clock,
      cronMonitorIntervalSeconds: 1,
      schedule: true,
      __test__force_cron_monitoring_error: 'pg-boss mock error: cron monitoring'
    }

    let errorCount = 0

    ctx.boss = new PgBoss(config)

    ctx.boss.on('error', error => {
      expect(error.message).toBe(config.__test__force_cron_monitoring_error)
      errorCount++
    })

    await ctx.boss.start()

    await clock.tick(2000)
    await helper.until(() => errorCount >= 1)
  })

  it('clock monitoring error handling works', async function () {
    const clock = new TestClock()
    const config = {
      ...ctx.bossConfig,
      clock,
      schedule: true,
      clockMonitorIntervalSeconds: 1,
      __test__force_clock_monitoring_error: 'pg-boss mock error: clock monitoring'
    }

    let errorCount = 0

    ctx.boss = new PgBoss(config)

    ctx.boss.on('error', (error) => {
      expect(error.message).toBe(config.__test__force_clock_monitoring_error)
      errorCount++
    })

    await ctx.boss.start()

    await clock.tick(4000)

    expect(errorCount).toBeGreaterThanOrEqual(1)
  })

  it('should accept a unique key to have more than one schedule per queue', async function () {
    const config = {
      ...ctx.bossConfig
    }

    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *', null, { key: 'a' })
    await ctx.boss.schedule(ctx.schema, '* * * * *', null, { key: 'b' })

    const schedules = await ctx.boss.getSchedules()

    expect(schedules.length).toBe(2)
  })

  it('should send jobs per unique key on the same cron', async function () {
    const config = cronConfig()

    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *', null, { key: 'a' })
    await ctx.boss.schedule(ctx.schema, '* * * * *', null, { key: 'b' })

    await runCronCycle(config.clock, 2)

    const jobs = await ctx.boss.fetch(ctx.schema, { batchSize: 2 })

    expect(jobs.length).toBe(2)
  })

  it('should update a schedule with a unique key', async function () {
    const config = {
      ...ctx.bossConfig
    }

    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *', null, { key: 'a' })
    await ctx.boss.schedule(ctx.schema, '0 1 * * *', null, { key: 'a' })

    const schedules = await ctx.boss.getSchedules()

    expect(schedules.length).toBe(1)
    expect(schedules[0].cron).toBe('0 1 * * *')
  })

  it('should update a schedule without a unique key', async function () {
    const config = {
      ...ctx.bossConfig
    }

    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *')
    await ctx.boss.schedule(ctx.schema, '0 1 * * *')

    const schedules = await ctx.boss.getSchedules()

    expect(schedules.length).toBe(1)
    expect(schedules[0].cron).toBe('0 1 * * *')
  })

  it('should remove a schedule using a unique key', async function () {
    const config = {
      ...ctx.bossConfig
    }

    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *', null, { key: 'a' })
    await ctx.boss.schedule(ctx.schema, '0 1 * * *', null, { key: 'b' })

    let schedules = await ctx.boss.getSchedules()

    expect(schedules.length).toBe(2)

    await ctx.boss.unschedule(ctx.schema, 'a')

    schedules = await ctx.boss.getSchedules()

    expect(schedules.length).toBe(1)
    expect(schedules[0].cron).toBe('0 1 * * *')
  })

  it('should get schedules filtered by a queue name', async function () {
    const config = {
      ...ctx.bossConfig
    }

    ctx.boss = await helper.start(config)

    const queue2 = ctx.bossConfig.schema + '2'

    await ctx.boss.createQueue(queue2)

    await ctx.boss.schedule(ctx.schema, '* * * * *')
    await ctx.boss.schedule(queue2, '0 1 * * *')

    let schedules = await ctx.boss.getSchedules()
    expect(schedules.length).toBe(2)

    schedules = await ctx.boss.getSchedules(queue2)

    expect(schedules.length).toBe(1)
    expect(schedules[0].cron).toBe('0 1 * * *')
  })

  it('should get schedules filtered by a queue name and key', async function () {
    const config = {
      ...ctx.bossConfig
    }

    ctx.boss = await helper.start(config)

    const key = 'a'
    const queue2 = ctx.bossConfig.schema + '2'

    await ctx.boss.createQueue(queue2)

    await ctx.boss.schedule(ctx.schema, '* * * * *')
    await ctx.boss.schedule(ctx.schema, '0 1 * * *', null, { key })
    await ctx.boss.schedule(queue2, '0 2 * * *')

    let schedules = await ctx.boss.getSchedules()
    expect(schedules.length).toBe(3)

    schedules = await ctx.boss.getSchedules(ctx.schema, key)

    expect(schedules.length).toBe(1)
    expect(schedules[0].cron).toBe('0 1 * * *')
  })

  it('should get all schedules for a queue regardless of key when no key is given', async function () {
    const config = {
      ...ctx.bossConfig
    }

    ctx.boss = await helper.start(config)

    const queue2 = ctx.bossConfig.schema + '2'

    await ctx.boss.createQueue(queue2)

    await ctx.boss.schedule(ctx.schema, '* * * * *', null, { key: 'a' })
    await ctx.boss.schedule(ctx.schema, '0 1 * * *', null, { key: 'b' })
    await ctx.boss.schedule(queue2, '0 2 * * *')

    const schedules = await ctx.boss.getSchedules(ctx.schema)

    expect(schedules.length).toBe(2)
    expect(schedules.every(s => s.name === ctx.schema)).toBeTruthy()
    expect(schedules.some(s => s.key === 'a')).toBeTruthy()
    expect(schedules.some(s => s.key === 'b')).toBeTruthy()
  })

  it('should get only the default-key schedule when key is explicitly empty', async function () {
    const config = {
      ...ctx.bossConfig
    }

    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *')
    await ctx.boss.schedule(ctx.schema, '0 1 * * *', null, { key: 'a' })

    const schedules = await ctx.boss.getSchedules(ctx.schema, '')

    expect(schedules.length).toBe(1)
    expect(schedules[0].cron).toBe('* * * * *')
  })

  it('a stored schedule with an unusable time zone does not stop other schedules from firing', async function () {
    const config = {
      ...ctx.bossConfig,
      cronMonitorIntervalSeconds: 1,
      schedule: true
    }

    ctx.boss = await helper.start(config)

    await ctx.boss.schedule(ctx.schema, '* * * * *')

    // A row as an earlier release would have left it: schedule() accepted the zone because
    // cron-parser only rejects it once a date is computed. Written directly, since schedule()
    // now refuses it.
    const broken = `${ctx.schema}_broken`
    await ctx.boss.createQueue(broken)

    const db = await helper.getDb()

    try {
      await db.executeSql(
        `INSERT INTO ${ctx.schema}.schedule (name, key, cron, timezone, data, options)
         VALUES ($1, '', '* * * * *', 'Mars/Phobos', null, '{}'::jsonb)`,
        [broken]
      )
      // A schedule owes nothing from before it was stored, so its cursor goes back a minute for the
      // occurrence due now to be owed.
      await db.executeSql(`UPDATE ${ctx.schema}.schedule SET sent_on = sent_on - interval '1 minute' WHERE name = $1`, [ctx.schema])
    } finally {
      await db.close()
    }

    // Poll rather than sleeping a fixed 4s: the chain is a cron pass and then a fetch, and a fixed
    // sleep is both slower in the common case and short on margin when CI is loaded.
    const deadline = Date.now() + 20_000
    let job

    while (!job && Date.now() < deadline) {
      ;[job] = await ctx.boss.fetch(ctx.schema)

      if (!job) {
        await delay(250)
      }
    }

    // the healthy schedule must still fire. It did not before, because evaluating the broken row
    // threw straight out of the cron pass
    expect(job).toBeTruthy()
  })
})

// Pure unit tests for the clock-domain logic. No database or running instance needed.
describe('timekeeper clock domain', function () {
  // `manager` is only supplied by the tests that drive onSendIt; the clock-domain methods never
  // touch it. Statements land on `db.executed` so those tests can assert what was written without
  // changing the return shape the rest of the block relies on.
  function makeTk (dbTimeOffsetMs: number, config: object = {}, manager: object = {}) {
    const executed: { sql: string, values?: unknown[] }[] = []
    const db = {
      executed,
      executeSql: async (sql: string, values?: unknown[]) => {
        executed.push({ sql, values })
        return { rows: [{ time: String(Date.now() + dbTimeOffsetMs) }] }
      }
    }
    return new Timekeeper(db as any, manager as any, { schema: 'test', clock: systemClock, ...config } as any)
  }

  /** How many clock skew readings a stub-backed timekeeper has taken. */
  function skewChecks (tk: InstanceType<typeof Timekeeper>): number {
    return (tk.db as any).executed.filter((e: { sql: string }) => e.sql.includes('as time')).length
  }

  // A manager whose send() walks the given script, one entry per job in the batch. An Error entry
  // rejects that job's forward, which is what separates a partial batch failure from a total one.
  function sendingManager (script: (string | null | Error)[]) {
    let index = 0

    return {
      send: async () => {
        const result = script[index++]

        if (result instanceof Error) {
          throw result
        }

        return result ?? null
      }
    }
  }

  // The (name, key, jobId) batches handed to the annotating statement, one entry per call.
  function firedIn (tk: Timekeeper) {
    const executed = (tk.db as any).executed as { sql: string, values?: unknown[] }[]

    return executed
      .filter(({ sql }) => sql.includes('last_job_id'))
      .map(({ values }) => JSON.parse(values![0] as string))
  }

  // A send-it job as the cron pass writes it. Omitting `key` reproduces a payload queued by a
  // pre-12.30.0 instance, which carried no way to attribute the job back to a schedule row.
  const scheduled = (name: string, key?: string) =>
    ({ data: key === undefined ? { name, data: null, options: {} } : { name, key, data: null, options: {} } })

  it('cacheClockSkew keeps the last-known-good skew when the time query fails', async function () {
    const tk = makeTk(30_000) // db ~30s ahead (below the 60s warning threshold)
    await tk.cacheClockSkew()
    expect(tk.clockSkew).toBeGreaterThan(20_000)

    const good = tk.clockSkew

    tk.on('error', () => {}) // swallow the emitted error so it doesn't crash the process
    ;(tk.config as any).__test__force_clock_monitoring_error = 'boom'

    await tk.cacheClockSkew()

    // must NOT be clobbered back to 0
    expect(tk.clockSkew).toBe(good)
  })

  it('names the direction a skewed database clock runs in', async function () {
    // The warning tells an operator which of the two machines to look at, so the sign of the skew
    // has to survive into the message: a database clock behind the local one is slower, ahead of it
    // faster. Forced rather than waited for, since the threshold is a full minute of real skew.
    const directions: string[] = []

    for (const offset of [90_000, -90_000]) {
      const tk = makeTk(offset, { __test__force_clock_skew_warning: true })

      tk.on('warning', (warning: any) => directions.push(warning.data.direction))

      await tk.cacheClockSkew()
    }

    expect(directions).toEqual(['slower', 'faster'])
  })

  it('runs one clock skew check at a time', async function () {
    // cacheClockSkew() is public as well as timer-driven, and stop() waits on the in-flight flag:
    // two overlapping checks would have the first to finish clear it and let stop() return while
    // the second still held a connection.
    const tk = makeTk(0, { __test__delay_clock_skew_ms: 50 })

    await Promise.all([tk.cacheClockSkew(), tk.cacheClockSkew(), tk.cacheClockSkew()])

    expect(skewChecks(tk)).toBe(1)
    expect(tk.checkingSkew).toBe(false)
  })

  it('leaves the in-flight flag set when a cron pass is skipped', async function () {
    // The pass that is running owns the flag until it finishes. An attempt that finds it set
    // returns without doing anything, and clearing it there would tell the next attempt that
    // nothing is in flight, and let stop() return while the first pass is still going.
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const db = {
      executeSql: async (sql: string) => {
        // The claim is the first statement of a pass, so holding it holds the pass
        if (sql.includes('priorCronOn')) await gate
        return { rows: [{ time: String(Date.now()) }] }
      }
    }
    const manager = { createQueue: async () => {}, work: async () => {}, offWork: async () => {} }
    const tk = new Timekeeper(db as any, manager as any, {
      schema: 'test',
      clock: systemClock,
      // far enough out that neither timer fires: the only passes here are the one start() runs
      // and the one this test calls by hand
      cronMonitorIntervalSeconds: 600,
      clockMonitorIntervalSeconds: 600
    } as any)

    // Released and stopped on a failed assertion too, or the pass stays parked on the gate
    try {
      await tk.start()

      while (!tk.timekeeping) {
        await delay(10)
      }

      await tk.onCron()

      expect(tk.timekeeping).toBe(true)
    } finally {
      release()
      await tk.stop()
    }

    expect(tk.timekeeping).toBe(false)
  })

  it('schedules the next clock skew check from the end of the last one', async function () {
    // The check chains a timeout rather than repeating on an interval, so a round trip that runs
    // long costs its own duration instead of having the next check fire on top of it. What that
    // must not do is stop: a chain that fails to re-arm leaves the instance reading a skew from
    // whenever it last managed one, with nothing to say it has gone stale.
    const clock = new TestClock()
    const tk = makeTk(0, {
      clock,
      clockMonitorIntervalSeconds: 1,
      // far enough out that no tick below reaches it, so the only timer in play is the skew one
      cronMonitorIntervalSeconds: 600
    }, { createQueue: async () => {}, work: async () => {}, offWork: async () => {} })

    // The cron pass is not what is under test here and has no real database to run against
    tk.on('error', () => {})
    ;(tk as any).cron = async () => {}

    try {
      await tk.start()

      // start() takes the first reading itself, before it arms anything
      expect(skewChecks(tk)).toBe(1)

      for (let i = 2; i <= 4; i++) {
        await clock.tick(1000)
        await helper.until(() => skewChecks(tk) === i)
      }
    } finally {
      await tk.stop()
    }

    // Nothing left armed to fire after the instance stopped
    const stopped = skewChecks(tk)

    await clock.tick(10_000)

    expect(skewChecks(tk)).toBe(stopped)
  })

  it('ignores a second start, so nothing is left polling after stop', async function () {
    // Without the guard the second start arms a second cron timer and a second skew chain over the
    // fields holding the first. stop() clears the fields it can see, and the orphans keep polling
    // for the life of the process.
    const clock = new TestClock()
    const tk = makeTk(0, {
      clock,
      clockMonitorIntervalSeconds: 1,
      // far enough out that no tick below reaches it, so the skew chain is the only timer in play
      cronMonitorIntervalSeconds: 600
    }, { createQueue: async () => {}, work: async () => {}, offWork: async () => {} })

    tk.on('error', () => {})
    ;(tk as any).cron = async () => {}

    await tk.start()
    await tk.start()

    // start() takes a reading of its own, so a second one that ran would show up here
    expect(skewChecks(tk)).toBe(1)

    await tk.stop()

    const afterStop = skewChecks(tk)

    await clock.tick(5000)

    // and nothing the second start armed is still polling behind stop()
    expect(skewChecks(tk)).toBe(afterStop)
  })

  it('stops cleanly when neither monitor was ever started', async function () {
    // stop() on an instance that never reached start(), which is what a failed boot unwinds
    // through: there is no interval to clear and nothing to throw over.
    const tk = makeTk(0, {}, { offWork: async () => {} })

    // An instance starts life stopped, so the flag has to be cleared for stop() to do any work at
    // all rather than take its already-stopped early return.
    ;(tk as any).stopped = false

    await tk.stop()

    expect((tk as any).stopped).toBe(true)
  })

  it('reports a schedule write that failed for a reason other than a missing queue', async function () {
    // The foreign key is rewritten into "Queue not found" because that is the one failure a caller
    // causes; anything else is the database's own message and is handed back untouched.
    const tk = makeTk(0)

    ;(tk.db as any).executeSql = async () => { throw new Error('deadlock detected') }

    await expect(tk.schedule('q', '0 3 * * *', null, {})).rejects.toThrow('deadlock detected')
  })

  it('shouldSendIt fires within the window even when the database clock is far ahead', function () {
    const tk = makeTk(0)
    tk.clockSkew = 120_000 // db 2 minutes ahead of local

    // an every-minute cron: the previous boundary is always < 60s before database time regardless
    // of skew. Computing prev() from the local clock (the old bug) would push prevDiff past 60 and
    // silently kill scheduling.
    expect(tk.shouldSendIt('* * * * *', 'UTC')).toBe(true)
  })

  it('shouldSendIt does not fire when the previous occurrence is well outside the window', function () {
    const tk = makeTk(0)
    tk.clockSkew = 120_000

    // a yearly cron: the previous Jan-1 midnight is (except in the 60s after New Year UTC) far more
    // than 60s ago, so it must not fire, proving the window check isn't simply always-true.
    expect(tk.shouldSendIt('0 0 1 1 *', 'UTC')).toBe(false)
  })

  it('onSendIt emits an error when a forwarded cron send fails', async function () {
    const tk = makeTk(0)
    // a manager whose send always rejects
    ;(tk as any).manager = { send: async () => { throw new Error('forward failed') } }

    const errors: any[] = []
    tk.on('error', (e: any) => errors.push(e))

    // discarding allSettled results would drop this occurrence silently; it must emit instead
    await (tk as any).onSendIt([{ data: { name: 'q', data: null, options: {} } }])

    expect(errors.some(e => e.message === 'forward failed')).toBe(true)
  })

  it('onSendIt sends without the schedule-only options', async function () {
    const sent: any[] = []
    const tk = makeTk(0, {}, { send: async (request: any) => { sent.push(request); return null } })

    await (tk as any).onSendIt([{ data: { name: 'q', key: '', data: null, options: { missed: 'once', precision: 'second', priority: 3 } } }])

    expect(sent.map(request => request.options)).toEqual([{ priority: 3 }])
  })

  it('onSendIt skips a payload queued before the schedule key was carried', async function () {
    const tk = makeTk(0, {}, sendingManager(['00000000-0000-0000-0000-000000000001']))

    await (tk as any).onSendIt([scheduled('q')])

    expect(firedIn(tk)).toEqual([])
  })

  it('onSendIt skips an occurrence a queue policy dropped', async function () {
    const tk = makeTk(0, {}, sendingManager([null]))

    await (tk as any).onSendIt([scheduled('q', '')])

    expect(firedIn(tk)).toEqual([])
  })

  it('onSendIt records a whole batch of fired schedules in one statement', async function () {
    const ids = [
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002',
      '00000000-0000-0000-0000-000000000003'
    ]
    const tk = makeTk(0, {}, sendingManager(ids))

    await (tk as any).onSendIt([scheduled('q', 'a'), scheduled('q', 'b'), scheduled('r', '')])

    expect(firedIn(tk)).toEqual([[
      { name: 'q', key: 'a', jobId: ids[0] },
      { name: 'q', key: 'b', jobId: ids[1] },
      { name: 'r', key: '', jobId: ids[2] }
    ]])
  })

  it('onSendIt keeps the results aligned when only part of a batch fails to send', async function () {
    const id = '00000000-0000-0000-0000-000000000002'
    const tk = makeTk(0, {}, sendingManager([new Error('forward failed'), id]))

    tk.on('error', () => {})

    // The surviving key must be attributed to its own job. Filtering the settled results before
    // pairing them with the batch would shift every key after a rejection by one and quietly
    // stamp the wrong schedule row.
    await (tk as any).onSendIt([scheduled('q', 'a'), scheduled('q', 'b')])

    expect(firedIn(tk)).toEqual([[{ name: 'q', key: 'b', jobId: id }]])
  })

  it('onSendIt records the latest occurrence when a batch spans two fires of one schedule', async function () {
    const ids = [
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000002'
    ]
    const tk = makeTk(0, {}, sendingManager(ids))

    // A worker that fell behind can pick up two minute buckets for the same schedule at once.
    // Handing both to the UPDATE would let postgres choose either source row, so the batch is
    // deduplicated down to the last occurrence before it reaches SQL.
    await (tk as any).onSendIt([scheduled('q', 'a'), scheduled('q', 'a')])

    expect(firedIn(tk)).toEqual([[{ name: 'q', key: 'a', jobId: ids[1] }]])
  })

  it('onSendIt names the schedules when their last job id cannot be recorded', async function () {
    const tk = makeTk(0, {}, sendingManager(['00000000-0000-0000-0000-000000000001']))

    ;(tk.db as any).executeSql = async () => { throw new Error('boom') }

    const errors: any[] = []
    tk.on('error', err => errors.push(err))

    await (tk as any).onSendIt([scheduled('q', 'a')])

    expect(errors.length).toBe(1)
    expect(errors[0].message).toMatch(/"q" \(key "a"\)/)
    expect(errors[0].message).toMatch(/boom/)
    expect(errors[0].cause.message).toBe('boom')
  })

  it('onSendIt survives a failed annotation with no error listener attached', async function () {
    const tk = makeTk(0, {}, sendingManager(['00000000-0000-0000-0000-000000000001']))

    ;(tk.db as any).executeSql = async () => { throw new Error('boom') }

    // Node throws on an 'error' event with no listener, and index.ts re-promotes this one onto the
    // PgBoss instance. Letting that escape would fail the send-it job and replay the batch, so the
    // cron occurrence would be sent a second time over a bookkeeping failure.
    await expect((tk as any).onSendIt([scheduled('q', 'a')])).resolves.toBeUndefined()
  })

  it('schedule() rejects a time zone postgres-style cron parsing does not validate', async function () {
    const tk = makeTk(0)

    // cron-parser accepts any string as `tz` at parse time and only fails later, when a date is
    // actually computed. A typo therefore used to be stored happily and detonate on the cron pass.
    await expect(tk.schedule('q', '* * * * *', null, { tz: 'America/New_Yrok' })).rejects.toThrow(/time zone/i)
  })

  it('schedule() rejects an empty, blank or missing cron expression rather than read it as every minute', async function () {
    const tk = makeTk(0)

    for (const expression of ['', ' ', '   ', '\t', undefined, null, 5, ['FREQ=DAILY']] as any[]) {
      await expect(tk.schedule('q', expression)).rejects.toThrow('cron expression must be a non-empty string')
    }

    // and an ordinary expression is still stored
    await expect(tk.schedule('q', '* * * * *')).resolves.toBeUndefined()
  })

  it('schedule() rejects a cron expression with a hash token', async function () {
    const tk = makeTk(0)

    await expect(tk.schedule('q', 'H * * * *')).rejects.toThrow('cron expression must not use hash (H) tokens')
    await expect(tk.schedule('q', 'H * * * * *', null, { precision: 'second' })).rejects.toThrow('cron expression must not use hash (H) tokens')
  })

  it('schedule() reports a bad cron expression as a cron error even when the time zone is also bad', async function () {
    const tk = makeTk(0)

    // The expression is validated before the zone, so the more specific error wins. This ordering
    // is load-bearing: reversed, a typo in both would be reported only as a time zone problem and
    // the expression would still be broken after the user fixed the zone.
    await expect(tk.schedule('q', 'not a cron', null, { tz: 'Mars/Phobos' })).rejects.toThrow(/Invalid characters/)

    // and a valid expression with a bad zone still reports the zone
    await expect(tk.schedule('q', '* * * * *', null, { tz: 'Mars/Phobos' })).rejects.toThrow(/time zone/i)
  })

  it('schedule() still accepts the time zone spellings that already worked', async function () {
    const tk = makeTk(0)

    for (const tz of ['UTC', 'utc', 'America/New_York', 'EST5EDT', '+05:30', 'Etc/GMT+3']) {
      await expect(tk.schedule('q', '* * * * *', null, { tz })).resolves.toBeUndefined()
    }

    // omitting tz entirely keeps defaulting to UTC
    await expect(tk.schedule('q', '* * * * *')).resolves.toBeUndefined()
  })

  it('schedule() reads a falsy time zone as none given rather than refusing it', async function () {
    const tk = makeTk(0)
    const db = (tk as any).db

    // A destructuring default only covers `undefined`, so a zone threaded out of a config object or
    // read back off the nullable timezone column arrives here as null. Every one of these was
    // accepted before zones were validated, and what the author meant by all of them is documented
    // as UTC, so the row is stored with the zone the docs promise instead of throwing on a value
    // that used to work.
    for (const tz of [null, undefined, '', 0]) {
      await expect(tk.schedule('q', '* * * * *', null, { tz } as any)).resolves.toBeUndefined()

      const { values } = db.executed[db.executed.length - 1]

      expect(values[4]).toBe('UTC')
    }

    // A zone that says something, and says something unusable, still throws.
    await expect(tk.schedule('q', '* * * * *', null, { tz: 'Mars/Phobos' })).rejects.toThrow(/time zone/i)
    await expect(tk.schedule('q', '* * * * *', null, { tz: {} } as any)).rejects.toThrow(/time zone/i)
  })

  it('one unusable schedule row does not stop every other schedule from firing', async function () {
    const tk = makeTk(0)
    ;(tk as any).stopped = false

    const inserted: any[] = []
    ;(tk as any).manager = cursorManager(inserted).manager

    // A row that predates validation (or was written straight to the table) carries a time zone
    // that throws once prev() computes a date. It must be skipped, not allowed to abort the pass:
    // cron() filtered every schedule through one shouldSendIt() call, so this single row silently
    // stopped scheduling for every queue in the whole deployment, on every pass, forever.
    ;(tk as any).getSchedules = async () => ([
      { name: 'broken', key: '', data: null, options: {}, kind: 'cron', cron: '* * * * *', timezone: 'Mars/Phobos' },
      { name: 'healthy', key: '', data: null, options: {}, kind: 'cron', cron: '* * * * *', timezone: 'UTC' }
    ])

    const warnings: any[] = []
    tk.on('warning', (w: any) => warnings.push(w))
    tk.on('error', () => {}) // must not be needed, but don't crash the run if it is

    await tk.cron()

    expect(inserted.length).toBe(1)
    expect(inserted[0].singletonKey).toBe('healthy__')

    // and the operator has to be told which schedule is broken, or it stays invisible
    expect(warnings.length).toBe(1)
    expect(warnings[0].message).toMatch(/broken/)
  })

  it('sends an occurrence landing exactly on the pass clock', async function () {
    // The due window is (databaseTime - 60s, databaseTime], and cron-parser's prev() answers
    // strictly before its reference date. Reading it at databaseTime therefore stepped back past an
    // occurrence sitting exactly on databaseTime to the one a minute earlier, which is the window's
    // own excluded lower bound, so the pass sent nothing at all: not a late job, no job. It needs a
    // pass whose clock reads a whole minute, which is roughly one run in sixty thousand, so it
    // surfaced only as an occasional empty pass in CI. The rrule branch never had it.
    for (const offsetMs of [0, -1, 1]) {
      const tk = makeTk(0)
      ;(tk as any).stopped = false

      const inserted: any[] = []
      ;(tk as any).manager = cursorManager(inserted).manager
      ;(tk as any).getSchedules = async () => ([
        { name: 'report', key: 'daily', data: null, options: {}, cron: '* * * * *', timezone: 'UTC' }
      ])

      // databaseTime is clock.now() + clockSkew, so the skew is what pins the pass to the boundary.
      const now = Date.now()
      tk.clockSkew = Math.ceil(now / 60_000) * 60_000 - now + offsetMs

      await tk.cron()

      expect(inserted.length, `offset ${offsetMs}ms from the minute`).toBe(1)
    }
  })

  it('cron() keeps two schedules apart when their name and key run together', async function () {
    const tk = makeTk(0)
    ;(tk as any).stopped = false

    const inserted: any[] = []
    ;(tk as any).manager = cursorManager(inserted).manager

    // Underscores are legal in both a queue name and a schedule key, so the raw `${name}__${key}`
    // handed these two rows the same singleton key and the 60s window dropped whichever lost the
    // race: one schedule never fired, and so never recorded a last job id either.
    ;(tk as any).getSchedules = async () => ([
      { name: 'report_', key: 'daily', data: null, options: {}, cron: '* * * * *', timezone: 'UTC' },
      { name: 'report', key: '_daily', data: null, options: {}, cron: '* * * * *', timezone: 'UTC' },
      { name: 'report', key: 'daily', data: null, options: {}, cron: '* * * * *', timezone: 'UTC' }
    ])

    await tk.cron()

    const keys = inserted.map(({ singletonKey }) => singletonKey)

    expect(keys.length).toBe(3)
    expect(new Set(keys).size).toBe(3)

    // And the key is what every release has written for a name carrying no underscore, which is
    // what keeps a rolling upgrade from filing one occurrence twice: only the pairs that already
    // collide today move.
    expect(keys).toContain('report__daily')
  })

  it('an unusable schedule row warns once, not on every pass', async function () {
    const tk = makeTk(0)
    ;(tk as any).stopped = false
    ;(tk as any).manager = cursorManager().manager
    ;(tk as any).getSchedules = async () => ([
      { name: 'broken', key: '', data: null, options: {}, kind: 'cron', cron: '* * * * *', timezone: 'Mars/Phobos' }
    ])

    const warnings: any[] = []
    tk.on('warning', (w: any) => warnings.push(w))

    // Every other warning type describes something that clears itself, skew converges, a backlog
    // drains, a slow query is a one-off. A bad schedule row sits there until a human edits it, so
    // warning per pass would persist a row every cronMonitorIntervalSeconds for as long as it
    // stayed broken, kept for a year under the default warningRetentionDays.
    for (let i = 0; i < 5; i++) {
      await tk.cron()
    }

    expect(warnings.length).toBe(1)
  })

  // schedule() refuses an empty expression (#947), but a row stored before it did is still in the
  // table, and cron-parser reads one as every minute.
  it('a stored schedule with an empty expression is skipped with a warning instead of firing every minute', async function () {
    const jobs: any[] = []
    const tk = makeTk(0)
    ;(tk as any).stopped = false
    ;(tk as any).manager = cursorManager([], jobs).manager
    ;(tk as any).getSchedules = async () => ([
      { name: 'empty', key: '', data: null, options: {}, kind: 'cron', cron: '', timezone: 'UTC' },
      { name: 'blank', key: '', data: null, options: {}, kind: 'cron', cron: '  ', timezone: 'UTC' },
      { name: 'healthy', key: '', data: null, options: {}, kind: 'cron', cron: '* * * * *', timezone: 'UTC' }
    ])

    const warnings: any[] = []
    tk.on('warning', (w: any) => warnings.push(w))

    await tk.cron()

    expect(jobs.map(job => job.name)).toEqual(['healthy'])
    expect(warnings.map(w => w.data.queue).sort()).toEqual(['blank', 'empty'])
    expect(warnings.every(w => w.message.includes('cron expression must be a non-empty string'))).toBe(true)
  })

  // A row stored before schedule() refused hash tokens is still in the table. The second-precision
  // row must not reach the per-second cache, which parses its expression once for the lease.
  it('a stored schedule with a hash token is skipped with a warning under either precision', async function () {
    const jobs: any[] = []
    const tk = makeTk(0)
    ;(tk as any).stopped = false
    ;(tk as any).manager = cursorManager([], jobs).manager
    ;(tk as any).getSchedules = async () => ([
      { name: 'minute', key: '', data: null, options: {}, kind: 'cron', cron: 'H * * * *', timezone: 'UTC' },
      { name: 'second', key: '', data: null, options: { precision: 'second' }, kind: 'cron', cron: 'H * * * * *', timezone: 'UTC' },
      { name: 'healthy', key: '', data: null, options: {}, kind: 'cron', cron: '* * * * *', timezone: 'UTC' }
    ])

    const warnings: any[] = []
    tk.on('warning', (w: any) => warnings.push(w))

    await tk.cron()

    expect(jobs.map(job => job.name)).toEqual(['healthy'])
    expect(warnings.map(w => w.data.queue).sort()).toEqual(['minute', 'second'])
    expect(warnings.every(w => w.message.includes('cron expression must not use hash (H) tokens'))).toBe(true)
  })

  it('a repaired schedule row warns again if it breaks a second time', async function () {
    const tk = makeTk(0)
    ;(tk as any).stopped = false
    ;(tk as any).manager = cursorManager().manager

    let timezone = 'Mars/Phobos'
    ;(tk as any).getSchedules = async () => ([
      { name: 'broken', key: '', data: null, options: {}, kind: 'cron', cron: '* * * * *', timezone }
    ])

    const warnings: any[] = []
    tk.on('warning', (w: any) => warnings.push(w))

    await tk.cron()
    await tk.cron()
    expect(warnings.length).toBe(1)

    // fixed: the row drops out of the warned set, so the suppression must not outlive it
    timezone = 'UTC'
    await tk.cron()
    expect(warnings.length).toBe(1)

    // broken again. A fresh occurrence the operator has not seen
    timezone = 'Mars/Phobos'
    await tk.cron()
    expect(warnings.length).toBe(2)
  })

  it('editing an unusable schedule row into a different unusable state warns again', async function () {
    const tk = makeTk(0)
    ;(tk as any).stopped = false
    ;(tk as any).manager = cursorManager().manager

    let timezone = 'Mars/Phobos'
    ;(tk as any).getSchedules = async () => ([
      { name: 'broken', key: '', data: null, options: {}, kind: 'cron', cron: '* * * * *', timezone }
    ])

    const warnings: any[] = []
    tk.on('warning', (w: any) => warnings.push(w))

    await tk.cron()

    // suppression keys on the whole row, so a failed repair attempt is reported rather than
    // swallowed as "already warned about that queue"
    timezone = 'America/New_Yrok'
    await tk.cron()

    expect(warnings.length).toBe(2)
    expect(warnings[1].data.timezone).toBe('America/New_Yrok')
  })

  it('start() re-surfaces a schedule row nobody has fixed', async function () {
    const tk = makeTk(0)
    ;(tk as any).stopped = false
    ;(tk as any).manager = cursorManager().manager
    ;(tk as any).getSchedules = async () => ([
      { name: 'broken', key: '', data: null, options: {}, kind: 'cron', cron: '* * * * *', timezone: 'Mars/Phobos' }
    ])

    const warnings: any[] = []
    tk.on('warning', (w: any) => warnings.push(w))

    await tk.cron()
    expect(warnings.length).toBe(1)

    // The suppression is per-instance and deliberately does not survive a restart: a redeploy is
    // exactly when an operator is looking, and an unfixed row should say so again.
    ;(tk as any).warnedSchedules.clear()

    await tk.cron()

    expect(warnings.length).toBe(2)
  })
})
