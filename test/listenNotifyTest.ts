import { describe, it, expect, vi } from 'vitest'
import pg from 'pg'
import * as helper from './testHelper.ts'
import { ctx } from './hooks.ts'
import { delay } from '../src/tools.ts'
import { PgBoss, TestClock } from '../src/index.ts'
import type { SendOptions } from '../src/types.ts'
import * as plans from '../src/plans.ts'

// Ends this schema's LISTEN backend only. A LIKE 'LISTEN %' match would end the listeners of every
// test file running in parallel.
async function terminateListener (db: { executeSql: (sql: string) => Promise<unknown> }, schema: string) {
  await db.executeSql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = 'LISTEN "' || ${plans.notifyChannelSql(schema)} || '"'`)
}

helper.describeListenNotify('listen/notify', function () {
  helper.itPglite('emits a NOTIFY carrying the queue name for an immediate job on a notify-enabled queue', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const listener = await helper.rawListener(ctx.schema)

    try {
      await ctx.boss.send(queue)
      await delay(500)
      expect(listener.received).toContain(queue)
    } finally {
      await listener.close()
    }
  })

  helper.itPglite('emits a NOTIFY for a job the cron pass sends to a notify-enabled queue', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:50Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true, clock, schedule: true, cronMonitorIntervalSeconds: 30 })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })
    await ctx.boss.schedule(queue, '* * * * *')

    const listener = await helper.rawListener(ctx.schema)

    try {
      // The pass at 12:01:20 sends the 12:01 occurrence.
      await clock.tick(30_000)
      await delay(500)
      expect(listener.received).toContain(queue)
    } finally {
      await listener.close()
    }
  })

  helper.itPglite('emits a deferred NOTIFY carrying the queue name and delay for a future-dated job', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const listener = await helper.rawListener(ctx.schema)

    try {
      await ctx.boss.send(queue, {}, { startAfter: 20 })
      await delay(500)
      expect(listener.received).toHaveLength(1)
      expect(listener.received[0]).not.toBe(queue)
      const [name, delayMs] = listener.received[0].split('|')
      expect(name).toBe(queue)
      expect(Number(delayMs)).toBeGreaterThan(15_000)
      expect(Number(delayMs)).toBeLessThanOrEqual(21_000)
    } finally {
      await listener.close()
    }
  })

  helper.itPglite('does not emit a NOTIFY when the queue is not notify-enabled', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: false })

    const listener = await helper.rawListener(ctx.schema)

    try {
      await ctx.boss.send(queue)
      await delay(500)
      expect(listener.received).toHaveLength(0)
    } finally {
      await listener.close()
    }
  })

  helper.itPglite('updateQueue can toggle notify on', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: false })
    await ctx.boss.updateQueue(queue, { notify: true })

    const listener = await helper.rawListener(ctx.schema)

    try {
      await ctx.boss.send(queue)
      await delay(500)
      expect(listener.received).toContain(queue)
    } finally {
      await listener.close()
    }
  })

  helper.itPglite('fires a single NOTIFY for an insert() batch, gated on immediate availability', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const listener = await helper.rawListener(ctx.schema)

    try {
      // Two immediate jobs + one future job: exactly one NOTIFY should fire (single-fire),
      // and the future job must not contribute an extra notification. insert() also defaults
      // returnId to false, so this exercises the wrapper's `< 0` branch where the outer SELECT
      // returns no rows, proving pg_notify still fires independent of the returned row set.
      await ctx.boss.insert(queue, [
        { data: { n: 1 } },
        { data: { n: 2 } },
        { data: { n: 3 }, startAfter: new Date(Date.now() + 60_000).toISOString() }
      ])
      await delay(500)
      expect(listener.received).toEqual([queue])
    } finally {
      await listener.close()
    }
  })

  it('wakes a worker via NOTIFY well before the polling interval elapses', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    let processedAt = 0
    // A long poll interval means anything processed quickly must have come from NOTIFY.
    await ctx.boss.work(queue, { pollingIntervalSeconds: 30 }, async () => { processedAt = Date.now() })

    // Let the worker finish its initial fetch and settle into the poll delay.
    await delay(250)

    const sentAt = Date.now()
    await ctx.boss.send(queue)

    for (let i = 0; i < 30; i++) {
      if (processedAt) break
      await delay(100)
    }

    expect(processedAt).toBeGreaterThan(0)
    expect(processedAt - sentAt).toBeLessThan(3000)
  })

  it('uses the relaxed notify polling interval (not the fallback) while notify is active', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    let processed = false
    // Short fallback, long notify backstop. While notify is active the worker must poll on the
    // long backstop, so a poll-only job (inserted without pg_notify) must NOT be picked up by
    // the short fallback.
    await ctx.boss.work(queue, { pollingIntervalSeconds: 0.5, notifyPollingIntervalSeconds: 30 }, async () => { processed = true })

    await delay(250)

    // Bypass pg_notify by inserting directly into the job table. On the 0.5s fallback it would be
    // picked up fast; on the 30s notify backstop it stays waiting.
    await ctx.boss.getDb().executeSql(
      `INSERT INTO ${ctx.schema}.job (name, state) VALUES ($1, 'created')`,
      [queue]
    )

    await delay(2000)
    expect(processed).toBe(false)
  })

  helper.itPglite('uses the fallback poll interval when notify is desired but the listener is unavailable', async function () {
    const config = helper.getConfig({ schema: ctx.schema })

    // Bare adapter: no `listen` capability, so the listener can't be established and notify is
    // unavailable even though the queue opts in. The worker must use the fast fallback, not the
    // long notify backstop.
    const pool = new pg.Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password
    })
    const adapter = { executeSql: (text: string, values?: unknown[]) => pool.query(text, values) }

    const boss = new PgBoss({ ...config, db: adapter, useListenNotify: true })
    boss.on('warning', () => {})
    boss.on('error', () => {})

    await boss.start()

    try {
      const queue = ctx.schema
      await boss.createQueue(queue, { notify: true })

      let processedAt = 0
      await boss.work(queue, { pollingIntervalSeconds: 0.5, notifyPollingIntervalSeconds: 30 }, async () => { processedAt = Date.now() })

      await delay(250)
      const sentAt = Date.now()
      await boss.send(queue)

      for (let i = 0; i < 30; i++) {
        if (processedAt) break
        await delay(100)
      }

      expect(processedAt).toBeGreaterThan(0)
      // Picked up on the 0.5s fallback, well before the 30s notify backstop would fire.
      expect(processedAt - sentAt).toBeLessThan(3000)
    } finally {
      await boss.stop({ timeout: 2000 })
      await pool.end()
    }
  })

  it('falls back to the poll interval when a queue is not notify-enabled', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: false })

    let processed = false
    await ctx.boss.work(queue, { pollingIntervalSeconds: 4 }, async () => { processed = true })

    await delay(250)
    await ctx.boss.send(queue)

    // Without NOTIFY the job should still be waiting on the 4s poll at this point.
    await delay(1500)
    expect(processed).toBe(false)
  })

  helper.itPglite('wakes notify-enabled workers and recovers after the listener reconnects', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
    const boss = ctx.boss
    // Terminating the listen backend surfaces as an 'error' on the promoted db events.
    boss.on('error', () => {})
    const notifyQueue = `${ctx.schema}_notify`
    const plainQueue = `${ctx.schema}_plain`

    await boss.createQueue(notifyQueue, { notify: true })
    await boss.createQueue(plainQueue, { notify: false })

    let notifyProcessed = 0
    // A long poll proves wake-ups come from NOTIFY / gap-recovery, not polling.
    await boss.work(notifyQueue, { pollingIntervalSeconds: 30 }, async () => { notifyProcessed++ })
    // A second worker on a non-notify queue exercises the name/notify mismatch
    // branches in notifyQueue() and forceFetchLnWorkers().
    await boss.work(plainQueue, { pollingIntervalSeconds: 30 }, async () => {})

    await delay(300)

    // A notify-gated send wakes only the matching worker (notifyQueue iterates all
    // workers, skipping the plain-queue one).
    await boss.send(notifyQueue)
    for (let i = 0; i < 30; i++) {
      if (notifyProcessed >= 1) break
      await delay(100)
    }
    expect(notifyProcessed).toBe(1)

    // Drop the dedicated listen backend. On reconnect, forceFetchLnWorkers() forces
    // a fetch for notify-enabled workers (and skips the plain one) to recover any
    // notifications missed during the outage.
    const killer = await helper.getDb()
    try {
      await terminateListener(killer, ctx.schema)
    } finally {
      await killer.close()
    }

    // After recovery a fresh notify-gated send is delivered again.
    await delay(1500)
    await boss.send(notifyQueue)
    for (let i = 0; i < 40; i++) {
      if (notifyProcessed >= 2) break
      await delay(100)
    }
    expect(notifyProcessed).toBe(2)
  })

  helper.itPglite('emits notListening when the listener drops, listening when it is back, and neither on stop', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
    const boss = ctx.boss
    boss.on('error', () => {})

    const seen: unknown[] = []
    boss.on('listening', event => seen.push(event))
    boss.on('notListening', () => seen.push('notListening'))

    const killer = await helper.getDb()
    try {
      await terminateListener(killer, ctx.schema)

      for (let i = 0; i < 100; i++) {
        if (seen.length >= 2) break
        await delay(100)
      }
    } finally {
      await killer.close()
    }

    const outage = ['notListening', { attempts: 1, reconnected: true }]
    expect(seen).toEqual(outage)

    await boss.stop({ timeout: 2000 })
    expect(seen).toEqual(outage)
  })

  helper.itPglite('warns and continues polling when the database connection cannot LISTEN', async function () {
    const config = helper.getConfig({ schema: ctx.schema })

    // A bare adapter exposes only executeSql (no `listen` capability), like a user-supplied
    // transaction-pooled connection that can't hold a session for LISTEN/NOTIFY.
    const pool = new pg.Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password
    })
    const adapter = { executeSql: (text: string, values?: unknown[]) => pool.query(text, values) }

    const boss = new PgBoss({ ...config, db: adapter, useListenNotify: true })
    const warnings: any[] = []
    boss.on('warning', w => warnings.push(w))
    boss.on('error', () => {})

    await boss.start()

    try {
      const queue = ctx.schema
      await boss.createQueue(queue, { notify: true })

      const completed = new Promise<boolean>(resolve => {
        boss.work(queue, { pollingIntervalSeconds: 0.5 }, async () => resolve(true))
      })

      await boss.send(queue)

      expect(await completed).toBe(true)
      expect(warnings.some(w => w.type === 'listen_notify_unavailable')).toBe(true)
    } finally {
      await boss.stop({ timeout: 2000 })
      await pool.end()
    }
  })
})

// Runs on every backend, including those that don't implement LISTEN/NOTIFY (CockroachDB) or have
// it disabled (YugabyteDB). The producer inlines pg_notify into the insert when a queue opts into
// notify; on a noListenNotify backend that would error, so the producer must suppress it. These
// tests prove the suppression: producing to a notify-enabled queue must never throw and jobs must
// still be delivered by polling.
describe('notify producer bypass (all backends)', function () {
  it('send/insert/flow to a notify-enabled queue succeed and deliver via polling', async function () {
    // supervise:true runs the background resolver so the flow child unblocks once its parent
    // completes (unblocking moved off the completion hot path, issue #824).
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true, supervise: true, flowIntervalSeconds: 1, __test__bypass_flow_interval_check: true })
    const boss = ctx.boss
    const queue = ctx.schema
    await boss.createQueue(queue, { notify: true })

    const sendId = await boss.send(queue)
    expect(sendId).toBeTruthy()

    const insertIds = await boss.insert(queue, [{ data: { n: 1 } }], { returnId: true })
    expect(insertIds).toHaveLength(1)

    // A parent + dependent child on the notify-enabled queue exercises flow's notifyQueue path.
    await boss.flow([
      { ref: 'parent', name: queue, data: { n: 2 } },
      { ref: 'child', name: queue, data: { n: 3 }, dependsOn: ['parent'] }
    ])

    let processed = 0
    await boss.work(queue, { pollingIntervalSeconds: 0.5 }, async () => { processed++ })

    // send + insert + flow(parent, child) = 4 jobs; the child unblocks once the parent completes
    // and the background resolver runs.
    for (let i = 0; i < 60; i++) {
      if (processed >= 4) break
      await delay(100)
    }
    expect(processed).toBe(4)
  })
})

helper.describeListenNotify('listen/notify update', function () {
  helper.itPglite('update that pulls a future-dated job forward emits a NOTIFY', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    // future-dated => no NOTIFY at send time
    const id = await ctx.boss.send(queue, {}, { startAfter: 60 })

    const listener = await helper.rawListener(ctx.schema)

    try {
      await ctx.boss.update(queue, { v: 2 }, { id: id!, startAfter: new Date(Date.now() - 1000).toISOString() })
      await delay(500)
      expect(listener.received).toContain(queue)
    } finally {
      await listener.close()
    }
  })

  helper.itPglite('partial update that keeps the job future-dated emits no NOTIFY', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const id = await ctx.boss.send(queue, {}, { startAfter: 60 })

    const listener = await helper.rawListener(ctx.schema)

    try {
      // edits only the payload; start_after stays in the future
      await ctx.boss.update(queue, { v: 2 }, { id: id! })
      await delay(500)
      expect(listener.received).toHaveLength(0)
    } finally {
      await listener.close()
    }
  })

  helper.itPglite('update that moves startAfter to a future time emits a deferred NOTIFY', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const id = await ctx.boss.send(queue, {}, { startAfter: 60 })

    const listener = await helper.rawListener(ctx.schema)

    try {
      await ctx.boss.update(queue, { v: 2 }, { id: id!, startAfter: 5 })
      await delay(500)
      expect(listener.received).toHaveLength(1)
      const [name, delayMs] = listener.received[0].split('|')
      expect(name).toBe(queue)
      expect(Number(delayMs)).toBeGreaterThan(0)
      expect(Number(delayMs)).toBeLessThanOrEqual(6000)
    } finally {
      await listener.close()
    }
  })

  helper.itPglite('sends no NOTIFY for a job due past the 30 second cutoff', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const listener = await helper.rawListener(ctx.schema)

    try {
      const id = await ctx.boss.send(queue, {}, { startAfter: 60 })
      await ctx.boss.insert(queue, [{ data: {}, startAfter: 120 }, { data: {}, startAfter: 90 }])
      await ctx.boss.update(queue, { v: 2 }, { id: id!, startAfter: 45 })
      await ctx.boss.send(queue, {}, { startAfter: 20 })
      await delay(500)

      expect(listener.received).toHaveLength(1)
      const [name, delayMs] = listener.received[0].split('|')
      expect(name).toBe(queue)
      expect(Number(delayMs)).toBeLessThanOrEqual(20_000)
    } finally {
      await listener.close()
    }
  })

  helper.itPglite('update on a non-notify queue emits no NOTIFY', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: false })

    const id = await ctx.boss.send(queue, {}, { startAfter: 60 })

    const listener = await helper.rawListener(ctx.schema)

    try {
      await ctx.boss.update(queue, { v: 2 }, { id: id!, startAfter: new Date(Date.now() - 1000).toISOString() })
      await delay(500)
      expect(listener.received).toHaveLength(0)
    } finally {
      await listener.close()
    }
  })
})

helper.describeListenNotify('listen/notify requeue', function () {
  type Requeue = 'retry' | 'resume' | 'redrive'
  const REQUEUES: Requeue[] = ['retry', 'resume', 'redrive']

  // Sends a job and leaves it where `requeue` can put it back: failed, cancelled or dead-lettered.
  async function park (boss: PgBoss, queue: string, requeue: Requeue, options: SendOptions = {}): Promise<string> {
    const id = await boss.send(queue, {}, { retryLimit: 0, ...options })
    helper.assertTruthy(id)

    if (requeue === 'resume') {
      await boss.cancel(queue, id)
    } else {
      await boss.fetch(queue, { ignoreStartAfter: true })
      await boss.fail(queue, id)
    }

    return id
  }

  for (const requeue of REQUEUES) {
    it(`wakes a notify worker for a job put back by ${requeue}()`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
      const queue = ctx.schema
      const deadLetter = `${ctx.schema}_dlq`
      await ctx.boss.createQueue(deadLetter)
      await ctx.boss.createQueue(queue, { notify: true, deadLetter })
      const id = await park(ctx.boss, queue, requeue)

      let processed = 0
      await ctx.boss.work(queue, { notifyPollingIntervalSeconds: 30 }, async () => { processed++ })
      // Let the worker finish its initial fetch and settle into the 30 second backstop.
      await delay(500)
      expect(processed).toBe(0)

      if (requeue === 'redrive') {
        expect(await ctx.boss.redrive(deadLetter)).toBe(1)
      } else {
        expect((await ctx.boss[requeue](queue, id)).affected).toBe(1)
      }

      await vi.waitFor(() => expect(processed).toBe(1), { timeout: 5000 })
    })
  }

  for (const requeue of ['retry', 'resume'] as const) {
    helper.itPglite(`${requeue}() sends one NOTIFY for a set of jobs`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
      const queue = ctx.schema
      await ctx.boss.createQueue(queue, { notify: true })
      const ids = [await park(ctx.boss, queue, requeue), await park(ctx.boss, queue, requeue)]

      const listener = await helper.rawListener(ctx.schema)

      try {
        expect((await ctx.boss[requeue](queue, ids)).affected).toBe(2)
        // Neither job is failed or cancelled any more.
        expect((await ctx.boss[requeue](queue, ids)).affected).toBe(0)
        await delay(500)
        expect(listener.received).toEqual([queue])
      } finally {
        await listener.close()
      }
    })

    helper.itPglite(`${requeue}() carries the delay of a future-dated job, and sends nothing past the cutoff`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
      const queue = ctx.schema
      await ctx.boss.createQueue(queue, { notify: true })
      const later = await park(ctx.boss, queue, requeue, { startAfter: 60 })
      const soon = await park(ctx.boss, queue, requeue, { startAfter: 20 })

      const listener = await helper.rawListener(ctx.schema)

      try {
        await ctx.boss[requeue](queue, later)
        await ctx.boss[requeue](queue, soon)
        await delay(500)
        expect(listener.received).toHaveLength(1)
        const [name, delayMs] = listener.received[0].split('|')
        expect(name).toBe(queue)
        expect(Number(delayMs)).toBeGreaterThan(0)
        expect(Number(delayMs)).toBeLessThanOrEqual(20_000)
      } finally {
        await listener.close()
      }
    })

    helper.itPglite(`${requeue}() sends no NOTIFY on a non-notify queue`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
      const queue = ctx.schema
      await ctx.boss.createQueue(queue, { notify: false })
      const id = await park(ctx.boss, queue, requeue)

      const listener = await helper.rawListener(ctx.schema)

      try {
        expect((await ctx.boss[requeue](queue, id)).affected).toBe(1)
        await delay(500)
        expect(listener.received).toHaveLength(0)
      } finally {
        await listener.close()
      }
    })
  }

  helper.itPglite('resume() sends no NOTIFY for a job still blocked by its flow parent', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })
    const { child } = await ctx.boss.flow([
      { ref: 'parent', name: queue },
      { ref: 'child', name: queue, dependsOn: ['parent'] }
    ])
    await ctx.boss.cancel(queue, child)

    const listener = await helper.rawListener(ctx.schema)

    try {
      expect((await ctx.boss.resume(queue, child)).affected).toBe(1)
      await delay(500)
      expect(listener.received).toHaveLength(0)
    } finally {
      await listener.close()
    }
  })

  for (const distributed of [false, true]) {
    helper.itPglite(`redrive() sends one NOTIFY to each notify-enabled queue it moved jobs into${distributed ? ' (distributed)' : ''}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true, __test__distributed: distributed })
      const deadLetter = `${ctx.schema}_dlq`
      const [first, second, plain, idle] = ['first', 'second', 'plain', 'idle'].map(name => `${ctx.schema}_${name}`)
      await ctx.boss.createQueue(deadLetter, { notify: true })
      await ctx.boss.createQueue(first, { notify: true, deadLetter })
      await ctx.boss.createQueue(second, { notify: true, deadLetter })
      await ctx.boss.createQueue(plain, { notify: false, deadLetter })
      await ctx.boss.createQueue(idle, { notify: true, deadLetter })
      for (const queue of [first, first, second, plain]) await park(ctx.boss, queue, 'redrive')

      const listener = await helper.rawListener(ctx.schema)

      try {
        expect(await ctx.boss.redrive(deadLetter)).toBe(4)
        expect(await ctx.boss.redrive(deadLetter)).toBe(0)
        await delay(500)
        expect([...listener.received].sort()).toEqual([first, second])
      } finally {
        await listener.close()
      }
    })
  }

  it('wakes a notify worker of the dead letter queue for a job that fails for good', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
    const queue = ctx.schema
    const deadLetter = `${ctx.schema}_dlq`
    await ctx.boss.createQueue(deadLetter, { notify: true })
    await ctx.boss.createQueue(queue, { deadLetter })

    let processed = 0
    await ctx.boss.work(deadLetter, { notifyPollingIntervalSeconds: 30 }, async () => { processed++ })
    // Let the worker finish its initial fetch and settle into the 30 second backstop.
    await delay(500)
    expect(processed).toBe(0)

    await park(ctx.boss, queue, 'redrive')

    await vi.waitFor(() => expect(processed).toBe(1), { timeout: 5000 })
  })

  // Each way a job fails for good. Every one of them starts from two active jobs with no retries left.
  const DEAD_LETTERS: Record<string, (boss: PgBoss, queue: string, ids: string[]) => Promise<unknown>> = {
    'fail()': (boss, queue, ids) => boss.fail(queue, ids),
    'an expired job': (boss, queue) => backdate(boss, queue, 'started_on'),
    'a lost heartbeat': (boss, queue) => backdate(boss, queue, 'heartbeat_on')
  }

  async function backdate (boss: PgBoss, queue: string, column: 'started_on' | 'heartbeat_on') {
    await boss.getDb().executeSql(`UPDATE ${ctx.schema}.job SET ${column} = now() - interval '1 hour' WHERE name = $1`, [queue])
    await boss.supervise(queue)
  }

  for (const distributed of [false, true]) {
    const path = distributed ? ' (distributed)' : ''

    for (const [cause, failJobs] of Object.entries(DEAD_LETTERS)) {
      helper.itPglite(`${cause} sends one NOTIFY to the dead letter queue of a batch${path}`, async function () {
        ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true, __test__distributed: distributed })
        const queue = ctx.schema
        const deadLetter = `${ctx.schema}_dlq`
        await ctx.boss.createQueue(deadLetter, { notify: true })
        await ctx.boss.createQueue(queue, { deadLetter, retryLimit: 0, heartbeatSeconds: 60 })
        await ctx.boss.insert(queue, [{}, {}])
        const jobs = await ctx.boss.fetch(queue, { batchSize: 2 })
        expect(jobs).toHaveLength(2)

        const listener = await helper.rawListener(ctx.schema)

        try {
          await failJobs(ctx.boss, queue, jobs.map(job => job.id))
          expect(await ctx.boss.findJobs(deadLetter)).toHaveLength(2)
          await delay(500)
          expect(listener.received).toEqual([deadLetter])
        } finally {
          await listener.close()
        }
      })
    }

    for (const status of ['failed', 'deadletter'] as const) {
      helper.itPglite(`a ${status} result sends a NOTIFY to the dead letter queue${path}`, async function () {
        ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true, __test__distributed: distributed })
        const queue = ctx.schema
        const deadLetter = `${ctx.schema}_dlq`
        await ctx.boss.createQueue(deadLetter, { notify: true })
        await ctx.boss.createQueue(queue, { deadLetter, retryLimit: status === 'failed' ? 0 : 2 })
        await ctx.boss.send(queue)

        const listener = await helper.rawListener(ctx.schema)

        try {
          await ctx.boss.work(queue, { perJobResults: true }, async jobs => jobs.map(job => ({ id: job.id, status })))
          await vi.waitFor(() => expect(listener.received).toEqual([deadLetter]), { timeout: 5000 })
        } finally {
          await listener.close()
        }
      })
    }

    helper.itPglite(`fail() sends no NOTIFY for a job with retries left, or to a dead letter queue without notify${path}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true, __test__distributed: distributed })
      const queue = ctx.schema
      const [plain, loud] = ['plain', 'loud'].map(name => `${ctx.schema}_${name}`)
      await ctx.boss.createQueue(plain)
      await ctx.boss.createQueue(loud, { notify: true })
      await ctx.boss.createQueue(queue)

      const listener = await helper.rawListener(ctx.schema)

      try {
        const retried = await ctx.boss.send(queue, {}, { retryLimit: 1, deadLetter: loud })
        const quiet = await ctx.boss.send(queue, {}, { retryLimit: 0, deadLetter: plain })
        await ctx.boss.fetch(queue, { batchSize: 2 })
        expect((await ctx.boss.fail(queue, [retried!, quiet!])).affected).toBe(2)
        expect(await ctx.boss.findJobs(plain)).toHaveLength(1)
        expect(await ctx.boss.findJobs(loud)).toHaveLength(0)
        await delay(500)
        expect(listener.received).toEqual([])
      } finally {
        await listener.close()
      }
    })
  }
})

helper.describeListenNotify('listen/notify deferred wake-up', function () {
  it('wakes a notify worker when a deferred job (startAfter) becomes due', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true, clock })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const processed: unknown[] = []
    await ctx.boss.work(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async ([job]) => {
      processed.push(job.data)
    })

    await clock.tick(100)
    await ctx.boss.send(queue, { n: 1 }, { startAfter: 2 })
    // Allow async NOTIFY delivery before ticking the test clock.
    await delay(100)

    await clock.tick(1500)
    expect(processed).toEqual([])

    await clock.tick(600)
    expect(processed).toEqual([{ n: 1 }])
  })

  it('brings the wake-up timer forward for an earlier deferred job and still wakes for later ones', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true, clock })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const processed: string[] = []
    await ctx.boss.work<{ id: string }>(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async ([job]) => {
      processed.push(job.data.id)
    })

    await clock.tick(100)
    await ctx.boss.send(queue, { id: 'ten' }, { startAfter: 10 })
    await delay(100)
    await ctx.boss.send(queue, { id: 'two' }, { startAfter: 2 })
    await delay(100)
    await ctx.boss.send(queue, { id: 'fifteen' }, { startAfter: 15 })
    await delay(100)

    await clock.tick(2100)
    expect(processed).toEqual(['two'])

    await clock.tick(8000)
    expect(processed).toEqual(['two', 'ten'])

    await clock.tick(5000)
    expect(processed).toEqual(['two', 'ten', 'fifteen'])
  })

  it('wakes a notify worker for a deferred retry without waiting for the polling backstop', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true, clock })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    let attempts = 0
    await ctx.boss.work(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async () => {
      attempts++
      if (attempts === 1) throw new Error('try again later')
    })

    await clock.tick(100)
    await ctx.boss.send(queue, {}, { retryLimit: 1, retryDelay: 3 })
    await delay(100)
    await clock.tick(100)
    expect(attempts).toBe(1)

    await clock.tick(2500)
    expect(attempts).toBe(1)

    await clock.tick(600)
    expect(attempts).toBe(2)
  })

  it('wakes a notify worker for a retry with no delay', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    let attempts = 0
    await ctx.boss.work(queue, { notifyPollingIntervalSeconds: 30 }, async () => {
      attempts++
      if (attempts <= 5) throw new Error('try again now')
    })

    await delay(250)
    await ctx.boss.send(queue, {}, { retryLimit: 5, retryDelay: 0 })

    await vi.waitFor(() => expect(attempts).toBe(6), { timeout: 5000 })
  })

  it('wakes a notify worker for a job that came due while its handler ran', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true, clock })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    await ctx.boss.send(queue, { n: 1 })
    await ctx.boss.send(queue, { n: 2 }, { startAfter: 2 })
    // Lets both notifications pass before the worker exists.
    await delay(250)

    const { promise: released, resolve: release } = Promise.withResolvers<void>()
    const processed: number[] = []
    await ctx.boss.work<{ n: number }>(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async ([job]) => {
      processed.push(job.data.n)
      if (job.data.n === 1) await released
    })

    await vi.waitFor(() => expect(processed).toEqual([1]))
    await clock.tick(3000)
    release()
    await delay(250)

    await clock.tick(100)
    expect(processed).toEqual([1, 2])
  })

  it('wakes a notify worker for multiple deferred jobs that came due while its handler ran', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true, clock })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    await ctx.boss.send(queue, { n: 1 })
    await ctx.boss.send(queue, { n: 2 }, { startAfter: 1 })
    await ctx.boss.send(queue, { n: 3 }, { startAfter: 2 })
    // Lets all notifications pass before the worker exists.
    await delay(250)

    const { promise: released, resolve: release } = Promise.withResolvers<void>()
    const processed: number[] = []
    await ctx.boss.work<{ n: number }>(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async ([job]) => {
      processed.push(job.data.n)
      if (job.data.n === 1) await released
    })

    await vi.waitFor(() => expect(processed).toEqual([1]))
    await clock.tick(3000)
    release()

    await vi.waitFor(() => expect(processed).toEqual([1, 2, 3]), { timeout: 5000 })
  })

  it('wakes a notify worker for a deferred job after a handler deletes its own job', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true, clock })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    await ctx.boss.send(queue, { n: 1 })
    await ctx.boss.send(queue, { n: 2 }, { startAfter: 2 })
    await delay(250)

    const { promise: released, resolve: release } = Promise.withResolvers<void>()
    const processed: number[] = []
    await ctx.boss.work<{ n: number }>(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async ([job]) => {
      processed.push(job.data.n)
      if (job.data.n === 1) {
        await released
        await ctx.boss!.deleteJob(queue, job.id)
      }
    })

    await vi.waitFor(() => expect(processed).toEqual([1]))
    await clock.tick(3000)
    release()

    await vi.waitFor(() => expect(processed).toEqual([1, 2]), { timeout: 5000 })
  })

  it('a notify worker does not fetch in a loop for a job it cannot claim while a test clock stands still', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true, clock })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { policy: 'key_strict_fifo', notify: true })

    // The second job is due now and waits behind the first, which failed and holds the key.
    const processed: number[] = []
    await ctx.boss.send(queue, { n: 1 }, { singletonKey: 'A', retryLimit: 0 })
    await clock.tick(1000)
    await ctx.boss.send(queue, { n: 2 }, { singletonKey: 'A', retryLimit: 0 })
    await delay(250)

    const executeSql = vi.spyOn(ctx.boss.getDb(), 'executeSql')
    await ctx.boss.work<{ n: number }>(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async ([job]) => {
      processed.push(job.data.n)
      throw new Error('hold the key')
    })
    await delay(500)

    const fetches = executeSql.mock.calls.filter(([text]) => /SET\s+state = 'active'/.test(text)).length
    executeSql.mockRestore()

    expect(processed).toEqual([1])
    expect(fetches).toBeGreaterThan(0)
    expect(fetches).toBeLessThanOrEqual(4)
  })

  it('runs a lower-priority ready job promptly after a higher-priority job retries with no delay', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const hits: string[] = []
    await ctx.boss.work<{ id: string }>(queue, { batchSize: 1, notifyPollingIntervalSeconds: 30 }, async ([job]) => {
      hits.push(`${job.data.id}:${job.retryCount ?? 0}`)
      if (job.data.id === 'A' && job.retryCount === 0) {
        await delay(50)
        throw new Error('retry now')
      }
    })

    await delay(250)
    await ctx.boss.send(queue, { id: 'A' }, { retryLimit: 2, retryDelay: 0, priority: 10 })
    await ctx.boss.send(queue, { id: 'B' }, { retryLimit: 2, retryDelay: 0, priority: 5 })

    await vi.waitFor(() => expect(hits).toEqual(['A:0', 'A:1', 'B:0']), { timeout: 5000 })
  })

  it('discovers deferred jobs created before the worker started', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true, clock })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    await ctx.boss.send(queue, { pre: true }, { startAfter: 4 })

    const processed: unknown[] = []
    await ctx.boss.work(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async ([job]) => {
      processed.push(job.data)
    })

    await clock.tick(3500)
    expect(processed).toEqual([])

    await clock.tick(600)
    expect(processed).toEqual([{ pre: true }])
  })

  it('wakes a notify worker when update() pulls a deferred job to an earlier future time', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true, clock })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const processed: unknown[] = []
    await ctx.boss.work(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async ([job]) => {
      processed.push(job.data)
    })

    await clock.tick(100)
    const id = await ctx.boss.send(queue, { v: 1 }, { startAfter: 20 })
    await delay(100)

    await ctx.boss.update(queue, { v: 2 }, { id: id!, startAfter: 2 })
    await delay(100)

    await clock.tick(2100)
    expect(processed).toEqual([{ v: 2 }])
  })

  it('picks up a deferred job beyond the backstop interval once the backstop poll brings it into range', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true, clock })
    const queue = ctx.schema
    await ctx.boss.createQueue(queue, { notify: true })

    const processed: unknown[] = []
    await ctx.boss.work(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async ([job]) => {
      processed.push(job.data)
    })

    await clock.tick(100)
    await ctx.boss.send(queue, { far: true }, { startAfter: 45 })
    await delay(100)

    await clock.tick(31_000)
    expect(processed).toEqual([])

    // The backstop poll at 30s sees the remaining ~15s and arms the wake-up timer. The job runs at
    // 45s, before the next backstop poll at 60s.
    await clock.tick(15_000)
    expect(processed).toEqual([{ far: true }])
  })

  helper.itPglite('wakes a worker from a separate producer instance for a deferred job', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
    const producer = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const queue = ctx.schema

    try {
      await ctx.boss.createQueue(queue, { notify: true })

      let processedAt = 0
      await ctx.boss.work(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async () => {
        processedAt = Date.now()
      })

      await delay(250)

      const sentAt = Date.now()
      await producer.send(queue, { from: 'other' }, { startAfter: 2 })

      for (let i = 0; i < 60; i++) {
        if (processedAt) break
        await delay(100)
      }

      expect(processedAt).toBeGreaterThan(0)
      expect(processedAt - sentAt).toBeGreaterThanOrEqual(1500)
      expect(processedAt - sentAt).toBeLessThan(6000)
    } finally {
      await producer.stop({ timeout: 2000 })
    }
  })

  helper.itPglite('recovers a deferred job whose NOTIFY was missed during a listener reconnect', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, useListenNotify: true, noDefault: true })
    const boss = ctx.boss
    boss.on('error', () => {})
    const queue = ctx.schema
    await boss.createQueue(queue, { notify: true })

    let processedAt = 0
    await boss.work(queue, { pollingIntervalSeconds: 30, notifyPollingIntervalSeconds: 30 }, async () => {
      processedAt = Date.now()
    })

    await delay(250)

    // Drop the LISTEN session, then insert a deferred job without NOTIFY delivery (simulating a
    // NOTIFY lost during the outage). When the listener reconnects, forceFetchLnWorkers() runs a
    // gap-recovery fetch whose next-deferred lookup arms the wake-up timer for ~3s instead of 30s.
    const killer = await helper.getDb()
    try {
      await terminateListener(killer, ctx.schema)
      await killer.executeSql(
        `INSERT INTO ${ctx.schema}.job (name, state, start_after) VALUES ($1, 'created', ${ctx.schema}.job_now() + interval '3 seconds')`,
        [queue]
      )
    } finally {
      await killer.close()
    }

    const startedAt = Date.now()
    for (let i = 0; i < 100; i++) {
      if (processedAt) break
      await delay(100)
    }

    expect(processedAt).toBeGreaterThan(0)
    expect(processedAt - startedAt).toBeLessThan(12_000)
  })
})
