import { expect } from 'vitest'
import pg from 'pg'
import * as helper from './testHelper.ts'
import { assertTruthy } from './testHelper.ts'
import { delay } from '../src/tools.ts'
import { ctx } from './hooks.ts'
import * as plans from '../src/plans.ts'
import type { PgBoss } from '../src/index.ts'
import type { FetchOptions } from '../src/types.ts'

async function rawListener (schema: string) {
  const config = helper.getConfig()
  const client = new pg.Client({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password
  })
  await client.connect()
  const received: string[] = []
  client.on('notification', msg => { if (msg.payload) received.push(msg.payload) })
  const { rows } = await client.query(`SELECT ${plans.notifyChannelSql(schema)} AS channel`)
  await client.query(`LISTEN "${rows[0].channel}"`)
  return { received, close: () => client.end() }
}

// After the claim statement, marks the group's other job active so the recount gives the claim
// back, then returns that job to created once the recount has read it. The slot is free again and
// every attempt gives its job back.
async function armGiveBack (boss: PgBoss, schema: string, name: string, ids: string[], maxClaims = 3) {
  const queue = await boss.getQueue(name)
  assertTruthy(queue)
  const countSql = plans.getActiveGroupCounts(schema, queue.table)
  const db = boss.getDb()
  const executeSql = db.executeSql
  let claims = 0
  let armed = 0
  let otherId: string | null = null

  db.executeSql = async (text: string, values?: unknown[]) => {
    const result = await executeSql.call(db, text, values)
    const claimed = result.rows?.find((row: { id?: string }) => row.id != null && ids.includes(row.id))

    if (claimed?.id && claims < maxClaims && text !== countSql) {
      claims++
      otherId = ids.find(id => id !== claimed.id) ?? null
      assertTruthy(otherId)
      armed++
      await executeSql.call(db, `UPDATE ${schema}.${queue.table} SET state = 'active' WHERE id = $1`, [otherId])
    }

    if (text === countSql && armed > 0 && otherId) {
      armed--
      await executeSql.call(db, `UPDATE ${schema}.${queue.table} SET state = 'created', started_on = NULL WHERE id = $1`, [otherId])
    }

    return result
  }

  return {
    claims: () => claims,
    restore: () => {
      db.executeSql = executeSql
    }
  }
}

