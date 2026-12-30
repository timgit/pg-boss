import { describe, expect, it } from 'vitest'
import pg from 'pg'
import { versionClaimSkipLocked } from '../src/claimTimer.ts'
import { systemClock, TestClock } from '../src/clock.ts'
import * as helper from './testHelper.ts'
import { ctx } from './hooks.ts'
import * as plans from '../src/plans.ts'
import { delay } from '../src/tools.ts'
import * as Attorney from '../src/attorney.ts'
import type { BackendProfile } from '../src/types.ts'

// Several instances supervising one schema claim and update the same queue rows. Unless every
// statement that writes several queue rows locks them in one order, two of them can lock the same
// rows in opposite orders and Postgres aborts one with 40P01. The statements run straight from
// plans so the contention does not depend on how a clock paces supervise(): an interval of 0 keeps
// every queue due on every claim, and each call lists the queues in its own order.

function shuffled<T> (items: T[]): T[] {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

describe('interval claim SKIP LOCKED', function () {
  it('is not used for the version row under a test clock', function () {
    const config = { backend: 'postgres', noSkipLocked: false }
    expect(versionClaimSkipLocked({ ...config, clock: systemClock })).toBe(true)
    expect(versionClaimSkipLocked({ ...config, clock: new TestClock() })).toBe(false)
  })

  const backends: Record<BackendProfile, boolean> = {
    postgres: true,
    cockroachdb: false,
    yugabytedb: false,
    citus: false,
    pglite: false
  }

  for (const [backend, expected] of Object.entries(backends)) {
    it(`is ${expected ? 'used' : 'not used'} on ${backend}`, function () {
      const config = Attorney.getConfig({ backend: backend as BackendProfile })
      const skipLocked = plans.claimSkipLocked(config.backend, config.noSkipLocked)

      for (const claim of [plans.trySetQueueMonitorTime, plans.trySetQueueDeletionTime]) {
        const { text } = claim('pgboss', ['q'], 60, skipLocked)
        expect(text).toContain('ORDER BY name FOR NO KEY UPDATE')
        expect(text.includes('SKIP LOCKED')).toBe(expected)
      }

      for (const claim of [plans.trySetCronTime, plans.trySetBamTime, plans.trySetFlowTime, plans.trySetReindexTime]) {
        const text = claim('pgboss', 60, skipLocked)
        expect(text.includes('FOR NO KEY UPDATE SKIP LOCKED')).toBe(expected)
      }
    })
  }

  it('is not used on postgres under the distributed test hook', function () {
    const config = Attorney.getConfig({ backend: 'postgres', __test__distributed: true })
    expect(plans.claimSkipLocked(config.backend, config.noSkipLocked)).toBe(false)
  })
})

helper.describeMultiConnectionOnly('queue row lock order', function () {
  it('claims and stats updates on the same queue rows do not deadlock', async function () {
    const loops = 8
    const queueCount = 100
    const durationMs = 3000

    ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: false, schedule: false, noDefault: true })

    const names = Array.from({ length: queueCount }, (_, i) => `q${i}`)
    for (const name of names) {
      await ctx.boss.createQueue(name)
    }

    const queue = await ctx.boss.getQueue(names[0])
    helper.assertTruthy(queue)

    const { schema, backend, noSkipLocked, persistQueueStats } = ctx.bossConfig
    const skipLocked = plans.claimSkipLocked(backend, noSkipLocked)
    const statements: Array<() => { text: string, values?: unknown[] }> = [
      () => plans.trySetQueueMonitorTime(schema, shuffled(names), 0, skipLocked),
      () => plans.trySetQueueDeletionTime(schema, shuffled(names), 0, skipLocked),
      // Without the advisory lock, so stats updates also collide with each other.
      () => ({ text: plans.cacheQueueStats(schema, queue.table, shuffled(names), true, persistQueueStats) })
    ]

    const db = await helper.getDb()
    const deadline = Date.now() + durationMs
    const deadlocks: string[] = []
    const errors: Error[] = []

    // Any other error stops every loop, so the first one is the one reported.
    async function run (offset: number) {
      for (let n = offset; Date.now() < deadline && !errors.length; n++) {
        const { text, values } = statements[n % statements.length]()
        try {
          await db.executeSql(text, values)
        } catch (err: any) {
          if (err.code === '40P01') {
            deadlocks.push(err.message)
          } else {
            errors.push(err)
          }
        }
      }
    }

    try {
      await Promise.all(Array.from({ length: loops }, (_, i) => run(i)))
    } finally {
      await db.close()
    }

    expect(errors).toEqual([])
    expect(deadlocks).toEqual([])
  })
})

