import { expect } from 'vitest'
import * as helper from './testHelper.ts'
import { assertTruthy } from './testHelper.ts'
import { ctx } from './hooks.ts'
import * as plans from '../src/plans.ts'

const SOME_UUID = '00000000-0000-0000-0000-000000000000'

describe('upsert', function () {
  // The JSONB key-existence operator `?` collides with knex's positional-binding parser (issue #837:
  // "Expected 1 bindings, saw 10"). The update SQL must use the jsonb_exists() function form instead.
  // Key presence is tested with `(o.data -> 'key') IS NOT NULL`: no `?` operator, which a knex
  // adapter would read as a placeholder, and no jsonb_exists(), which CockroachDB does not have.
  it('generates update SQL free of the ? operator (knex adapter compatibility)', function () {
    const sqls = [
      plans.updateJob('pgboss', 'job', 'q', 'id', 'newest'),
      plans.updateJob('pgboss', 'job', 'q', 'singletonKey', 'all', true),
      plans.updateQueue('pgboss')
    ]
    for (const sql of sqls) {
      expect(sql).not.toMatch(/\?/)
      expect(sql).not.toContain('jsonb_exists')
      expect(sql).toMatch(/\(o\.data -> '\w+'\) IS NOT NULL/)
    }
  })

  it('should reject when neither id nor singletonKey is provided', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(ctx.boss.upsert(ctx.schema, { v: 1 })).rejects.toThrow(/exactly one of id or singletonKey/)
  })

  it('should reject when both id and singletonKey are provided', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(ctx.boss.upsert(ctx.schema, { v: 1 }, { id: SOME_UUID, singletonKey: 'k' })).rejects.toThrow(/exactly one/)
  })

  it('should reject a negative deleteAfterSeconds', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(ctx.boss.upsert(ctx.schema, { v: 1 }, { singletonKey: 'k', deleteAfterSeconds: -1 })).rejects.toThrow(/deleteAfterSeconds must be at least 0/)
  })

  it('should reject upsert by id on a key_strict_fifo queue', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo' })
    await expect(ctx.boss.upsert(ctx.schema, { v: 1 }, { id: SOME_UUID })).rejects.toThrow(/key_strict_fifo/)
  })

  it('should insert a new job with the given id when none exists (by id)', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const result = await ctx.boss.upsert(ctx.schema, { v: 1 }, { id: SOME_UUID })
    expect(result).toEqual({ jobs: [SOME_UUID], updated: 0, inserted: 1 })

    const job = await ctx.boss.getJobById(ctx.schema, SOME_UUID)
    assertTruthy(job)
    expect(job.data).toEqual({ v: 1 })
  })

  it('should update an existing pre-active job in place by id', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const id = await ctx.boss.send(ctx.schema, { v: 1 })
    assertTruthy(id)

    const result = await ctx.boss.upsert(ctx.schema, { v: 2 }, { id })
    expect(result).toEqual({ jobs: [id], updated: 1, inserted: 0 })

    const job = await ctx.boss.getJobById(ctx.schema, id)
    assertTruthy(job)
    expect(job.data).toEqual({ v: 2 })
  })

  it('should insert a new job when none exists for the key', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const result = await ctx.boss.upsert(ctx.schema, { v: 1 }, { singletonKey: 'k' })
    expect(result.inserted).toBe(1)
    expect(result.updated).toBe(0)
    expect(result.jobs).toHaveLength(1)

    const job = await ctx.boss.getJobById(ctx.schema, result.jobs[0])
    assertTruthy(job)
    expect(job.data).toEqual({ v: 1 })
    expect(job.singletonKey).toBe('k')
  })

  it('should update the existing pre-active job in place, preserving its id', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const id = await ctx.boss.send(ctx.schema, { v: 1 }, { singletonKey: 'k' })
    assertTruthy(id)

    const result = await ctx.boss.upsert(ctx.schema, { v: 2 }, { singletonKey: 'k' })
    expect(result).toEqual({ jobs: [id], updated: 1, inserted: 0 })

    const job = await ctx.boss.getJobById(ctx.schema, id)
    assertTruthy(job)
    expect(job.data).toEqual({ v: 2 })
  })

  it('should insert a fresh job when the existing one is already active', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const id = await ctx.boss.send(ctx.schema, { v: 1 }, { singletonKey: 'k' })
    assertTruthy(id)

    const [fetched] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(fetched)

    const result = await ctx.boss.upsert(ctx.schema, { v: 2 }, { singletonKey: 'k' })
    expect(result.inserted).toBe(1)
    expect(result.updated).toBe(0)
    expect(result.jobs).toHaveLength(1)
    expect(result.jobs[0]).not.toBe(id)

    const job = await ctx.boss.getJobById(ctx.schema, result.jobs[0])
    assertTruthy(job)
    expect(job.data).toEqual({ v: 2 })

    // the originally active job is untouched
    const original = await ctx.boss.getJobById(ctx.schema, id)
    expect(original!.state).toBe('active')
    expect(original!.data).toEqual({ v: 1 })
  })

  it('is a no-op when an active job already holds the key (exclusive policy)', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    await ctx.boss.createQueue(ctx.schema, { policy: 'exclusive' })

    const id = await ctx.boss.send(ctx.schema, { v: 1 }, { singletonKey: 'k' })
    assertTruthy(id)

    const [fetched] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(fetched) // id -> active

    // exclusive policy: the update skips the active job, the insert conflicts on the
    // active row (job_i6 covers state <= active), and the retry-update still finds nothing.
    const result = await ctx.boss.upsert(ctx.schema, { v: 2 }, { singletonKey: 'k' })
    expect(result).toEqual({ jobs: [], updated: 0, inserted: 0 })

    const original = await ctx.boss.getJobById(ctx.schema, id)
    expect(original!.state).toBe('active')
    expect(original!.data).toEqual({ v: 1 })
  })

  it('replaces the single queued job on a short-policy queue (issue #548)', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    await ctx.boss.createQueue(ctx.schema, { policy: 'short' })

    const first = await ctx.boss.upsert(ctx.schema, { body: 'v1' }, { singletonKey: 'article-42' })
    expect(first.inserted).toBe(1)
    expect(first.updated).toBe(0)
    const id = first.jobs[0]

    // a newer version arrives before the job is processed => overwrite in place, no duplicate
    const second = await ctx.boss.upsert(ctx.schema, { body: 'v2' }, { singletonKey: 'article-42' })
    expect(second).toEqual({ jobs: [id], updated: 1, inserted: 0 })

    // exactly one queued job remains, carrying the latest body
    const jobs = await ctx.boss.fetch(ctx.schema, { batchSize: 10 })
    expect(jobs).toHaveLength(1)
    expect(jobs[0].id).toBe(id)
    expect(jobs[0].data).toEqual({ body: 'v2' })
  })

  // job_i13 is what makes two upserts of one key agree when neither sees the other's job before it
  // inserts. 20 keys, since the race showed on nearly every pair before it (issue #942).
  it.each([
    { policy: 'standard', partition: false },
    { policy: 'singleton', partition: false },
    { policy: 'key_strict_fifo', partition: false },
    { policy: 'standard', partition: true }
  ] as const)('leaves one queued job per key after concurrent upserts ($policy, partition: $partition)', async function ({ policy, partition }) {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    await ctx.boss.createQueue(ctx.schema, { policy, partition })

    const keys = Array.from({ length: 20 }, (_, i) => `k${i}`)

    for (const singletonKey of keys) {
      const results = await Promise.all([
        ctx.boss.upsert(ctx.schema, { v: 'a' }, { singletonKey }),
        ctx.boss.upsert(ctx.schema, { v: 'b' }, { singletonKey })
      ])
      // One inserts and the other edits that job, in either order.
      expect(results.map(r => r.inserted).sort()).toEqual([0, 1])
      expect(new Set(results.flatMap(r => r.jobs)).size).toBe(1)
    }

    const jobs = await ctx.boss.findJobs(ctx.schema, { queued: true })
    expect(jobs.map(job => job.singletonKey).sort()).toEqual([...keys].sort())
  })

  it('leaves send() free to queue several jobs with one key on a standard queue', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await ctx.boss.send(ctx.schema, null, { singletonKey: 'k' })
    await ctx.boss.send(ctx.schema, null, { singletonKey: 'k' })
    // insert() cannot set upsert_by_key either, under either spelling.
    await ctx.boss.insert(ctx.schema, [{ singletonKey: 'k' }, { singletonKey: 'k', upsertByKey: true, upsert_by_key: true } as any])

    expect(await ctx.boss.findJobs(ctx.schema, { key: 'k', queued: true })).toHaveLength(4)
  })

  it('lets a failed upserted job go back to retry beside a newer upserted job', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const first = await ctx.boss.upsert(ctx.schema, { v: 1 }, { singletonKey: 'k' })
    const [fetched] = await ctx.boss.fetch(ctx.schema)
    expect(fetched.id).toBe(first.jobs[0])

    const second = await ctx.boss.upsert(ctx.schema, { v: 2 }, { singletonKey: 'k' })
    expect(second.inserted).toBe(1)

    await ctx.boss.fail(ctx.schema, fetched.id)

    expect((await ctx.boss.getJobById(ctx.schema, fetched.id))?.state).toBe('retry')
    expect(await ctx.boss.findJobs(ctx.schema, { key: 'k', queued: true })).toHaveLength(2)
  })

  it('resumes a cancelled upserted job beside a newer upserted job with the same key', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const first = await ctx.boss.upsert(ctx.schema, { v: 1 }, { singletonKey: 'k' })
    await ctx.boss.cancel(ctx.schema, first.jobs[0])
    const second = await ctx.boss.upsert(ctx.schema, { v: 2 }, { singletonKey: 'k' })
    expect(second.inserted).toBe(1)

    expect(await ctx.boss.resume(ctx.schema, first.jobs[0])).toMatchObject({ affected: 1 })
    expect(await ctx.boss.findJobs(ctx.schema, { key: 'k', queued: true })).toHaveLength(2)
  })

  // Postgres runs these at READ COMMITTED, where an upsert never fails with 40001, so a db that fails
  // the upsert's update on cue stands in for CockroachDB restarting the transaction.
  describe('serialization failure', function () {
    const isUpsertUpdate = (text: string) => text.includes("job.singleton_key = o.data->>'singletonKey'")

    async function flakyDb (failures: number, code = '40001') {
      const db = await helper.getDb()
      let calls = 0

      return {
        get calls () { return calls },
        executeSql: async (text: string, values?: unknown[]) => {
          if (isUpsertUpdate(text) && ++calls <= failures) {
            throw Object.assign(new Error('restart transaction'), { code })
          }
          return db.executeSql(text, values)
        },
        close: () => helper.isPglite ? Promise.resolve() : db.close()
      }
    }

    it('runs the upsert again after a serialization failure', async function () {
      const db = await flakyDb(1)

      try {
        ctx.boss = await helper.start({ ...ctx.bossConfig, db })
        const result = await ctx.boss.upsert(ctx.schema, { v: 1 }, { singletonKey: 'k' })

        expect(result.inserted).toBe(1)
        expect(db.calls).toBe(2)
      } finally {
        await ctx.boss?.stop({ graceful: false })
        await db.close()
      }
    })

    it('gives up after three serialization failures', async function () {
      const db = await flakyDb(Infinity)

      try {
        ctx.boss = await helper.start({ ...ctx.bossConfig, db })

        await expect(ctx.boss.upsert(ctx.schema, { v: 1 }, { singletonKey: 'k' })).rejects.toMatchObject({ code: '40001' })
        expect(db.calls).toBe(3)
      } finally {
        await ctx.boss?.stop({ graceful: false })
        await db.close()
      }
    })

    it('does not run the upsert again for any other error', async function () {
      const db = await flakyDb(Infinity, '23505')

      try {
        ctx.boss = await helper.start({ ...ctx.bossConfig, db })

        await expect(ctx.boss.upsert(ctx.schema, { v: 1 }, { singletonKey: 'k' })).rejects.toMatchObject({ code: '23505' })
        expect(db.calls).toBe(1)
      } finally {
        await ctx.boss?.stop({ graceful: false })
        await db.close()
      }
    })

    it('leaves a serialization failure in a db passed to upsert() to the caller', async function () {
      const db = await flakyDb(Infinity)

      try {
        ctx.boss = await helper.start(ctx.bossConfig)

        await expect(ctx.boss.upsert(ctx.schema, { v: 1 }, { singletonKey: 'k', db })).rejects.toMatchObject({ code: '40001' })
        expect(db.calls).toBe(1)
      } finally {
        await db.close()
      }
    })
  })

  describe('object API', function () {
    it('should insert then update a job passed as a single object argument', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      const inserted = await ctx.boss.upsert({ name: ctx.schema, data: { v: 1 }, options: { id: SOME_UUID } })
      expect(inserted).toEqual({ jobs: [SOME_UUID], updated: 0, inserted: 1 })

      const updated = await ctx.boss.upsert({ name: ctx.schema, data: { v: 2 }, options: { id: SOME_UUID } })
      expect(updated).toEqual({ jobs: [SOME_UUID], updated: 1, inserted: 0 })

      const job = await ctx.boss.getJobById(ctx.schema, SOME_UUID)
      assertTruthy(job)
      expect(job.data).toEqual({ v: 2 })
    })

    it('should reject the object form when neither id nor singletonKey is provided', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)
      await expect(ctx.boss.upsert({ name: ctx.schema, data: { v: 1 } })).rejects.toThrow(/exactly one of id or singletonKey/)
    })
  })

  it('should clear the tier of a matched job when the new group has none', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const singletonKey = 'report-1'
    const id = await ctx.boss.send(ctx.schema, null, { singletonKey, group: { id: 'tenant-1', tier: 'enterprise' } })
    assertTruthy(id)

    await ctx.boss.upsert(ctx.schema, null, { singletonKey, group: { id: 'tenant-1' } })

    const job = await ctx.boss.getJobById(ctx.schema, id)
    expect(job).toMatchObject({ groupId: 'tenant-1', groupTier: null })
  })
})
