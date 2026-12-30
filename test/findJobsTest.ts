import { expect } from 'vitest'
import * as helper from './testHelper.ts'
import { ctx } from './hooks.ts'

describe('findJobs', function () {
  it('should reject missing queue argument', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    await expect(async () => {
      // @ts-ignore
      await ctx.boss.findJobs()
    }).rejects.toThrow()
  })

  it('should find a job by id', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobId = await ctx.boss.send(ctx.schema, { foo: 'bar' })
    helper.assertTruthy(jobId)

    const jobs = await ctx.boss.findJobs(ctx.schema, { id: jobId })

    expect(jobs.length).toBe(1)
    expect(jobs[0].id).toBe(jobId)
    expect(jobs[0].data).toEqual({ foo: 'bar' })
  })

  it('should find a job by singletonKey', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobId = await ctx.boss.send(ctx.schema, { test: 1 }, { singletonKey: 'my-unique-key' })
    helper.assertTruthy(jobId)

    // Send another job without singletonKey
    await ctx.boss.send(ctx.schema, { test: 2 })

    const jobs = await ctx.boss.findJobs(ctx.schema, { key: 'my-unique-key' })

    expect(jobs.length).toBe(1)
    expect(jobs[0].id).toBe(jobId)
    expect(jobs[0].singletonKey).toBe('my-unique-key')
  })

  it('should find jobs by data', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await ctx.boss.send(ctx.schema, { type: 'email', to: 'user1@test.com' })
    await ctx.boss.send(ctx.schema, { type: 'email', to: 'user2@test.com' })
    await ctx.boss.send(ctx.schema, { type: 'sms', to: '555-1234' })

    const emailJobs = await ctx.boss.findJobs<{ type: string }>(ctx.schema, { data: { type: 'email' } })

    expect(emailJobs.length).toBe(2)
    expect(emailJobs.every(j => j.data?.type === 'email')).toBe(true)
  })

  it('should find jobs by data matching 2 key value pairs', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const data1 = { type: 'email', to: 'your@mom.com' }

    await ctx.boss.send(ctx.schema, { foo: 'bar' })
    await ctx.boss.send(ctx.schema, data1)
    await ctx.boss.send(ctx.schema)

    const jobs = await ctx.boss.findJobs(ctx.schema, { data: data1 })

    assert(jobs.length === 1, `Expected 1 job, found ${jobs.length}`)

    expect(jobs[0].data).toEqual(data1)
  })

  it('should find only queued jobs when queued option is true', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    // Create jobs
    const jobId1 = await ctx.boss.send(ctx.schema, { order: 1 })
    const jobId2 = await ctx.boss.send(ctx.schema, { order: 2 })
    helper.assertTruthy(jobId1)
    helper.assertTruthy(jobId2)

    // Fetch one job to make it active
    await ctx.boss.fetch(ctx.schema)

    // Find only queued jobs
    const queuedJobs = await ctx.boss.findJobs(ctx.schema, { queued: true })

    expect(queuedJobs.length).toBe(1)
    expect(queuedJobs[0].state).toMatch(/created|retry/)
  })

  it('should find all jobs when queued option is false', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await ctx.boss.send(ctx.schema, { order: 1 })
    await ctx.boss.send(ctx.schema, { order: 2 })

    // Fetch one job to make it active
    await ctx.boss.fetch(ctx.schema)

    // Find all jobs (default queued: false)
    const allJobs = await ctx.boss.findJobs(ctx.schema)

    expect(allJobs.length).toBe(2)
  })

  it('should combine id and queued filters', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobId = await ctx.boss.send(ctx.schema, { test: 1 })
    helper.assertTruthy(jobId)

    // Fetch the job to make it active
    await ctx.boss.fetch(ctx.schema)

    // Should not find the job when filtering for queued only
    const queuedJobs = await ctx.boss.findJobs(ctx.schema, { id: jobId, queued: true })
    expect(queuedJobs.length).toBe(0)

    // Should find the job without queued filter
    const allJobs = await ctx.boss.findJobs(ctx.schema, { id: jobId })
    expect(allJobs.length).toBe(1)
  })

  it('should combine key and data filters', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await ctx.boss.send(ctx.schema, { category: 'A', value: 1 }, { singletonKey: 'key-1' })
    await ctx.boss.send(ctx.schema, { category: 'B', value: 2 }, { singletonKey: 'key-1' })
    await ctx.boss.send(ctx.schema, { category: 'A', value: 3 }, { singletonKey: 'key-2' })

    const jobs = await ctx.boss.findJobs<{ category: string }>(ctx.schema, {
      key: 'key-1',
      data: { category: 'A' }
    })

    expect(jobs.length).toBe(1)
    expect(jobs[0].singletonKey).toBe('key-1')
    expect(jobs[0].data.category).toBe('A')
  })

  it('should return empty array when no jobs match', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await ctx.boss.send(ctx.schema, { test: 1 })

    const jobs = await ctx.boss.findJobs(ctx.schema, { id: '00000000-0000-0000-0000-000000000000' })

    expect(jobs).toEqual([])
  })

  it('should return all metadata for found jobs', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const jobId = await ctx.boss.send(ctx.schema, { test: 1 }, {
      singletonKey: 'meta-test',
      priority: 5
    })
    helper.assertTruthy(jobId)

    const jobs = await ctx.boss.findJobs(ctx.schema, { id: jobId })

    expect(jobs.length).toBe(1)
    const job = jobs[0]

    expect(job.id).toBe(jobId)
    expect(job.name).toBe(ctx.schema)
    expect(job.singletonKey).toBe('meta-test')
    expect(job.priority).toBe(5)
    expect(job.state).toBeDefined()
    expect(job.retryLimit).toBeDefined()
    expect(job.retryCount).toBeDefined()
    expect(job.createdOn).toBeDefined()
    expect(job.startAfter).toBeDefined()
  })

  it('should return at most limit jobs', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await ctx.boss.send(ctx.schema, { type: 'email' })
    await ctx.boss.send(ctx.schema, { type: 'email' })
    await ctx.boss.send(ctx.schema, { type: 'email' })
    await ctx.boss.send(ctx.schema, { type: 'sms' })

    expect((await ctx.boss.findJobs(ctx.schema, { limit: 2 })).length).toBe(2)

    const emailJobs = await ctx.boss.findJobs<{ type: string }>(ctx.schema, { data: { type: 'email' }, limit: 2 })
    expect(emailJobs.length).toBe(2)
    expect(emailJobs.every(j => j.data?.type === 'email')).toBe(true)

    expect((await ctx.boss.findJobs(ctx.schema, { limit: 10 })).length).toBe(4)
  })

  it('should reject a limit that is not a positive integer', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    for (const limit of [0, 1.5, 100_001]) {
      await expect(ctx.boss.findJobs(ctx.schema, { limit })).rejects.toThrow('findJobs: limit must be an integer between 1 and 100000')
    }
  })

  it('should return at most 1000 jobs by default', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await ctx.boss.insert(ctx.schema, Array.from({ length: 1001 }, (_, i) => ({ data: { i } })))

    expect((await ctx.boss.findJobs(ctx.schema)).length).toBe(1000)
  })

  it('should return jobs oldest first, so a limit takes the oldest', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      ids.push((await ctx.boss.send(ctx.schema, { i }))!)
    }

    expect((await ctx.boss.findJobs(ctx.schema)).map(j => j.id)).toEqual(ids)
    expect((await ctx.boss.findJobs(ctx.schema, { limit: 2 })).map(j => j.id)).toEqual(ids.slice(0, 2))
  })

  it('should find the most recently started completed job before applying the limit', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const failed = (await ctx.boss.send(ctx.schema, { schedule: 'hourly' }))!
    const latest = (await ctx.boss.send(ctx.schema, { schedule: 'hourly' }))!
    const earliest = (await ctx.boss.send(ctx.schema, { schedule: 'hourly' }))!
    const other = (await ctx.boss.send(ctx.schema, { schedule: 'daily' }))!

    const db = ctx.boss.getDb()
    const { table } = (await ctx.boss.getQueue(ctx.schema))!
    for (const [id, time, state] of [
      [earliest, '2026-01-01T01:00:00Z', 'completed'],
      [latest, '2026-01-01T02:00:00Z', 'completed'],
      [failed, '2026-01-01T03:00:00Z', 'failed'],
      [other, '2026-01-01T04:00:00Z', 'completed']
    ]) {
      await db.executeSql(`update ${ctx.schema}.${table} set started_on = $3::timestamptz, state = $4::${ctx.schema}.job_state where name = $1 and id = $2`, [ctx.schema, id, time, state])
    }

    const options = {
      where: { data: { schedule: 'hourly' }, state: 'completed' },
      orderBy: { startedOn: 'desc' },
      limit: 1
    } as const
    const matches = await ctx.boss.findJobs(ctx.schema, options)
    expect(matches.map(job => job.id)).toEqual([latest])
    const next = await ctx.boss.findJobs(ctx.schema, { ...options, after: latest })
    expect(next.map(job => job.id)).toEqual([earliest])
  })

  it('should page through start times with ties, microseconds and unstarted jobs', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const ids = Array.from({ length: 5 }, (_, i) => `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    await ctx.boss.insert(ctx.schema, ids.map(id => ({ id })))
    const db = ctx.boss.getDb()
    const { table } = (await ctx.boss.getQueue(ctx.schema))!
    for (const [id, time] of [
      [ids[0], '2026-01-01T01:00:00.000001Z'],
      [ids[1], '2026-01-01T01:00:00.000002Z'],
      [ids[2], '2026-01-01T01:00:00.000002Z']
    ]) {
      await db.executeSql(`update ${ctx.schema}.${table} set started_on = $3::timestamptz where name = $1 and id = $2`, [ctx.schema, id, time])
    }

    for (const [direction, indexes] of [
      ['asc', [0, 1, 2, 3, 4]],
      ['desc', [2, 1, 0, 4, 3]]
    ] as const) {
      const orderBy = { startedOn: direction }
      let after: string | undefined
      for (const expectedIndex of indexes) {
        const page = await ctx.boss.findJobs(ctx.schema, { orderBy, limit: 1, after })
        expect(page.map(job => job.id)).toEqual([ids[expectedIndex]])
        after = page[0].id
      }
      expect(await ctx.boss.findJobs(ctx.schema, { orderBy, limit: 1, after })).toEqual([])
    }
  })

  it('should page through completion times with ties and microseconds, and leave out unfinished jobs', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const ids = Array.from({ length: 5 }, (_, i) => `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    await ctx.boss.insert(ctx.schema, ids.map(id => ({ id })))
    const db = ctx.boss.getDb()
    const { table } = (await ctx.boss.getQueue(ctx.schema))!
    for (const [id, time] of [
      [ids[0], '2026-01-01T01:00:00.000001Z'],
      [ids[1], '2026-01-01T01:00:00.000002Z'],
      [ids[2], '2026-01-01T01:00:00.000002Z'],
      [ids[3], '2026-01-01T01:00:00.000003Z']
    ]) {
      await db.executeSql(`update ${ctx.schema}.${table} set completed_on = $3::timestamptz, state = 'completed' where name = $1 and id = $2`, [ctx.schema, id, time])
    }

    for (const [direction, indexes] of [
      ['asc', [0, 1, 2, 3]],
      ['desc', [3, 2, 1, 0]]
    ] as const) {
      const orderBy = { completedOn: direction }
      let after: string | undefined
      for (const expectedIndex of indexes) {
        const page = await ctx.boss.findJobs(ctx.schema, { orderBy, limit: 1, after })
        expect(page.map(job => job.id)).toEqual([ids[expectedIndex]])
        after = page[0].id
      }
      expect(await ctx.boss.findJobs(ctx.schema, { orderBy, limit: 1, after })).toEqual([])
    }
  })

  it('should order completed, failed and cancelled jobs by completion time, and leave out retrying, resumed and queued jobs', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const completed = (await ctx.boss.send(ctx.schema))!
    const failed = (await ctx.boss.send(ctx.schema, null, { retryLimit: 0 }))!
    const retrying = (await ctx.boss.send(ctx.schema, null, { retryLimit: 1 }))!
    const cancelled = (await ctx.boss.send(ctx.schema))!
    const resumed = (await ctx.boss.send(ctx.schema))!
    await ctx.boss.send(ctx.schema)
    await ctx.boss.fetch(ctx.schema, { batchSize: 3 })
    await ctx.boss.complete(ctx.schema, completed)
    await ctx.boss.fail(ctx.schema, failed)
    await ctx.boss.fail(ctx.schema, retrying)
    await ctx.boss.cancel(ctx.schema, cancelled)
    await ctx.boss.cancel(ctx.schema, resumed)
    await ctx.boss.resume(ctx.schema, resumed)

    const jobs = await ctx.boss.findJobs(ctx.schema, { orderBy: { completedOn: 'desc' } })
    expect(jobs.map(job => job.id)).toEqual([cancelled, failed, completed])
    await expect(ctx.boss.findJobs(ctx.schema, { orderBy: { completedOn: 'desc' }, after: resumed }))
      .rejects.toThrow('findJobs: after names a job that has no completion time')
  })

  it('should page by creation time in descending order', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const first = (await ctx.boss.send(ctx.schema))!
    const second = (await ctx.boss.send(ctx.schema))!
    const third = (await ctx.boss.send(ctx.schema))!
    const orderBy = { createdOn: 'desc' } as const

    expect((await ctx.boss.findJobs(ctx.schema, { orderBy, limit: 2 })).map(job => job.id)).toEqual([third, second])
    expect((await ctx.boss.findJobs(ctx.schema, { orderBy, after: second })).map(job => job.id)).toEqual([first])
  })

  it('should filter by where on id, singletonKey, data and state together', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const job = (await ctx.boss.send(ctx.schema, { source: 'nested' }, { singletonKey: 'kept' }))!
    await ctx.boss.send(ctx.schema, { source: 'nested' }, { singletonKey: 'other' })
    await ctx.boss.fetch(ctx.schema, { batchSize: 2 })
    const where = { id: job, singletonKey: 'kept', data: { source: 'nested' }, state: 'active' } as const

    expect((await ctx.boss.findJobs(ctx.schema, { where })).map(job => job.id)).toEqual([job])
    expect(await ctx.boss.findJobs(ctx.schema, { where: { ...where, singletonKey: 'other' } })).toEqual([])
    expect(await ctx.boss.findJobs(ctx.schema, { where: { ...where, state: 'created' } })).toEqual([])
  })

  it('should match an active job by singletonKey in where, which the top-level key with queued would not', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const job = (await ctx.boss.send(ctx.schema, null, { singletonKey: 'k' }))!
    await ctx.boss.fetch(ctx.schema)

    expect((await ctx.boss.findJobs(ctx.schema, { where: { singletonKey: 'k' } })).map(job => job.id)).toEqual([job])
    expect(await ctx.boss.findJobs(ctx.schema, { key: 'k', queued: true })).toEqual([])
  })

  it('should ignore where keys whose value is undefined', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const job = (await ctx.boss.send(ctx.schema))!

    expect((await ctx.boss.findJobs(ctx.schema, { where: { id: undefined, singletonKey: undefined } })).map(job => job.id)).toEqual([job])
  })

  it('should reject an unknown where key and name it', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await ctx.boss.send(ctx.schema, null, { singletonKey: 'k' })

    for (const key of ['key', 'queued', 'singleton_key', 'completedOn']) {
      await expect(ctx.boss.findJobs(ctx.schema, { where: { [key]: 'k' } as never })).rejects.toThrow(`findJobs: unknown where key ${key}`)
    }
  })

  it('should reject where combined with a top-level filter', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    for (const options of [{ key: 'k' }, { id: '00000000-0000-4000-8000-000000000000' }, { data: {} }, { queued: false }, { queued: true, key: 'k' }]) {
      await expect(ctx.boss.findJobs(ctx.schema, { ...options, where: {} })).rejects.toThrow('findJobs: where can\'t be combined with the top-level')
    }
    await expect(ctx.boss.findJobs(ctx.schema, { queued: true, key: 'k', where: {} })).rejects.toThrow('top-level key, queued')
  })

  it('rejects invalid nested filters and sort orders', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    for (const orderBy of [null, {}, { startedOn: 'asc', createdOn: 'desc' }, { createdOn: 'sideways' }, { retainedOn: 'desc' }]) {
      await expect(ctx.boss.findJobs(ctx.schema, { orderBy: orderBy as never })).rejects.toThrow('findJobs: orderBy')
    }
    await expect(ctx.boss.findJobs(ctx.schema, { where: [] as never })).rejects.toThrow('findJobs: where')
    await expect(ctx.boss.findJobs(ctx.schema, { where: { state: 'unknown' as never } })).rejects.toThrow('findJobs: invalid job state (accepted: created, retry')
  })

  it('should combine all filters together', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const targetId = await ctx.boss.send(ctx.schema, { type: 'target', value: 42 }, { singletonKey: 'unique' })
    helper.assertTruthy(targetId)

    await ctx.boss.send(ctx.schema, { type: 'other', value: 1 }, { singletonKey: 'unique' })
    await ctx.boss.send(ctx.schema, { type: 'target', value: 2 }, { singletonKey: 'different' })

    const jobs = await ctx.boss.findJobs(ctx.schema, {
      id: targetId,
      key: 'unique',
      data: { type: 'target' },
      queued: true
    })

    expect(jobs.length).toBe(1)
    expect(jobs[0].id).toBe(targetId)
  })
})