helper.describeMultiConnectionOnly('version row claim', function () {
  it('answers that it is due and not claimed while another session holds the row', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: false, schedule: false, noDefault: true })

    const db = await helper.getDb()
    const holder = new pg.Client({ connectionString: helper.getConnectionString() })

    try {
      // Every interval is due. The holder then takes the row the way a slow claim commit does.
      await db.executeSql(`UPDATE ${ctx.schema}.version
        SET cron_on = ${ctx.schema}.job_now() - interval '1 hour',
            bam_on = ${ctx.schema}.job_now() - interval '1 hour',
            flow_on = ${ctx.schema}.job_now() - interval '1 hour',
            reindex_on = ${ctx.schema}.job_now() - interval '1 hour'`)
      await holder.connect()
      await holder.query('BEGIN')
      await holder.query(`SELECT 1 FROM ${ctx.schema}.version FOR NO KEY UPDATE`)

      const claims = [
        plans.trySetCronTime(ctx.schema, 60, true),
        plans.trySetBamTime(ctx.schema, 60, true),
        plans.trySetFlowTime(ctx.schema, 60, true),
        plans.trySetReindexTime(ctx.schema, 60, true)
      ]

      for (const claim of claims) {
        const { rows } = await db.executeSql(claim)
        expect(rows).toMatchObject([{ claimed: false, due: true }])
      }

      await holder.query('ROLLBACK')

      for (const claim of claims) {
        const won = await db.executeSql(claim)
        expect(won.rows).toMatchObject([{ claimed: true, due: true }])

        const lost = await db.executeSql(claim)
        expect(lost.rows).toMatchObject([{ claimed: false, due: false }])
      }
    } finally {
      await holder.end().catch(() => {})
      await db.close()
    }
  }, 15000)

  it('is due while a column has never been stamped', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: false, schedule: false, noDefault: true })

    const db = await helper.getDb()

    try {
      await db.executeSql(`UPDATE ${ctx.schema}.version SET cron_on = NULL`)
      const { rows } = await db.executeSql(plans.trySetCronTime(ctx.schema, 60, true))
      expect(rows).toMatchObject([{ claimed: true, due: true, priorCronOn: null, elapsed: null }])
    } finally {
      await db.close()
    }
  })

  // Citus and the distributed path wait for the row instead.
  it.skipIf(!versionClaimSkipLocked(Attorney.getConfig(helper.getConfig())))('an instance that starts while the row is held runs its passes soon after it is released', async function () {
    // Creates the schema, then leaves the row the way a new deployment has it.
    const first = await helper.start({ ...ctx.bossConfig, supervise: false, schedule: false, noDefault: true })
    await first.stop({ graceful: false })

    const db = await helper.getDb()
    const holder = new pg.Client({ connectionString: helper.getConnectionString() })
    const columns = ['cron_on', 'bam_on', 'flow_on']
    const attempts: Record<string, number> = { cron_on: 0, bam_on: 0, flow_on: 0 }

    try {
      await db.executeSql(`UPDATE ${ctx.schema}.version SET cron_on = NULL, bam_on = NULL, flow_on = NULL`)
      await holder.connect()
      await holder.query('BEGIN')
      await holder.query(`SELECT 1 FROM ${ctx.schema}.version FOR NO KEY UPDATE`)

      ctx.boss = await helper.start({
        ...ctx.bossConfig,
        supervise: true,
        schedule: true,
        noDefault: true,
        cronMonitorIntervalSeconds: 45,
        flowIntervalSeconds: 60,
        db: {
          executeSql: (text: string, values?: unknown[]) => {
            for (const column of columns) {
              if (text.includes(`SET ${column}`)) attempts[column]++
            }
            return db.executeSql(text, values)
          }
        }
      })

      await delay(1500)
      await holder.query('ROLLBACK')

      await helper.until(async () => {
        const { rows: [row] } = await db.executeSql(`SELECT cron_on, bam_on, flow_on FROM ${ctx.schema}.version`)
        return columns.every(column => row[column] !== null)
      })

      // One statement an attempt and a second between attempts.
      for (const column of columns) {
        expect(attempts[column], column).toBeGreaterThan(0)
        expect(attempts[column], column).toBeLessThanOrEqual(5)
      }
    } finally {
      await holder.end().catch(() => {})
      await ctx.boss?.stop({ graceful: false })
      await db.close()
    }
  }, 20000)
})
