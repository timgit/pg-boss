import { expect } from 'vitest'
import * as helper from './testHelper.ts'
import { delay } from '../src/tools.ts'
import { ctx } from './hooks.ts'
import { PgBoss } from '../src/index.ts'
import * as plans from '../src/plans.ts'

describe('monitoring', function () {
  it('should cache job counts into queue', async function () {
    const config = {
      ...ctx.bossConfig,
      monitorIntervalSeconds: 1
    }

    ctx.boss = await helper.start(config)

    await ctx.boss.send(ctx.schema)
    await ctx.boss.send(ctx.schema)
    await ctx.boss.send(ctx.schema)
    await ctx.boss.fetch(ctx.schema)

    await delay(1000)
    await ctx.boss.supervise()
    const result1 = await ctx.boss.getQueue(ctx.schema)

    expect(result1).toBeTruthy()

    expect(result1!.queuedCount).toBe(2)
    expect(result1!.activeCount).toBe(1)
    expect(result1!.totalCount).toBe(3)

    const [job] = await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, job.id)

    await delay(1000)
    await ctx.boss.supervise(ctx.schema)
    const result2 = await ctx.boss.getQueue(ctx.schema)

    expect(result2).toBeTruthy()

    expect(result2!.queuedCount).toBe(1)
    expect(result2!.activeCount).toBe(1)
    expect(result2!.totalCount).toBe(3)
  })

  it('queue cache should emit error', async function () {
    const config = {
      ...ctx.bossConfig,
      queueCacheIntervalSeconds: 1,
      __test__throw_queueCache: true
    }

    let errorCount = 0

    ctx.boss = await helper.start(config)

    ctx.boss.on('error', () => errorCount++)

    await delay(2000)

    expect(errorCount > 0).toBeTruthy()
  })

  it('slow maintenance should emit warning', async function () {
    const config = {
      ...ctx.bossConfig,
      __test__warn_slow_query: true,
      warningSlowQuerySeconds: 1
    }

    ctx.boss = await helper.start(config)

    let eventCount = 0
    ctx.boss.on('warning', (event) => {
      expect(event.type).toBe('slow_query')
      expect(event.message.includes('slow')).toBeTruthy()
      eventCount++
    })

    await ctx.boss.supervise(ctx.schema)

    expect(eventCount > 0).toBeTruthy()
  })

  it('large queue should emit warning using global default', async function () {
    const config = {
      ...ctx.bossConfig,
      monitorIntervalSeconds: 1,
      warningQueueSize: 1
    }

    ctx.boss = await helper.start(config)

    await ctx.boss.send(ctx.schema)
    await ctx.boss.send(ctx.schema)

    let eventCount = 0

    ctx.boss.on('warning', (event) => {
      expect(event.type).toBe('queue_backlog')
      expect(event.data).toEqual({ queue: ctx.schema, name: ctx.schema, queuedCount: 2, warningQueueSize: 1, pinSeconds: expect.any(Number) })
      expect(event.message).toContain(`queue "${ctx.schema}"`)
      eventCount++
    })

    await ctx.boss.supervise(ctx.schema)

    await delay(1000)

    expect(eventCount > 0).toBeTruthy()
  })

  it('should not leak warningQueueSize to other instances', async function () {
    // eslint-disable-next-line no-new
    new PgBoss({ ...ctx.bossConfig, warningQueueSize: 1 })

    const boss = ctx.boss = await helper.start(ctx.bossConfig)
    await boss.send(ctx.schema)
    await boss.send(ctx.schema)

    let leaked = false
    boss.on('warning', (event) => { if (event.message.includes('queue')) leaked = true })

    await boss.supervise(ctx.schema)

    expect(leaked).toBe(false)
  })

  it('large queue should emit warning via queue config', async function () {
    const config = {
      ...ctx.bossConfig,
      monitorIntervalSeconds: 1,
      noDefault: true
    }

    ctx.boss = await helper.start(config)
    await ctx.boss.createQueue(ctx.schema, { warningQueueSize: 1 })

    await ctx.boss.send(ctx.schema)
    await ctx.boss.send(ctx.schema)

    let eventCount = 0

    ctx.boss.on('warning', (event) => {
      expect(event.type).toBe('queue_backlog')
      expect(event.data).toEqual({ queue: ctx.schema, name: ctx.schema, queuedCount: 2, warningQueueSize: 1, pinSeconds: expect.any(Number) })
      expect(event.message).toContain(`queue "${ctx.schema}"`)
      eventCount++
    })

    await ctx.boss.supervise(ctx.schema)

    await delay(1000)

    expect(eventCount > 0).toBeTruthy()
  })

  it('deferred jobs over threshold should emit backlog warning', async function () {
    const config = {
      ...ctx.bossConfig,
      monitorIntervalSeconds: 1,
      warningQueueSize: 1
    }

    ctx.boss = await helper.start(config)

    // Both jobs are deferred (future-dated). The warning is based on queuedCount (which
    // includes deferred jobs), so dumping a lot of deferred work still trips the warning.
    await ctx.boss.send(ctx.schema, {}, { startAfter: 100 })
    await ctx.boss.send(ctx.schema, {}, { startAfter: 100 })

    let backlogWarnings = 0

    ctx.boss.on('warning', (event) => {
      if (event.type === 'queue_backlog') backlogWarnings++
    })

    await ctx.boss.supervise(ctx.schema)

    await delay(1000)

    expect(backlogWarnings > 0).toBeTruthy()
  })

  it('should reset cached counts to zero when all jobs are deleted for given queue', async function () {
    const config = {
      ...ctx.bossConfig,
      monitorIntervalSeconds: 1
    }

    ctx.boss = await helper.start(config)

    await ctx.boss.send(ctx.schema)
    await ctx.boss.send(ctx.schema)
    await ctx.boss.send(ctx.schema)

    await ctx.boss.supervise()

    await ctx.boss.deleteAllJobs(ctx.schema)

    await delay(1000)
    await ctx.boss.supervise()
    const result = await ctx.boss.getQueue(ctx.schema)
    expect(result).toBeTruthy()

    expect(result!.queuedCount).toBe(0)
    expect(result!.activeCount).toBe(0)
    expect(result!.deferredCount).toBe(0)
    expect(result!.totalCount).toBe(0)
  })

  it('slow maintenance should persist warning when persistWarnings is enabled', async function () {
    const config = {
      ...ctx.bossConfig,
      __test__warn_slow_query: true,
      warningSlowQuerySeconds: 1,
      persistWarnings: true
    }

    ctx.boss = await helper.start(config)

    let eventCount = 0
    ctx.boss.on('warning', (event) => {
      expect(event.type).toBe('slow_query')
      expect(event.message.includes('slow')).toBeTruthy()
      eventCount++
    })

    await ctx.boss.supervise(ctx.schema)

    expect(eventCount > 0).toBeTruthy()

    // Verify warning was persisted to database
    const db = await helper.getDb()
    const sql = plans.getWarnings(ctx.schema)
    const result = await db.executeSql(sql, [null, 10])
    await db.close()

    expect(result.rows.length).toBeGreaterThan(0)
    expect(result.rows[0].type).toBe('slow_query')
  })

  it('should maintain warnings by deleting old ones', async function () {
    const config = {
      ...ctx.bossConfig,
      persistWarnings: true,
      warningRetentionDays: 1, // set to 1 day retention
      supervise: true, // enable supervise so the maintenance interval runs
      superviseIntervalSeconds: 1 // run every second
    }

    ctx.boss = await helper.start(config)

    // Insert an old warning manually (older than 1 day)
    const db = await helper.getDb()
    await db.executeSql(`
      INSERT INTO ${ctx.schema}.warning (type, message, data, created_on)
      VALUES ('test_old', 'old warning', '{}', now() - interval '2 days')
    `)

    // Verify old warning exists using the getWarningsCount plan
    const countSql = plans.getWarningsCount(ctx.schema)
    const beforeResult = await db.executeSql(countSql, ['test_old'])
    expect(Number(beforeResult.rows[0].count)).toBe(1)

    // Wait for the supervise interval to run maintainWarnings
    await delay(2000)

    // Verify old warning was deleted
    const afterResult = await db.executeSql(countSql, ['test_old'])

    // The old warning (2 days old) should be deleted since retention is 1 day
    expect(Number(afterResult.rows[0].count)).toBe(0)

    // Stop the boss before closing the database to avoid errors from the supervisor
    await ctx.boss.stop()
    await db.close()
  })

  it('should keep warnings for 365 days when warningRetentionDays is not set', async function () {
    const config = {
      ...ctx.bossConfig,
      persistWarnings: true,
      supervise: true,
      superviseIntervalSeconds: 1
    }

    ctx.boss = await helper.start(config)

    const db = await helper.getDb()
    await db.executeSql(`
      INSERT INTO ${ctx.schema}.warning (type, message, data, created_on)
      VALUES ('test_expired', 'expired warning', '{}', now() - interval '366 days'),
             ('test_kept', 'kept warning', '{}', now() - interval '364 days')
    `)

    await delay(2000)

    const countSql = plans.getWarningsCount(ctx.schema)
    const expired = await db.executeSql(countSql, ['test_expired'])
    const kept = await db.executeSql(countSql, ['test_kept'])

    expect(Number(expired.rows[0].count)).toBe(0)
    expect(Number(kept.rows[0].count)).toBe(1)

    await ctx.boss.stop()
    await db.close()
  })

  it('should emit error when warning persistence fails', async function () {
    const config = {
      ...ctx.bossConfig,
      __test__warn_slow_query: true,
      warningSlowQuerySeconds: 1,
      persistWarnings: true
    }

    ctx.boss = await helper.start(config)

    // Drop the warning table to cause persistence to fail
    const db = await helper.getDb()
    await db.executeSql(`DROP TABLE IF EXISTS ${ctx.schema}.warning CASCADE`)
    await db.close()

    let errorCount = 0
    let warningCount = 0

    ctx.boss.on('error', () => errorCount++)
    ctx.boss.on('warning', () => warningCount++)

    // The pass still rejects at its end: warnings are pruned by default, and the prune runs against
    // the table this test dropped.
    await expect(ctx.boss.supervise(ctx.schema)).rejects.toThrow('warning')

    // Warning event should still be emitted
    expect(warningCount > 0).toBeTruthy()
    // Error should be emitted when persistence fails
    expect(errorCount > 0).toBeTruthy()
  })
})