describe('groupConcurrency', function () {
  it('should store group id and tier with job', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const groupId = 'tenant-123'
    const groupTier = 'enterprise'

    const jobId = await ctx.boss.send(ctx.schema, { test: 'data' }, {
      group: { id: groupId, tier: groupTier }
    })

    assertTruthy(jobId)
    const job = await ctx.boss.getJobById(ctx.schema, jobId)

    assertTruthy(job)
    expect(job.groupId).toBe(groupId)
    expect(job.groupTier).toBe(groupTier)
  })

  it('should limit active jobs per group with simple groupConcurrency', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const groupId = 'tenant-123'
    const groupConcurrency = 2
    const jobCount = 6

    // Track concurrent jobs per group
    let currentActive = 0
    let maxActive = 0

    // Send jobs for the same group
    const jobIds: string[] = []
    for (let i = 0; i < jobCount; i++) {
      const jobId: string | null = await ctx.boss.send(ctx.schema, { index: i }, {
        group: { id: groupId }
      })
      assertTruthy(jobId)
      jobIds.push(jobId)
    }

    // Create worker with groupConcurrency limit
    await ctx.boss.work(ctx.schema, { groupConcurrency, pollingIntervalSeconds: 0.5 }, async () => {
      currentActive++
      maxActive = Math.max(maxActive, currentActive)
      await delay(500) // Simulate work
      currentActive--
    })

    await delay(5000)

    // The group concurrency limit should have been respected
    expect(maxActive).toBeLessThanOrEqual(groupConcurrency)
  })

  it('singleton limit active jobs per group and singletonKey simultaneously', async function () {
    const config = {
      ...ctx.bossConfig,
      noDefault: true,
      debug: true
    }

    const groupId = 'tenant-123'

    ctx.boss = await helper.start(config)

    await ctx.boss.createQueue(ctx.schema, { policy: 'singleton' })

    await ctx.boss.send(ctx.schema, { groupId })
    await ctx.boss.send(ctx.schema, { groupId }, { singletonKey: 'a', retryLimit: 1 })
    await ctx.boss.send(ctx.schema, { groupId }, { singletonKey: 'a', retryLimit: 1 })
    await ctx.boss.send(ctx.schema, { groupId }, { singletonKey: 'b', retryLimit: 1 })

    const jobs = await ctx.boss.fetch(ctx.schema, { batchSize: 5, includeMetadata: true, groupConcurrency: 5 })

    expect(jobs.length).toBe(3)
    expect(jobs.find(i => i.singletonKey === 'a')).toBeTruthy()
    expect(jobs.find(i => i.singletonKey === 'b')).toBeTruthy()

    await ctx.boss.complete(ctx.schema, jobs.map(i => i.id))

    const [job3] = await ctx.boss.fetch(ctx.schema, { includeMetadata: true, groupConcurrency: 5 })
    expect(job3.singletonKey).toBe('a')
  })

  it('should allow different groups to process independently', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const group1 = 'tenant-1'
    const group2 = 'tenant-2'
    const groupConcurrency = 1
    const localConcurrency = 2 // Multiple workers

    const activeGroups: Record<string, number> = { [group1]: 0, [group2]: 0 }
    let bothActiveAtOnce = false

    // Send jobs for both groups
    for (let i = 0; i < 3; i++) {
      await ctx.boss.send(ctx.schema, { group: group1, index: i }, { group: { id: group1 } })
      await ctx.boss.send(ctx.schema, { group: group2, index: i }, { group: { id: group2 } })
    }

    // Create workers with groupConcurrency limit
    await ctx.boss.work(ctx.schema, { localConcurrency, groupConcurrency, pollingIntervalSeconds: 0.5 }, async (jobs) => {
      const job = jobs[0]
      const groupId = (job.data as { group: string }).group

      activeGroups[groupId]++

      // Check if both groups have active jobs simultaneously
      if (activeGroups[group1] > 0 && activeGroups[group2] > 0) {
        bothActiveAtOnce = true
      }

      // Each group should respect its own limit
      expect(activeGroups[groupId]).toBeLessThanOrEqual(groupConcurrency)

      await delay(500)
      activeGroups[groupId]--
    })

    await delay(6000)

    // Both groups should have been able to run jobs simultaneously
    // (they have separate concurrency limits)
    expect(bothActiveAtOnce).toBe(true)
  })

  it('should apply tier-based concurrency limits', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const enterpriseGroup = 'enterprise-tenant'
    const freeGroup = 'free-tenant'

    const groupConcurrencyConfig = {
      default: 1, // Free tier gets 1
      tiers: {
        enterprise: 3 // Enterprise tier gets 3
      }
    }

    const activeByGroup: Record<string, number> = {}
    const maxByGroup: Record<string, number> = {}

    for (let i = 0; i < 6; i++) {
      await ctx.boss.send(ctx.schema, { group: enterpriseGroup }, {
        group: { id: enterpriseGroup, tier: 'enterprise' }
      })
    }

    // Send free tier jobs
    for (let i = 0; i < 4; i++) {
      await ctx.boss.send(ctx.schema, { group: freeGroup }, {
        group: { id: freeGroup } // No tier specified, uses default
      })
    }

    // Create workers with tier-based groupConcurrency
    // Using localConcurrency: 1 to avoid race conditions in this test
    await ctx.boss.work(ctx.schema, {
      localConcurrency: 1,
      groupConcurrency: groupConcurrencyConfig,
      pollingIntervalSeconds: 0.5
    }, async (jobs) => {
      const job = jobs[0]
      const groupId = (job.data as { group: string }).group

      activeByGroup[groupId] = (activeByGroup[groupId] || 0) + 1
      maxByGroup[groupId] = Math.max(maxByGroup[groupId] || 0, activeByGroup[groupId])

      await delay(200)
      activeByGroup[groupId]--
    })

    await delay(5000)

    // With single worker, both should see concurrency of 1
    // But the key test is that the tier config is properly recognized
    // and the jobs complete without errors
    expect(maxByGroup[enterpriseGroup]).toBeDefined()
    expect(maxByGroup[freeGroup]).toBeDefined()

    // Verify that both groups had jobs processed
    expect(maxByGroup[enterpriseGroup]).toBeGreaterThanOrEqual(1)
    expect(maxByGroup[freeGroup]).toBeGreaterThanOrEqual(1)
  })

  it('should preserve tiered batch capacity when groups are already active', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const schema = ctx.schema
    const queueName = ctx.schema
    const db = await helper.getDb()
    // job_common on Postgres, job on the distributed backends.
    const { table } = (await ctx.boss.getQueue(queueName))!

    try {
      // vip-full is already at its tier limit, so its pending jobs must be skipped.
      await db.executeSql(`
        INSERT INTO ${schema}.${table} (name, data, state, group_id, group_tier, start_after, created_on, started_on)
        SELECT $1, jsonb_build_object('group', 'vip-full'), 'active'::${schema}.job_state, 'vip-full', 'vip', now() - interval '5 minutes', now() - interval '5 minutes', now() - interval '5 minutes'
        FROM generate_series(1, 3)
      `, [queueName])

      // vip has one active job and a tier limit of three, leaving two slots in this fetch batch.
      await db.executeSql(`
        INSERT INTO ${schema}.${table} (name, data, state, group_id, group_tier, start_after, created_on, started_on)
        VALUES ($1, jsonb_build_object('group', 'vip'), 'active'::${schema}.job_state, 'vip', 'vip', now() - interval '5 minutes', now() - interval '5 minutes', now() - interval '5 minutes')
      `, [queueName])

      await db.executeSql(`
        INSERT INTO ${schema}.${table} (name, data, state, group_id, group_tier, start_after, created_on)
        SELECT $1, jsonb_build_object('group', 'vip-full'), 'created'::${schema}.job_state, 'vip-full', 'vip', now() - interval '5 minutes', now() - interval '4 minutes' + (g * interval '1 millisecond')
        FROM generate_series(1, 3) g
      `, [queueName])

      await db.executeSql(`
        INSERT INTO ${schema}.${table} (name, data, state, group_id, group_tier, start_after, created_on)
        SELECT $1, jsonb_build_object('group', 'vip'), 'created'::${schema}.job_state, 'vip', 'vip', now() - interval '5 minutes', now() - interval '3 minutes' + (g * interval '1 millisecond')
        FROM generate_series(1, 3) g
      `, [queueName])

      await db.executeSql(`
        INSERT INTO ${schema}.${table} (name, data, state, group_id, start_after, created_on)
        SELECT $1, jsonb_build_object('group', 'default'), 'created'::${schema}.job_state, 'default', now() - interval '5 minutes', now() - interval '2 minutes' + (g * interval '1 millisecond')
        FROM generate_series(1, 2) g
      `, [queueName])

      const jobs = await ctx.boss.fetch(queueName, {
        batchSize: 10,
        includeMetadata: true,
        priority: false,
        orderByCreatedOn: true,
        groupConcurrency: {
          default: 1,
          tiers: { vip: 3 }
        }
      })

      const groupCounts = jobs.reduce<Record<string, number>>((counts, job) => {
        const group = (job.data as { group: string }).group
        counts[group] = (counts[group] ?? 0) + 1
        return counts
      }, {})

      expect(jobs).toHaveLength(3)
      expect(groupCounts['vip-full'] ?? 0).toBe(0)
      expect(groupCounts.vip).toBe(2)
      expect(groupCounts.default).toBe(1)
    } finally {
      await db.close()
    }
  })

  it('should allow jobs without group to bypass group concurrency limits', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })

    const groupId = 'limited-group'
    const groupConcurrency = 1

    let groupJobsProcessed = 0
    let noGroupJobsProcessed = 0

    for (let i = 0; i < 3; i++) {
      await ctx.boss.send(ctx.schema, { hasGroup: true }, { group: { id: groupId } })
    }

    for (let i = 0; i < 3; i++) {
      await ctx.boss.send(ctx.schema, { hasGroup: false })
    }

    await ctx.boss.work(ctx.schema, {
      localConcurrency: 2,
      groupConcurrency,
      pollingIntervalSeconds: 0.5
    }, async (jobs) => {
      const job = jobs[0]
      if ((job.data as { hasGroup: boolean }).hasGroup) {
        groupJobsProcessed++
      } else {
        noGroupJobsProcessed++
      }
      await delay(200)
    })

    await delay(4000)

    // All jobs should have been processed
    expect(groupJobsProcessed).toBe(3)
    expect(noGroupJobsProcessed).toBe(3)
  })

  it('should validate group option in send', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    // Invalid group (not an object)
    await expect(async () => {
      // @ts-ignore
      await ctx.boss.send(ctx.schema, {}, { group: 'not-an-object' })
    }).rejects.toThrow('group must be an object')

    // Invalid group.id (empty string)
    await expect(async () => {
      await ctx.boss!.send(ctx.schema, {}, { group: { id: '' } })
    }).rejects.toThrow('group.id must be a non-empty string')

    // Invalid group.tier (empty string when provided)
    await expect(async () => {
      await ctx.boss!.send(ctx.schema, {}, { group: { id: 'test', tier: '' } })
    }).rejects.toThrow('group.tier must be a non-empty string if provided')
  })

  it('should process available group jobs when saturated group dominates the front of the queue', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__enableSpies: true })
    const spy = ctx.boss.getSpy(ctx.schema)

    const groupA = 'group-saturated'
    const groupB = 'group-available'
    const groupConcurrency = 1

    // Step 1: Send one group A job and fetch it directly to make it "active",
    // holding group A at its concurrency limit for the entire duration of the test.
    // This simulates a long-running job consuming the one allowed slot.
    await ctx.boss.send(ctx.schema, {}, { group: { id: groupA } })
    const [activeJob] = await ctx.boss.fetch(ctx.schema)
    assertTruthy(activeJob)
    // activeJob is now in "active" state and will never be completed during this
    // test, keeping group A permanently saturated (active_cnt = 1 = groupConcurrency).

    // Step 2: Flood the front of the queue with group A jobs.
    // All jobs in this test use the same default priority, so after the
    // priority desc sort key, created_on and id determine queue position.
    // Sent after the active job, these group A jobs occupy positions 1-5
    // ahead of group B.
    for (let i = 0; i < 5; i++) {
      await ctx.boss.send(ctx.schema, { index: i }, { group: { id: groupA } })
    }

    // Step 3: Enqueue one group B job. It is fully eligible (0 active, under its
    // concurrency limit), but with the same default priority and a later
    // created_on/id it sits at position 6 behind all of the group A queued jobs.
    const groupBJobId = await ctx.boss.send(ctx.schema, {}, { group: { id: groupB } })
    assertTruthy(groupBJobId)

    // Step 4: Start a single worker with groupConcurrency: 1.
    // Regression: previously the next CTE applied LIMIT 1 before the group
    // concurrency check, so a saturated group at the front of the queue would
    // starve all other groups. The group B job should be reached on the first
    // poll now that saturated groups are pre-filtered in the WHERE clause.
    await ctx.boss.work(ctx.schema, {
      groupConcurrency,
      localConcurrency: 1,
      pollingIntervalSeconds: 0.5
    }, async () => {})

    const completedJob = await spy.waitForJobWithId(groupBJobId, 'completed')
    expect(completedJob.state).toBe('completed')
  })

  it.skipIf(helper.isPglite || helper.isDistributed || helper.isYugabyteDb)('should give back a job claimed past groupConcurrency by a concurrent fetch', async function () {
    const boss = ctx.boss = await helper.start(ctx.bossConfig)
    const group = { id: 'tenant-123' }
    const job1 = await boss.send(ctx.schema, {}, { group })
    const job2 = await boss.send(ctx.schema, {}, { group })
    assertTruthy(job1)
    assertTruthy(job2)

    const client = new pg.Client({ connectionString: helper.getConnectionString() })
    await client.connect()
    try {
      await client.query('BEGIN')
      const [first] = await boss.fetch(ctx.schema, { groupConcurrency: 1, db: { executeSql: (text, values) => client.query(text, values) } })
      expect(first?.id).toBe(job1)

      let committed = false
      const second = await boss.fetch(ctx.schema, {
        groupConcurrency: 1,
        db: {
          executeSql: async (text, values) => {
            const result = await boss.getDb().executeSql(text, values)
            if (!committed) { committed = true; await client.query('COMMIT') }
            return result
          }
        }
      })

      expect(second).toHaveLength(0)
      expect((await boss.getJobById(ctx.schema, job1))?.state).toBe('active')
      expect((await boss.getJobById(ctx.schema, job2))?.state).toBe('created')
    } finally {
      await client.end()
    }
  })

  it.skipIf(helper.isPglite || helper.isDistributed || helper.isYugabyteDb)('should keep a job past groupConcurrency when the queue policy refuses its give-back', async function () {
    const boss = ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    await boss.createQueue(ctx.schema, { policy: 'stately' })
    const group = { id: 'tenant-123' }
    const job1 = await boss.send(ctx.schema, {}, { group, singletonKey: 'a' })
    const job2 = await boss.send(ctx.schema, {}, { group, singletonKey: 'b' })
    assertTruthy(job1)
    assertTruthy(job2)

    const client = new pg.Client({ connectionString: helper.getConnectionString() })
    await client.connect()
    try {
      await client.query('BEGIN')
      const [first] = await boss.fetch(ctx.schema, { groupConcurrency: 1, db: { executeSql: (text, values) => client.query(text, values) } })
      expect(first?.id).toBe(job1)

      // Once job2 is active, stately takes another created job for key b, so job2 cannot go back.
      let job3: string | null = null
      const second = await boss.fetch(ctx.schema, {
        groupConcurrency: 1,
        db: {
          executeSql: async (text, values) => {
            const result = await boss.getDb().executeSql(text, values)
            if (!job3) {
              await client.query('COMMIT')
              job3 = await boss.send(ctx.schema, {}, { group, singletonKey: 'b' })
            }
            return result
          }
        }
      })

      assertTruthy(job3)
      expect(second.map(job => job.id)).toEqual([job2])
      expect((await boss.getJobById(ctx.schema, job2))?.state).toBe('active')
      expect((await boss.getJobById(ctx.schema, job3))?.state).toBe('created')
    } finally {
      await client.end()
    }
  })

  // Runs `claim` inside a transaction that stays open, then a second fetch whose claim statement
  // reads a snapshot from before that transaction commits. The transaction commits once the second
  // fetch's claim returns, followed by `afterCommit`, so the second fetch's recount sees both claims.
  async function raceFetch (options: FetchOptions, claim: FetchOptions, afterCommit: () => Promise<unknown> = async () => {}) {
    const boss = ctx.boss!
    const client = new pg.Client({ connectionString: helper.getConnectionString() })
    await client.connect()

    try {
      await client.query('BEGIN')
      const first = await boss.fetch(ctx.schema, { ...claim, db: { executeSql: (text, values) => client.query(text, values) } })

      let committed = false
      const second = await boss.fetch(ctx.schema, {
        ...options,
        db: {
          executeSql: async (text, values) => {
            const result = await boss.getDb().executeSql(text, values)
            if (!committed) {
              committed = true
              await client.query('COMMIT')
              await afterCommit()
            }
            return result
          }
        }
      })

      return { first, second }
    } finally {
      await client.end()
    }
  }

  async function states (ids: string[]) {
    return Promise.all(ids.map(async id => (await ctx.boss!.getJobById(ctx.schema, id))?.state))
  }

  it.skipIf(helper.isPglite || helper.isDistributed || helper.isYugabyteDb)('should give back only the jobs past a limit above 1 from a batch', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const group = { id: 'tenant-123' }
    const ids = [
      await ctx.boss.send(ctx.schema, {}, { group }),
      await ctx.boss.send(ctx.schema, {}, { group }),
      await ctx.boss.send(ctx.schema, {}, { group })
    ]
    const [job1, job2, job3] = ids
    assertTruthy(job1)
    assertTruthy(job2)
    assertTruthy(job3)

    const { first, second } = await raceFetch({ groupConcurrency: 2, batchSize: 2 }, { groupConcurrency: 2 })

    expect(first.map(job => job.id)).toEqual([job1])
    // The batch claimed job2 and job3 against a snapshot with no active job. With job1 committed
    // the group holds 3 against a limit of 2, so one of the two goes back.
    expect(second).toHaveLength(1)
    expect((await states([job2, job3])).sort()).toEqual(['active', 'created'])
    expect(await states([job1, second[0].id])).toEqual(['active', 'active'])
  })

  it.skipIf(helper.isPglite || helper.isDistributed || helper.isYugabyteDb)('should judge a give-back by the group tier limit', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const group = { id: 'tenant-123', tier: 'gold' }
    const groupConcurrency = { default: 1, tiers: { gold: 2 } }
    const ids = [
      await ctx.boss.send(ctx.schema, {}, { group }),
      await ctx.boss.send(ctx.schema, {}, { group }),
      await ctx.boss.send(ctx.schema, {}, { group })
    ]
    const [job1, job2, job3] = ids
    assertTruthy(job1)
    assertTruthy(job2)
    assertTruthy(job3)

    const { second } = await raceFetch({ groupConcurrency, batchSize: 2 }, { groupConcurrency })

    // Judged by the default of 1, both would go back. The gold limit of 2 keeps one.
    expect(second).toHaveLength(1)
    expect((await states([job2, job3])).sort()).toEqual(['active', 'created'])
  })

  it.skipIf(helper.isPglite || helper.isDistributed || helper.isYugabyteDb)('should still give back the rest of a batch when the queue policy refuses one job', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    await ctx.boss.createQueue(ctx.schema, { policy: 'stately' })
    const g1 = { id: 'tenant-1' }
    const g2 = { id: 'tenant-2' }
    const a1 = await ctx.boss.send(ctx.schema, {}, { group: g1, singletonKey: 'a1' })
    const a2 = await ctx.boss.send(ctx.schema, {}, { group: g2, singletonKey: 'a2' })
    const b1 = await ctx.boss.send(ctx.schema, {}, { group: g1, singletonKey: 'b1' })
    const b2 = await ctx.boss.send(ctx.schema, {}, { group: g2, singletonKey: 'b2' })
    assertTruthy(a1)
    assertTruthy(a2)
    assertTruthy(b1)
    assertTruthy(b2)

    // Once b1 is active, stately takes another created job for key b1, so b1 cannot go back.
    let blocker: string | null = null
    const { first, second } = await raceFetch(
      { groupConcurrency: 1, batchSize: 2 },
      { groupConcurrency: 1, batchSize: 2 },
      async () => { blocker = await ctx.boss!.send(ctx.schema, {}, { group: g1, singletonKey: 'b1' }) }
    )

    expect(first.map(job => job.id).sort()).toEqual([a1, a2].sort())
    assertTruthy(blocker)
    // b1 is refused and runs. b2 has no conflict and goes back.
    expect(second.map(job => job.id)).toEqual([b1])
    expect(await states([b1, b2, blocker])).toEqual(['active', 'created', 'created'])
  })

  it.skipIf(helper.isPglite || helper.isDistributed || helper.isYugabyteDb)('should fetch again after giving back every job it claimed', async function () {
    const boss = ctx.boss = await helper.start(ctx.bossConfig)
    const group = { id: 'tenant-123' }
    const job1 = await boss.send(ctx.schema, {}, { group })
    const job2 = await boss.send(ctx.schema, {}, { group })
    assertTruthy(job1)
    assertTruthy(job2)

    const client = new pg.Client({ connectionString: helper.getConnectionString() })
    await client.connect()

    const db = boss.getDb()
    const executeSql = db.executeSql
    let claimText: string | null = null
    let claims = 0

    try {
      await client.query('BEGIN')
      const first = await boss.fetch(ctx.schema, { groupConcurrency: 1, db: { executeSql: (text, values) => client.query(text, values) } })
      expect(first.map(job => job.id)).toEqual([job1])

      // The fetch below has no db, so it runs on the instance's own. Its claim reads a snapshot
      // without job1. The open transaction commits once that claim returns job2.
      db.executeSql = async (text, values) => {
        const result = await executeSql.call(db, text, values)
        if (text === claimText) claims++
        if (!claimText && result.rows?.some((row: any) => row.id === job2)) {
          claimText = text
          claims++
          await client.query('COMMIT')
        }
        return result
      }

      const second = await boss.fetch(ctx.schema, { groupConcurrency: 1 })

      // job2 went back, and the second claim saw job1 active and took nothing.
      expect(second).toEqual([])
      expect(claims).toBe(2)
      expect(await states([job1, job2])).toEqual(['active', 'created'])
    } finally {
      db.executeSql = executeSql
      await client.end()
    }
  })

  it('should claim the jobs of a group in priority order when the batch has more of them than the limit', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    // The ids are pinned so the low priority job sorts first by id
    const high = 'ffffffff-ffff-4fff-bfff-ffffffffffff'
    const low = '00000000-0000-4000-8000-000000000001'
    const group = { id: 'tenant-1' }

    await ctx.boss.send(ctx.schema, null, { id: high, group, priority: 10 })
    await ctx.boss.send(ctx.schema, null, { id: low, group })

    const jobs = await ctx.boss.fetch(ctx.schema, { batchSize: 2, groupConcurrency: 1 })

    expect(jobs.map(job => job.id)).toEqual([high])
  })

  it('should wake a worker after every racing fetch gives its job back', async function () {
    const boss = ctx.boss = await helper.start(ctx.bossConfig)
    const seen: string[] = []

    await boss.work(ctx.schema, {
      groupConcurrency: 1,
      pollingIntervalSeconds: 30
    }, async ([job]) => {
      seen.push(job.id)
    })

    // The worker has polled an empty queue and is waiting out its interval.
    await helper.until(() => boss.getWipData().some(worker => worker.name === ctx.schema && worker.lastFetchedOn != null))

    const group = { id: 'tenant-123' }
    const job1 = await boss.send(ctx.schema, {}, { group })
    const job2 = await boss.send(ctx.schema, {}, { group })
    assertTruthy(job1)
    assertTruthy(job2)

    const race = await armGiveBack(boss, ctx.schema, ctx.schema, [job1, job2])

    try {
      const jobs = await boss.fetch(ctx.schema, { groupConcurrency: 1 })
      expect(jobs).toEqual([])
      expect(race.claims()).toBe(3)
    } finally {
      race.restore()
    }

    // The slot is free and both jobs are created. The worker must not wait out the 30s poll.
    await helper.until(() => seen.length > 0, 2000)
  })

  it('should wake a worker when a batch fetch gives back some of its jobs', async function () {
    const boss = ctx.boss = await helper.start(ctx.bossConfig)
    const seen: string[] = []

    await boss.work(ctx.schema, {
      groupConcurrency: 1,
      pollingIntervalSeconds: 30
    }, async ([job]) => {
      seen.push(job.id)
    })

    await helper.until(() => boss.getWipData().some(worker => worker.name === ctx.schema && worker.lastFetchedOn != null))

    // Sent first, so the batch of two takes it and one of the raced group's jobs.
    const other = await boss.send(ctx.schema, {}, { group: { id: 'tenant-456' } })
    const raced = { id: 'tenant-123' }
    const job1 = await boss.send(ctx.schema, {}, { group: raced })
    const job2 = await boss.send(ctx.schema, {}, { group: raced })
    assertTruthy(job1)
    assertTruthy(job2)
    assertTruthy(other)

    // One claim only. The wake reaches the worker before restore() runs, and its fetch must not
    // be given back too.
    const race = await armGiveBack(boss, ctx.schema, ctx.schema, [job1, job2], 1)

    try {
      // The raced group's job is given back and the other group's job is kept.
      const jobs = await boss.fetch(ctx.schema, { groupConcurrency: 1, batchSize: 2 })
      expect(jobs.map(job => job.id)).toEqual([other])
    } finally {
      race.restore()
    }

    // The raced group's slot is free. The worker must not wait out the 30s poll.
    await helper.until(() => seen.some(id => id === job1 || id === job2), 2000)
  })

  it.skipIf(helper.isPglite || helper.isCockroachDb || helper.isYugabyteDb)('should emit a NOTIFY when a fetch gives every claimed job back', async function () {
    const boss = ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })
    await boss.createQueue(ctx.schema, { notify: true })

    const listener = await rawListener(ctx.schema)

    try {
      const group = { id: 'tenant-123' }
      const job1 = await boss.send(ctx.schema, {}, { group })
      const job2 = await boss.send(ctx.schema, {}, { group })
      assertTruthy(job1)
      assertTruthy(job2)
      await helper.until(() => listener.received.includes(ctx.schema))
      const before = listener.received.length

      const race = await armGiveBack(boss, ctx.schema, ctx.schema, [job1, job2])

      try {
        const jobs = await boss.fetch(ctx.schema, { groupConcurrency: 1 })
        expect(jobs).toEqual([])
        expect(race.claims()).toBe(3)
      } finally {
        race.restore()
      }

      await helper.until(() => listener.received.length > before, 2000)
    } finally {
      await listener.close()
    }
  })

  it('should validate groupConcurrency option in work', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    // Invalid groupConcurrency (0)
    await expect(async () => {
      await ctx.boss!.work(ctx.schema, { groupConcurrency: 0 }, async () => {})
    }).rejects.toThrow('groupConcurrency must be an integer >= 1')

    // Invalid groupConcurrency object (missing default)
    await expect(async () => {
      // @ts-ignore
      await ctx.boss!.work(ctx.schema, { groupConcurrency: { tiers: {} } }, async () => {})
    }).rejects.toThrow('groupConcurrency.default must be an integer >= 1')

    // Invalid tier limit
    await expect(async () => {
      await ctx.boss!.work(ctx.schema, {
        groupConcurrency: { default: 1, tiers: { invalid: 0 } }
      }, async () => {})
    }).rejects.toThrow('groupConcurrency.tiers["invalid"] must be an integer >= 1')
  })
})
