import { expect, vi } from 'vitest'
import * as helper from './testHelper.ts'
import { randomUUID } from 'node:crypto'
import { PgBoss, TestClock } from '../src/index.ts'
import Manager from '../src/manager.ts'
import Timekeeper from '../src/timekeeper.ts'
import { delay } from '../src/tools.ts'
import * as plans from '../src/plans.ts'
import { ctx } from './hooks.ts'

describe('ops', function () {
  it('should emit error in worker', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__throw_worker: true })

    await ctx.boss.send(ctx.schema)
    await ctx.boss.work(ctx.schema, async () => {})

    await new Promise(resolve => ctx.boss!.once('error', resolve))
  })

  it('should return null from getJobById if not found', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobId = await ctx.boss.getJobById(ctx.schema, randomUUID())

    expect(jobId).toBeFalsy()
  })

  it('should force stop', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await ctx.boss.stop({ graceful: false })
  })

  helper.itPglite('should close the connection pool', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await ctx.boss.stop({ graceful: false })

    // @ts-ignore
    expect(ctx.boss.getDb().pool.totalCount).toBe(0)
  })

  helper.itPglite('should close the connection pool gracefully', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await ctx.boss.stop()

    // @ts-ignore
    expect(ctx.boss.getDb().pool.totalCount).toBe(0)
  })

  it('should not close the connection pool after stop with close option', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await ctx.boss.stop({ close: false })

    const jobId = await ctx.boss.send(ctx.schema)
    const [job] = await ctx.boss.fetch(ctx.schema)

    expect(jobId).toBe(job.id)
  })

  helper.itPglite('should close the connection pool on a stop after stop with close: false', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await ctx.boss.stop({ close: false })

    // the pool stays open, which is the documented point of close: false
    await ctx.boss.send(ctx.schema)

    await ctx.boss.stop()

    // @ts-ignore
    expect(ctx.boss.getDb().pool.totalCount).toBe(0)
  })

  helper.itPglite('should not resolve a concurrent stop() before the pool from a close: false stop is closed', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await ctx.boss.stop({ close: false })

    // @ts-ignore
    const pool = ctx.boss.getDb().pool

    // keep one connection busy so pool.end() has something to drain. pg-pool hands an idle client
    // out on the next tick, so wait until the query holds it before stopping
    const acquired = new Promise(resolve => pool.once('acquire', resolve))
    const busy = ctx.boss.getDb().executeSql('select pg_sleep(0.5)')
    await acquired

    const first = ctx.boss.stop()
    const second = ctx.boss.stop()

    await second

    // read before the remaining awaits, asserted after them: a failing expect between the two
    // would leave first and busy unawaited and stack an unhandled rejection on the failure
    const totalCountAfterSecond = pool.totalCount

    await first
    await busy

    // the second caller must wait for the close, not fall through to the stopped guard
    expect(totalCountAfterSecond).toBe(0)
  })

  it('should do nothing when stop() is called again after the pool was closed', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    let stoppedCount = 0
    ctx.boss.on('stopped', () => { stoppedCount++ })

    await ctx.boss.stop({ close: false })
    await ctx.boss.stop()
    await ctx.boss.stop()

    // the third call has nothing left to close and must not shut anything down again
    expect(stoppedCount).toBe(1)
  })

  helper.itPglite('should not close the connection pool when the second stop also passes close: false', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    let stoppedCount = 0
    ctx.boss.on('stopped', () => { stoppedCount++ })

    await ctx.boss.stop({ close: false })
    await ctx.boss.stop({ close: false })

    // the second stop did nothing: the pool is still usable and nothing was shut down again
    await ctx.boss.send(ctx.schema)
    expect(stoppedCount).toBe(1)

    // @ts-ignore
    expect(ctx.boss.getDb().pool.totalCount).toBeGreaterThan(0)
  })

  it('should do nothing when stopping an instance that was never started', async function () {
    // #stopped is true from the constructor, so the close branch is evaluated before the pool
    // exists. It is not taken: the instance was never opened, and that guard is what keeps the
    // close off a pool that is still undefined
    const boss = new PgBoss(ctx.bossConfig)

    let stoppedCount = 0
    boss.on('stopped', () => { stoppedCount++ })

    await boss.stop()

    expect(stoppedCount).toBe(0)
  })

  it('should stop a worker on an internal queue and stop only once', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    let stoppedCount = 0
    ctx.boss.on('stopped', () => { stoppedCount++ })

    await ctx.boss.createQueue('__pgboss__send-it')
    await ctx.boss.work('__pgboss__send-it', { pollingIntervalSeconds: 0.5 }, async () => {})
    expect(ctx.boss.getWipData({ includeInternal: true }).length).toBe(1)

    await ctx.boss.stop({ close: false })
    await ctx.boss.stop({ close: false })

    expect(ctx.boss.getWipData({ includeInternal: true })).toEqual([])
    expect(stoppedCount).toBe(1)
  })

  it('should drain workers registered before start() and leave the adapter usable', async function () {
    const owner = ctx.boss = await helper.start(ctx.bossConfig)
    const db = owner.getDb()
    const boss = new PgBoss({ ...ctx.bossConfig, db: { executeSql: (sql, values) => db.executeSql(sql, values) } })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const stopped = vi.fn()
    boss.on('stopped', stopped)

    try {
      const id = await owner.send(ctx.schema)
      helper.assertTruthy(id)
      await boss.work(ctx.schema, async () => {
        entered.resolve()
        await release.promise
      })
      await entered.promise
      const stopping = boss.stop()
      release.resolve()
      await stopping
      await boss.stop()

      expect(boss.getWipData()).toEqual([])
      expect(stopped).toHaveBeenCalledTimes(1)
      expect((await owner.getJobById(ctx.schema, id))?.state).toBe('completed')

      const next = await owner.send(ctx.schema)
      helper.assertTruthy(next)
      await boss.start()
      await boss.work(ctx.schema, async () => {})
      await boss.drain(ctx.schema)
      expect((await owner.getJobById(ctx.schema, next))?.state).toBe('completed')
    } finally {
      release.resolve()
      await boss.offWork(ctx.schema)
      await boss.stop()
    }
  })

  helper.itPglite('should discard a pre-start registration that finishes after restart', async function () {
    const owner = ctx.boss = await helper.start(ctx.bossConfig)
    const db = owner.getDb()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let blocked = false
    const boss = new PgBoss({
      ...ctx.bossConfig,
      db: {
        beginTransaction: () => db.beginTransaction!(),
        async executeSql (sql, values) {
          if (!blocked) {
            blocked = true
            entered.resolve()
            await release.promise
          }
          return db.executeSql(sql, values)
        }
      }
    })

    try {
      const registration = boss.work(ctx.schema, { transactional: true }, async () => {})
      await entered.promise
      await boss.stop()
      await boss.start()
      release.resolve()
      await expect(registration).rejects.toThrow('Workers are disabled')
      expect(boss.getWipData()).toEqual([])
    } finally {
      release.resolve()
      await boss.stop()
    }
  })

  helper.itPglite('should skip the second queue lookup after stop() cancels a pending registration', async function () {
    const owner = ctx.boss = await helper.start(ctx.bossConfig)
    const db = owner.getDb()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let sqlCalls = 0
    const boss = new PgBoss({
      ...ctx.bossConfig,
      __test__noTransactionalHeartbeat: true,
      db: {
        beginTransaction: () => db.beginTransaction!(),
        async executeSql (sql, values) {
          sqlCalls++
          if (sqlCalls === 1) {
            entered.resolve()
            await release.promise
          }
          return db.executeSql(sql, values)
        }
      }
    })

    try {
      const registration = boss.work(ctx.schema, { transactional: true }, async () => {})
      await entered.promise
      await boss.stop()
      release.resolve()
      await expect(registration).rejects.toThrow('Workers are disabled')
      expect(sqlCalls).toBe(1)
    } finally {
      release.resolve()
      await boss.stop()
    }
  })

  it('should disable work() after stop() on a pre-start instance with no active workers', async function () {
    const owner = ctx.boss = await helper.start(ctx.bossConfig)
    const db = owner.getDb()
    const boss = new PgBoss({ ...ctx.bossConfig, db: { executeSql: (sql, values) => db.executeSql(sql, values) } })
    const stopped = vi.fn()
    boss.on('stopped', stopped)

    try {
      await boss.work(ctx.schema, async () => {})
      await boss.offWork(ctx.schema)
      await boss.stop()

      expect(stopped).toHaveBeenCalledTimes(0)
      await expect(boss.work(ctx.schema, async () => {})).rejects.toThrow('Workers are disabled')

      await boss.start()
      await boss.work(ctx.schema, async () => {})
      expect(boss.getWipData().length).toBe(1)
    } finally {
      await boss.offWork(ctx.schema)
      await boss.stop()
    }
  })

  it('should not close a constructor-provided db on the stop after a close: false stop', async function () {
    const db = await helper.getDb()

    try {
      ctx.boss = new PgBoss({
        ...ctx.bossConfig,
        db: {
          async executeSql (sql, values) {
            return db.executeSql(sql, values)
          }
        }
      })

      await ctx.boss.start()

      let stoppedCount = 0
      ctx.boss.on('stopped', () => { stoppedCount++ })

      await ctx.boss.stop({ close: false })
      await ctx.boss.stop()

      // the connection belongs to the caller, so pg-boss must not have closed it, and with
      // nothing to close the second stop must not shut anything down again either
      const { rows } = await db.executeSql('select 1 as one')
      expect(Number(rows[0].one)).toBe(1)
      expect(stoppedCount).toBe(1)
    } finally {
      await db.close()
    }
  })

  it('should be able to run an arbitrary query via getDb()', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const { rows } = await ctx.boss.getDb().executeSql('select 1')
    expect(rows.length).toBe(1)
  })

  it('should start and stop immediately', async function () {
    const boss = new PgBoss(ctx.bossConfig)
    await boss.start()
    await boss.stop()
  })

  it('should stop maintaining before stop resolves', async function () {
    ctx.boss = await helper.start({
      ...ctx.bossConfig,
      supervise: true,
      superviseIntervalSeconds: 1,
      __test__delay_maint_ms: 2000
    })

    // Wait for maintenance to start
    while (!ctx.boss.isMaintaining()) {
      await delay(100)
    }

    // Stop while maintenance is in progress
    await ctx.boss.stop()

    expect(ctx.boss.isMaintaining()).toBe(false)
  })

  it('should stop bam work before stop resolves', async function () {
    ctx.boss = await helper.start({
      ...ctx.bossConfig,
      noDefault: true,
      bamIntervalSeconds: 1,
      __test__bypass_bam_interval_check: true,
      __test__delay_bam_ms: 2000
    })

    // Wait for bam to start working
    while (!ctx.boss.isBamWorking()) {
      await delay(100)
    }

    // Stop while bam is in progress
    await ctx.boss.stop()

    expect(ctx.boss.isBamWorking()).toBe(false)
  })

  it('should stop clock skew check before stop resolves', async function () {
    ctx.boss = await helper.start({
      ...ctx.bossConfig,
      schedule: true,
      clockMonitorIntervalSeconds: 1,
      __test__delay_clock_skew_ms: 2000
    })

    // Wait for clock skew check to start
    while (!ctx.boss.isCheckingSkew()) {
      await delay(100)
    }

    // Stop while clock skew check is in progress
    await ctx.boss.stop()

    expect(ctx.boss.isCheckingSkew()).toBe(false)
  })

  it('should stop the cron pass before stop resolves', async function () {
    ctx.boss = await helper.start({
      ...ctx.bossConfig,
      schedule: true,
      cronMonitorIntervalSeconds: 1,
      __test__delay_cron_ms: 2000
    })

    // Wait for a cron pass to start
    while (!ctx.boss.isTimekeeping()) {
      await delay(100)
    }

    // Stop while the pass is in progress
    await ctx.boss.stop()

    expect(ctx.boss.isTimekeeping()).toBe(false)
  })

  // The vacuum check it holds doesn't run on CockroachDB
  helper.itPostgresOnly('should leave the maintenance flag set when a supervise pass is skipped', async function () {
    // The same property as the cron pass one in scheduleTest, on the other flag stop() waits for.
    // A supervise pass anchors its timer partway through, before a tail that ends in DDL, so the
    // next attempt can fire while the tail is still running. That attempt must leave the flag
    // alone: the pass holding it has not finished.
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    let held: () => void = () => {}
    const reached = new Promise<void>((resolve) => { held = resolve })

    const clock = new TestClock()
    ctx.boss = await helper.start({ ...ctx.bossConfig, clock, supervise: true, superviseIntervalSeconds: 1 })

    const db = ctx.boss.getDb()
    const executeSql = db.executeSql.bind(db)

    db.executeSql = async (sql: string, values?: unknown[]) => {
      // The vacuum check is in the tail, which is the stretch after the pass anchors its timer
      if (sql.includes('n_dead_tup')) {
        held()
        await gate
      }

      return await executeSql(sql, values)
    }

    // Released on a failed assertion too, or stop() in afterEach waits on the held pass
    try {
      await clock.tick(1000)
      await reached

      expect(ctx.boss.isMaintaining()).toBe(true)

      // The next attempt fires while the tail above is still held, and finds the flag set
      await clock.tick(1000)

      expect(ctx.boss.isMaintaining()).toBe(true)
    } finally {
      release()
    }
  })

  it('should wait for a manual supervise() before stop resolves', async function () {
    // With supervise off, the timer is never armed, and supervise() is the only pass there is
    const clock = new TestClock()
    ctx.boss = await helper.start({ ...ctx.bossConfig, clock, supervise: false })

    const { reached, release } = helper.holdStatement(ctx.boss.getDb())

    let stopped = false
    let supervising: Promise<void> | undefined
    let stopping: Promise<void> | undefined

    try {
      supervising = ctx.boss.supervise()
      await reached

      expect(ctx.boss.isMaintaining()).toBe(true)

      stopping = ctx.boss.stop().then(() => { stopped = true })
      await delay(200)

      expect(stopped).toBe(false)
    } finally {
      release()
    }

    await supervising
    await stopping

    expect(ctx.boss.isMaintaining()).toBe(false)
  })

  // The vacuum check it holds doesn't run on CockroachDB
  helper.itPostgresOnly('should run a manual supervise() after the background pass in flight, not alongside it', async function () {
    const clock = new TestClock()
    ctx.boss = await helper.start({ ...ctx.bossConfig, clock, supervise: true, superviseIntervalSeconds: 1 })

    const db = ctx.boss.getDb()

    // The vacuum check is in the tail of the background pass, after its claims
    const { reached, release } = helper.holdStatement(db, sql => sql.includes('n_dead_tup'))

    let claims = 0
    const executeSql = db.executeSql.bind(db)

    db.executeSql = async (sql: string, values?: unknown[]) => {
      if (sql.includes('SET monitor_claim_on')) claims++
      return await executeSql(sql, values)
    }

    let supervising: Promise<void> | undefined
    let before = 0

    try {
      await clock.tick(1000)
      await reached

      before = claims
      supervising = ctx.boss.supervise()
      await delay(200)

      // A pass that ran alongside would have reached its own monitor claim by now
      expect(claims).toBe(before)
    } finally {
      release()
    }

    await supervising

    expect(claims).toBeGreaterThan(before)
  })

  it('should not run supervise() after stop', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: false })
    await ctx.boss.stop()

    await expect(ctx.boss.supervise()).resolves.toBeUndefined()
  })

  it('should allow stop() to be retried after a shutdown failure', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    // A throw during shutdown must still reset #stoppingOn, otherwise every later stop()/start()
    // no-ops forever on the stale marker and the instance is permanently unstoppable.
    const spy = vi.spyOn(Manager.prototype, 'stop').mockRejectedValueOnce(new Error('shutdown boom'))

    await expect(ctx.boss.stop()).rejects.toThrow('shutdown boom')

    spy.mockRestore()

    const stopped = new Promise<void>(resolve => ctx.boss!.once('stopped', () => resolve()))
    await ctx.boss.stop()
    await stopped
  })

  it('should tear down subsystems and stay restartable after a start() failure', async function () {
    const resourcesBefore = process.getActiveResourcesInfo()

    ctx.boss = new PgBoss({ ...ctx.bossConfig, schedule: true })

    // #stopped is cleared at the very top of start() (before any subsystem starts), so a mid-start
    // throw still leaves the subsystems that DID start (manager's queueCacheInterval/wipInterval)
    // reachable by stop(). Previously #stopped stayed true through start(), so stop() no-oped and
    // those timers leaked, wedging the instance permanently unstoppable.
    const spy = vi.spyOn(Timekeeper.prototype, 'start').mockRejectedValueOnce(new Error('start boom'))

    await expect(ctx.boss.start()).rejects.toThrow('start boom')

    spy.mockRestore()

    // stop() must tear down what did start rather than no-oping. No leaked timers
    await ctx.boss.stop()
    await new Promise(resolve => setImmediate(resolve))
    expect(process.getActiveResourcesInfo().length).toBeLessThanOrEqual(resourcesBefore.length)

    // ...and a fresh start must then succeed and be operational
    await ctx.boss.start()
    await ctx.boss.createQueue(ctx.schema)
    const jobId = await ctx.boss.send(ctx.schema)
    expect(jobId).toBeTruthy()
    await ctx.boss.stop()
  })

  it('should release a TestClock attached by a failed start() attempt', async function () {
    const clock = new TestClock('2020-01-01T00:00:00Z')
    ctx.boss = new PgBoss({ ...ctx.bossConfig, clock, schedule: true })
    ctx.boss.on('warning', () => {})

    // The first attempt fails after the clock attached. The retry must not attach a second time.
    const spy = vi.spyOn(Timekeeper.prototype, 'start').mockRejectedValueOnce(new Error('start boom'))

    try {
      await ctx.boss.start({ attempts: 2 })
    } finally {
      spy.mockRestore()
      await ctx.boss.stop()
    }

    // A target left with the clock would push to the closed pool and keep the clock table.
    await clock.setTime('2020-01-02T00:00:00Z')

    const db = await helper.getDb()
    try {
      const { rows } = await db.executeSql('SELECT to_regclass($1) AS oid', [plans.clockTable(ctx.schema)])
      expect(rows[0].oid).toBeNull()
    } finally {
      await db.close()
    }
  })

  it('should dedupe concurrent start() calls to one in-flight promise', async function () {
    ctx.boss = new PgBoss(ctx.bossConfig)

    // The second start() sees #startingPromise already set and returns it, rather than kicking off
    // a second #doStart. Both callers resolve to the same instance.
    const first = ctx.boss.start()
    const second = ctx.boss.start()

    const [a, b] = await Promise.all([first, second])
    expect(a).toBe(b)
    expect(a).toBe(ctx.boss)

    await ctx.boss.stop()
  })

  it('should wait for an in-flight start() before stopping', async function () {
    ctx.boss = new PgBoss(ctx.bossConfig)

    // stop() called mid-start must await the start (so it evaluates real, settled state) instead of
    // reading #stopped mid-flight and silently no-oping while start() keeps running.
    const startP = ctx.boss.start()
    const stopP = ctx.boss.stop()

    await startP
    await stopP

    // A fresh start() must then succeed. The instance is genuinely stopped, not wedged.
    await ctx.boss.start()
    await ctx.boss.stop()
  })

  it('should wait for an in-flight stop() before starting again', async function () {
    ctx.boss = new PgBoss(ctx.bossConfig)
    await ctx.boss.start()

    // start() called mid-stop must let the teardown finish before bringing subsystems back up,
    // otherwise the two race over the same intervals/pool.
    const stopP = ctx.boss.stop()
    const startP = ctx.boss.start()

    await stopP
    await startP

    await ctx.boss.createQueue(ctx.schema)
    const jobId = await ctx.boss.send(ctx.schema)
    expect(jobId).toBeTruthy()

    await ctx.boss.stop()
  })

  it('should not leave open handles after starting and stopping', async function () {
    const resourcesBefore = process.getActiveResourcesInfo()

    const boss = new PgBoss({ ...ctx.bossConfig, supervise: true, schedule: true })
    await boss.start()
    await boss.createQueue(ctx.schema)
    await boss.work(ctx.schema, async () => {})
    await boss.stop()

    // stop() resolves after the pool's sockets have closed. Nothing it opened is left to wait for.
    const resourcesAfter = process.getActiveResourcesInfo()

    // Check that resources didn't increase (no leaks). The message names both lists, because the
    // baseline can hold an earlier test's handles that are still closing.
    expect(resourcesAfter.length, JSON.stringify({ before: resourcesBefore, after: resourcesAfter })).toBeLessThanOrEqual(resourcesBefore.length)
  })
})
