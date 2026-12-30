import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { ctx } from './hooks.ts'
import * as helper from './testHelper.ts'
import * as Attorney from '../src/attorney.ts'
import { versionClaimSkipLocked } from '../src/claimTimer.ts'
import { systemClock } from '../src/clock.ts'
import { findVersionRowSessions } from '../src/plans.ts'
import { delay } from '../src/tools.ts'
import { VersionRowLock } from '../src/versionRowLock.ts'
import type { VersionRowLockedError } from '../src/index.ts'

const HOLDER = { pid: 42, applicationName: 'billing-api', userName: 'app', state: 'idle in transaction', xactSeconds: 41 }

// A tracker on a clock the test moves, over a holder query that answers with `answer`.
function tracker (answer: () => unknown[] = () => [HOLDER]) {
  let now = 0
  const lock = new VersionRowLock(
    { executeSql: async () => ({ rows: answer() }) } as any,
    { schema: 'pgboss', clock: { ...systemClock, now: () => now } }
  )
  return { lock, advance: (seconds: number) => { now += seconds * 1000 } }
}

describe('version row lock', function () {
  it('reports after 30 seconds, then once a minute, once for all passes', async function () {
    const { lock, advance } = tracker()

    expect(await lock.blocked('cron')).toBeNull()
    expect(await lock.blocked('flow')).toBeNull()
    advance(29)
    expect(await lock.blocked('cron')).toBeNull()
    advance(1)

    const [first, second] = await Promise.all([lock.blocked('cron'), lock.blocked('flow')])
    expect(first).toMatchObject({ code: 'PGBOSS_VERSION_ROW_LOCKED', passes: ['cron', 'flow'], blockedSeconds: 30, holder: HOLDER })
    expect(second).toBeNull()

    advance(59)
    expect(await lock.blocked('flow')).toBeNull()
    advance(1)
    expect(await lock.blocked('flow')).toMatchObject({ blockedSeconds: 90 })
  })

  it('waits for the interval of a pass when that is longer than 30 seconds', async function () {
    const { lock, advance } = tracker()

    await lock.blocked('flow', 3600)
    advance(3599)
    expect(await lock.blocked('flow', 3600)).toBeNull()
    advance(1)
    expect(await lock.blocked('flow', 3600)).toMatchObject({ passes: ['flow'], blockedSeconds: 3600 })

    const short = tracker()
    await short.lock.blocked('flow', 5)
    short.advance(29)
    expect(await short.lock.blocked('flow', 5)).toBeNull()
    short.advance(1)
    expect(await short.lock.blocked('flow', 5)).not.toBeNull()
  })

  it('reports a pass on a long interval with cron, which waits for 30 seconds', async function () {
    const { lock, advance } = tracker()

    await lock.blocked('cron')
    await lock.blocked('flow', 3600)
    advance(30)
    expect(await lock.blocked('flow', 3600)).toBeNull()
    expect(await lock.blocked('cron')).toMatchObject({ passes: ['cron', 'flow'], blockedSeconds: 30 })
  })

  it('starts over once every pass got through', async function () {
    const { lock, advance } = tracker()

    await lock.blocked('cron')
    await lock.blocked('bam')
    advance(30)
    expect(await lock.blocked('cron')).not.toBeNull()

    lock.clear('cron')
    lock.clear('bam')

    expect(await lock.blocked('cron')).toBeNull()
    advance(30)
    expect(await lock.blocked('cron')).toMatchObject({ passes: ['cron'], blockedSeconds: 30 })
  })

  it('says who holds the row, what stopped and what to run', async function () {
    const { lock, advance } = tracker()
    for (const pass of ['cron', 'flow', 'bam'] as const) await lock.blocked(pass)
    advance(30)

    expect((await lock.blocked('cron'))?.message).toBe(
      "pg-boss can't run its cron, flow and bam passes because another session has locked the pgboss.version row for 30 seconds. " +
      'It is held by pid 42 (application "billing-api", user "app"), state "idle in transaction", in a transaction open for 41 seconds. ' +
      "Scheduled jobs aren't sent until the lock is released. " +
      'End that transaction, or end its session with: SELECT pg_terminate_backend(42)'
    )
  })

  it('leaves out what the role cannot read', async function () {
    const { lock, advance } = tracker(() => [{ pid: 42, applicationName: null, userName: null, state: null, xactSeconds: null }])
    await lock.blocked('flow')
    advance(30)

    expect((await lock.blocked('flow'))?.message).toBe(
      "pg-boss can't run its flow pass because another session has locked the pgboss.version row for 30 seconds. " +
      'It is held by pid 42 (application "", user ""). ' +
      'End that transaction, or end its session with: SELECT pg_terminate_backend(42)'
    )
  })

  for (const [label, answer] of [
    ['finds nobody', () => []],
    ['fails', () => { throw new Error('permission denied') }]
  ] as const) {
    it(`gives a query to run when the lookup ${label}`, async function () {
      const { lock, advance } = tracker(answer)
      await lock.blocked('bam')
      advance(30)

      const error = await lock.blocked('bam')
      expect(error?.holder).toBeNull()
      expect(error?.message).toContain("The session wasn't identified. To find it, run: SELECT a.pid")
      expect(error?.message).toContain("'pgboss.version'::regclass")
    })
  }
})

// Only where the claims skip a locked row. Citus and the distributed path wait for it.
helper.describeMultiConnectionOnly('version row lock on PostgreSQL', function () {
  it.skipIf(!versionClaimSkipLocked(Attorney.getConfig(helper.getConfig())))('emits an error that names the session, and recovers when it ends', async function () {
    let offset = 0
    const clock = { ...systemClock, now: () => Date.now() + offset }

    const first = await helper.start({ ...ctx.bossConfig, supervise: false, schedule: false, noDefault: true })
    await first.stop({ graceful: false })

    const db = await helper.getDb()
    const holder = new pg.Client({ connectionString: helper.getConnectionString(), application_name: 'left-open' })
    const errors: VersionRowLockedError[] = []

    try {
      await db.executeSql(`UPDATE ${ctx.schema}.version SET cron_on = NULL, bam_on = NULL, flow_on = NULL`)
      await holder.connect()
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() as pid')
      await holder.query('BEGIN')
      await holder.query(`SELECT 1 FROM ${ctx.schema}.version FOR UPDATE`)

      ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: true, schedule: true, noDefault: true, clock })
      ctx.boss.on('error', err => errors.push(err as VersionRowLockedError))

      await delay(500)
      expect(errors).toEqual([])
      offset = 31_000

      await helper.until(() => errors.length > 0)
      expect(errors[0]).toMatchObject({
        code: 'PGBOSS_VERSION_ROW_LOCKED',
        holder: { pid, applicationName: 'left-open', state: 'idle in transaction' }
      })

      // The query for an operator finds the same session.
      expect((await db.executeSql(findVersionRowSessions(ctx.schema))).rows.map(row => row.pid)).toContain(pid)

      await holder.query('ROLLBACK')
      await helper.until(async () => {
        const { rows: [row] } = await db.executeSql(`SELECT cron_on, bam_on, flow_on FROM ${ctx.schema}.version`)
        return row.cron_on !== null && row.bam_on !== null && row.flow_on !== null
      })
      expect(errors).toHaveLength(1)
    } finally {
      await holder.end().catch(() => {})
      await ctx.boss?.stop({ graceful: false })
      await db.close()
    }
  }, 20000)
})
