import { expect } from 'vitest'
import * as helper from './testHelper.ts'
import { assertTruthy } from './testHelper.ts'
import { ctx } from './hooks.ts'
import { policies } from '../src/index.ts'
import * as plans from '../src/plans.ts'
import { delay } from '../src/tools.ts'

const MISSING_UUID = '00000000-0000-0000-0000-000000000000'

describe('update', function () {
  it('should reject when neither id nor singletonKey is provided', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(ctx.boss.update(ctx.schema, { v: 1 })).rejects.toThrow(/exactly one of id or singletonKey/)
  })

  it('should reject when both id and singletonKey are provided', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(ctx.boss.update(ctx.schema, { v: 1 }, { id: MISSING_UUID, singletonKey: 'k' })).rejects.toThrow(/exactly one/)
  })

  it('should reject match when targeting by id', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(ctx.boss.update(ctx.schema, { v: 1 }, { id: MISSING_UUID, match: 'all' })).rejects.toThrow(/match is only valid/)
  })

  it('should reject an invalid match strategy', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    // @ts-ignore
    await expect(ctx.boss.update(ctx.schema, { v: 1 }, { singletonKey: 'k', match: 'bogus' })).rejects.toThrow(/match must be one of/)
  })

  it('should reject a negative deleteAfterSeconds', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(ctx.boss.update(ctx.schema, { v: 1 }, { id: MISSING_UUID, deleteAfterSeconds: -1 })).rejects.toThrow(/deleteAfterSeconds must be at least 0/)
  })

  it('should update a created job by id and preserve its id', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const id = await ctx.boss.send(ctx.schema, { v: 1 })
    assertTruthy(id)

    const result = await ctx.boss.update(ctx.schema, { v: 2 }, { id })
    expect(result).toEqual({ jobs: [id], updated: 1 })

    const job = await ctx.boss.getJobById(ctx.schema, id)
    assertTruthy(job)
    expect(job.data).toEqual({ v: 2 })
  })

  it('should clear the tier when the new group has none', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const id = await ctx.boss.send(ctx.schema, null, { group: { id: 'tenant-1', tier: 'enterprise' } })
    assertTruthy(id)

    await ctx.boss.update(ctx.schema, undefined, { id, group: { id: 'tenant-1' } })

    const job = await ctx.boss.getJobById(ctx.schema, id)
    expect(job).toMatchObject({ groupId: 'tenant-1', groupTier: null })
  })

  it('should keep the group and its tier when no group is supplied', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const id = await ctx.boss.send(ctx.schema, null, { group: { id: 'tenant-1', tier: 'enterprise' } })
    assertTruthy(id)

    await ctx.boss.update(ctx.schema, undefined, { id, priority: 5 })

    const job = await ctx.boss.getJobById(ctx.schema, id)
    expect(job).toMatchObject({ priority: 5, groupId: 'tenant-1', groupTier: 'enterprise' })
  })

  it.each(Object.values(policies))('should leave a job with the same id in another queue unchanged (%s)', async function (policy) {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const other = ctx.schema + '-other'
    await ctx.boss.createQueue(ctx.schema, { policy })
    await ctx.boss.createQueue(other, { policy })

    const id = await ctx.boss.send(ctx.schema, { v: 1 }, { singletonKey: 'k' })
    assertTruthy(id)
    // IDs are unique within a queue. Reusing this ID exposes an UPDATE
    // that matches the other queue even though only the first job has key 'k'.
    expect(await ctx.boss.send(other, { v: 1 }, { id, singletonKey: 'other' })).toBe(id)

    const result = await ctx.boss.update(ctx.schema, { v: 2 }, { singletonKey: 'k' })
    expect(result).toEqual({ jobs: [id], updated: 1 })
    expect((await ctx.boss.getJobById(other, id))?.data).toEqual({ v: 1 })
  })

  // The plan is the planner's choice, so the check runs only on stock Postgres.
  const itPlan = it.skipIf(helper.isCockroachDb || helper.isYugabyteDb || helper.isCitus || helper.isPglite || helper.isDistributed)

  itPlan('should update a job by key through the (name, id) primary key on the shared table', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    const other = ctx.schema + '-other'
    await ctx.boss.createQueue(ctx.schema, { policy: 'singleton' })
    await ctx.boss.createQueue(other)
    await ctx.boss.send(ctx.schema, { v: 1 }, { singletonKey: 'k' })

    const db = await helper.getDb()
    try {
      // Enough completed jobs that the planner prefers an index over reading the table.
      await db.executeSql(`
        INSERT INTO ${ctx.schema}.job_common (name, singleton_key, state)
        SELECT CASE WHEN i % 2 = 0 THEN $1 ELSE $2 END, 'key-' || i, 'completed'
        FROM generate_series(1, 2000) i
      `, [ctx.schema, other])
      await db.executeSql(`ANALYZE ${ctx.schema}.job_common`)

      const sql = plans.updateJob(ctx.schema, 'job_common', ctx.schema, 'singletonKey', 'newest')
      const { rows } = await db.executeSql(`EXPLAIN (FORMAT JSON) ${sql}`, [JSON.stringify({ singletonKey: 'k', data: { v: 2 } })])

      const conditions: string[] = []
      const walk = (node: any) => {
        if (node['Index Name'] === 'job_common_pkey') conditions.push(node['Index Cond'])
        for (const child of node.Plans ?? []) walk(child)
      }
      walk(rows[0]['QUERY PLAN'][0].Plan)

      expect(conditions).toHaveLength(1)
      expect(conditions[0]).toMatch(/\bname\s*=/)
      expect(conditions[0]).toMatch(/\bid\s*=/)
    } finally {
      await db.close()
    }
  })

  it('should update scheduling options by id', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const id = await ctx.boss.send(ctx.schema, { v: 1 }, { priority: 1 })
    assertTruthy(id)

    await ctx.boss.update(ctx.schema, { v: 2 }, { id, priority: 5 })

    const job = await ctx.boss.getJobById(ctx.schema, id)
    assertTruthy(job)
    expect(job.priority).toBe(5)
  })

  it('should not update (or create) when the job is already active', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const id = await ctx.boss.send(ctx.schema, { v: 1 })
    assertTruthy(id)

    const [fetched] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(fetched)

    const result = await ctx.boss.update(ctx.schema, { v: 2 }, { id })
    expect(result).toEqual({ jobs: [], updated: 0 })

    const job = await ctx.boss.getJobById(ctx.schema, id)
    assertTruthy(job)
    expect(job.data).toEqual({ v: 1 })
  })

  it('should return an empty array when the job id does not exist', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const result = await ctx.boss.update(ctx.schema, { v: 2 }, { id: MISSING_UUID })
    expect(result).toEqual({ jobs: [], updated: 0 })
  })

  it('should update a created job by singletonKey', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const id = await ctx.boss.send(ctx.schema, { v: 1 }, { singletonKey: 'k' })
    assertTruthy(id)

    const result = await ctx.boss.update(ctx.schema, { v: 2 }, { singletonKey: 'k' })
    expect(result).toEqual({ jobs: [id], updated: 1 })

    const job = await ctx.boss.getJobById(ctx.schema, id)
    assertTruthy(job)
    expect(job.data).toEqual({ v: 2 })
  })

  it('should return an empty array when no job matches the singletonKey', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const result = await ctx.boss.update(ctx.schema, { v: 2 }, { singletonKey: 'nope' })
    expect(result).toEqual({ jobs: [], updated: 0 })
  })

  describe('multiple matches', function () {
    // A standard queue allows several pre-active jobs to share a singletonKey.
    async function seedThree () {
      const boss = ctx.boss = await helper.start(ctx.bossConfig)

      const id1 = await boss.send(ctx.schema, { n: 1 }, { singletonKey: 'k' })
      await delay(10)
      const id2 = await boss.send(ctx.schema, { n: 2 }, { singletonKey: 'k' })
      await delay(10)
      const id3 = await boss.send(ctx.schema, { n: 3 }, { singletonKey: 'k' })

      assertTruthy(id1)
      assertTruthy(id2)
      assertTruthy(id3)

      return { boss, id1, id2, id3 }
    }

    it('match: newest overwrites only the most recently created job', async function () {
      const { boss, id1, id2, id3 } = await seedThree()

      const result = await boss.update(ctx.schema, { updated: true }, { singletonKey: 'k', match: 'newest' })
      expect(result).toEqual({ jobs: [id3], updated: 1 })

      const [j1, j2, j3] = await Promise.all([
        boss.getJobById(ctx.schema, id1),
        boss.getJobById(ctx.schema, id2),
        boss.getJobById(ctx.schema, id3)
      ])

      expect(j1!.data).toEqual({ n: 1 })
      expect(j2!.data).toEqual({ n: 2 })
      expect(j3!.data).toEqual({ updated: true })
    })

    it('match: oldest overwrites only the earliest created job', async function () {
      const { boss, id1, id3 } = await seedThree()

      const result = await boss.update(ctx.schema, { updated: true }, { singletonKey: 'k', match: 'oldest' })
      expect(result).toEqual({ jobs: [id1], updated: 1 })

      const j1 = await boss.getJobById(ctx.schema, id1)
      const j3 = await boss.getJobById(ctx.schema, id3)
      expect(j1!.data).toEqual({ updated: true })
      expect(j3!.data).toEqual({ n: 3 })
    })

    it('match: all overwrites every matching job', async function () {
      const { boss, id1, id2, id3 } = await seedThree()

      const result = await boss.update(ctx.schema, { updated: true }, { singletonKey: 'k', match: 'all' })
      expect([...result.jobs].sort()).toEqual([id1, id2, id3].sort())
      expect(result.updated).toBe(3)

      const jobs = await Promise.all([
        boss.getJobById(ctx.schema, id1),
        boss.getJobById(ctx.schema, id2),
        boss.getJobById(ctx.schema, id3)
      ])

      for (const job of jobs) {
        expect(job!.data).toEqual({ updated: true })
      }
    })

    it('defaults to newest when match is omitted', async function () {
      const { boss, id3 } = await seedThree()
      const result = await boss.update(ctx.schema, { updated: true }, { singletonKey: 'k' })
      expect(result).toEqual({ jobs: [id3], updated: 1 })
    })
  })

  describe('partial edit', function () {
    it('editing data by id leaves other options untouched', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      const startAfter = new Date(Date.now() + 60_000).toISOString()
      const id = await ctx.boss.send(ctx.schema, { v: 1 }, { priority: 5, startAfter })
      assertTruthy(id)

      const result = await ctx.boss.update(ctx.schema, { v: 2 }, { id })
      expect(result).toEqual({ jobs: [id], updated: 1 })

      const job = await ctx.boss.getJobById(ctx.schema, id)
      assertTruthy(job)
      expect(job.data).toEqual({ v: 2 })
      expect(job.priority).toBe(5)
      expect(new Date(job.startAfter).toISOString()).toBe(startAfter)
    })

    it('editing one option leaves data and the rest untouched', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      const startAfter = new Date(Date.now() + 60_000).toISOString()
      const id = await ctx.boss.send(ctx.schema, { keep: 'me' }, { priority: 5, startAfter })
      assertTruthy(id)

      // pass undefined data => payload untouched, only priority changes
      await ctx.boss.update(ctx.schema, undefined, { id, priority: 9 })

      const job = await ctx.boss.getJobById(ctx.schema, id)
      assertTruthy(job)
      expect(job.priority).toBe(9)
      expect(job.data).toEqual({ keep: 'me' })
      expect(new Date(job.startAfter).toISOString()).toBe(startAfter)
    })

    it('editing by singletonKey leaves other options untouched', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      const startAfter = new Date(Date.now() + 60_000).toISOString()
      const id = await ctx.boss.send(ctx.schema, { v: 1 }, { singletonKey: 'k', priority: 3, startAfter })
      assertTruthy(id)

      await ctx.boss.update(ctx.schema, { v: 2 }, { singletonKey: 'k' })

      const job = await ctx.boss.getJobById(ctx.schema, id)
      assertTruthy(job)
      expect(job.data).toEqual({ v: 2 })
      expect(job.priority).toBe(3)
      expect(new Date(job.startAfter).toISOString()).toBe(startAfter)
    })
  })

  describe('startAfter / retention', function () {
    it('moving startAfter re-anchors keep_until by the original retention window', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      // retentionSeconds 60 => keep_until ≈ start_after + 60s
      const id = await ctx.boss.send(ctx.schema, { v: 1 }, { retentionSeconds: 60 })
      assertTruthy(id)

      const before = await helper.findJobs(ctx.schema, 'id = $1', [id])
      const origKeep = new Date(before.rows[0].keep_until).getTime()

      // push start an hour into the future; keep_until must slide with it, not stay in the past
      const startAfter = new Date(Date.now() + 3600_000).toISOString()
      await ctx.boss.update(ctx.schema, undefined, { id, startAfter })

      const after = await helper.findJobs(ctx.schema, 'id = $1', [id])
      const newStart = new Date(after.rows[0].start_after).getTime()
      const newKeep = new Date(after.rows[0].keep_until).getTime()

      expect(newKeep).toBeGreaterThan(origKeep)
      // the ~60s retention offset is preserved relative to the new start
      expect(Math.round((newKeep - newStart) / 1000)).toBe(60)
    })

    it('startAfter: 0 pulls a deferred job forward to now (not a silent no-op)', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      const startAfter = new Date(Date.now() + 3600_000).toISOString()
      const id = await ctx.boss.send(ctx.schema, { v: 1 }, { startAfter })
      assertTruthy(id)

      // deferred: not fetchable yet
      const [none] = await ctx.boss.fetch(ctx.schema)
      expect(none).toBeUndefined()

      // pull it forward; 0 must be honored, not coerced to undefined and dropped
      const result = await ctx.boss.update(ctx.schema, undefined, { id, startAfter: 0 })
      expect(result).toEqual({ jobs: [id], updated: 1 })

      const [job] = await helper.fetchWithRetry(ctx.boss, ctx.schema)
      expect(job?.id).toBe(id)
    })

    it('resolves a startAfter date time string with an offset to the same instant', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      const id = await ctx.boss.send(ctx.schema, { v: 1 })
      assertTruthy(id)

      // the same instant as 2027-01-01T08:00:00Z, spelled with a +05:30 offset
      await ctx.boss.update(ctx.schema, undefined, { id, startAfter: '2027-01-01T13:30:00+05:30' })

      const job = await ctx.boss.getJobById(ctx.schema, id)
      assertTruthy(job)
      expect(new Date(job.startAfter).toISOString()).toBe('2027-01-01T08:00:00.000Z')
    })

    it('resolves a zone-less startAfter date time string as UTC', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      const id = await ctx.boss.send(ctx.schema, { v: 1 })
      assertTruthy(id)

      // no zone designator: pinned to UTC rather than resolved in the database session's TimeZone
      await ctx.boss.update(ctx.schema, undefined, { id, startAfter: '2027-01-01T08:00:00' })

      const job = await ctx.boss.getJobById(ctx.schema, id)
      assertTruthy(job)
      expect(new Date(job.startAfter).toISOString()).toBe('2027-01-01T08:00:00.000Z')
    })

    it('still accepts a relative interval string for startAfter', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      const id = await ctx.boss.send(ctx.schema, { v: 1 })
      assertTruthy(id)

      const before = Date.now()
      await ctx.boss.update(ctx.schema, undefined, { id, startAfter: '1 hour' })

      const job = await ctx.boss.getJobById(ctx.schema, id)
      assertTruthy(job)

      const startAfterMs = new Date(job.startAfter).getTime()
      expect(startAfterMs).toBeGreaterThan(before + 59 * 60 * 1000)
      expect(startAfterMs).toBeLessThan(before + 61 * 60 * 1000)
    })
  })

  describe('object API', function () {
    it('should update a job passed as a single object argument', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      const id = await ctx.boss.send(ctx.schema, { v: 1 })
      assertTruthy(id)

      const result = await ctx.boss.update({ name: ctx.schema, data: { v: 2 }, options: { id } })
      expect(result).toEqual({ jobs: [id], updated: 1 })

      const job = await ctx.boss.getJobById(ctx.schema, id)
      assertTruthy(job)
      expect(job.data).toEqual({ v: 2 })
    })

    it('should edit only options when data is omitted', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)

      const id = await ctx.boss.send(ctx.schema, { keep: 'me' }, { priority: 1 })
      assertTruthy(id)

      await ctx.boss.update({ name: ctx.schema, options: { id, priority: 9 } })

      const job = await ctx.boss.getJobById(ctx.schema, id)
      assertTruthy(job)
      expect(job.priority).toBe(9)
      expect(job.data).toEqual({ keep: 'me' })
    })

    it('should reject the object form when neither id nor singletonKey is provided', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)
      await expect(ctx.boss.update({ name: ctx.schema, data: { v: 1 } })).rejects.toThrow(/exactly one of id or singletonKey/)
    })

    it('should reject the object form with more than one argument', async function () {
      ctx.boss = await helper.start(ctx.bossConfig)
      // @ts-ignore - deliberately misusing the object overload
      await expect(ctx.boss.update({ name: ctx.schema, options: { id: MISSING_UUID } }, { v: 1 })).rejects.toThrow(/object API only accepts 1 argument/)
    })
  })

  it('should work on a partitioned queue', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    await ctx.boss.createQueue(ctx.schema, { partition: true })

    const id = await ctx.boss.send(ctx.schema, { v: 1 }, { singletonKey: 'k' })
    assertTruthy(id)

    const result = await ctx.boss.update(ctx.schema, { v: 2 }, { singletonKey: 'k' })
    expect(result).toEqual({ jobs: [id], updated: 1 })

    const job = await ctx.boss.getJobById(ctx.schema, id)
    expect(job!.data).toEqual({ v: 2 })
  })
})
