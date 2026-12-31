import pg from 'pg'
import { expect } from 'vitest'
import * as helper from './testHelper.ts'
import { assertTruthy } from './testHelper.ts'
import { delay } from '../src/tools.ts'
import { ctx } from './hooks.ts'
import type { PgBoss } from '../src/index.ts'

// Five jobs, because a random order of two is right half the time.
const sequence = [1, 2, 3, 4, 5]

async function connect () {
  const client = new pg.Client({ connectionString: helper.getConnectionString() })
  await client.connect()
  return client
}

function asDb (client: pg.Client) {
  return { executeSql: (text: string, values?: unknown[]) => client.query(text, values) }
}

// Fetches and completes one job at a time, and returns each job's `order`.
async function drain (boss: PgBoss) {
  const orders: number[] = []

  for (;;) {
    const [job] = await boss.fetch<{ order: number }>(ctx.schema)
    if (!job) return orders
    orders.push(job.data.order)
    await boss.complete(ctx.schema, job.id)
  }
}

describe('key_strict_fifo', function () {
  // CockroachDB disables partitioning (noTablePartitioning), so only run the non-partitioned variant there
  const partitionCases = helper.isCockroachDb ? [{ partition: false }] : [{ partition: false }, { partition: true }]
  partitionCases.forEach(({ partition }) => {
    it(`key_strict_fifo policy requires singletonKey using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      await expect(ctx.boss.send(ctx.schema, { test: 'data' }))
        .rejects.toThrow('key_strict_fifo queues require a singletonKey')
    })

    it(`key_strict_fifo policy allows sending with singletonKey using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const jobId = await ctx.boss.send(ctx.schema, { test: 'data' }, { singletonKey: 'key-1' })

      expect(jobId).toBeTruthy()
    })

    it(`key_strict_fifo policy blocks queue during active state using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      // Send two jobs with the same singletonKey
      const jobId1 = await ctx.boss.send(ctx.schema, { order: 1 }, { singletonKey: 'order-123' })
      const jobId2 = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'order-123' })

      expect(jobId1).toBeTruthy()
      expect(jobId2).toBeTruthy()

      // Fetch the first job
      const [job1] = await ctx.boss.fetch(ctx.schema)
      expect(job1.id).toBe(jobId1)

      // Try to fetch the second job - should not be available because first is active
      const [job2] = await ctx.boss.fetch(ctx.schema)
      expect(job2).toBeFalsy()

      // Complete the first job
      await ctx.boss.complete(ctx.schema, job1.id)

      // Now the second job should be fetchable
      const [job2AfterComplete] = await ctx.boss.fetch(ctx.schema)
      expect(job2AfterComplete).toBeTruthy()
      expect(job2AfterComplete.id).toBe(jobId2)
    })

    it(`key_strict_fifo policy allows parallel processing of different singletonKeys using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      // Send jobs with different singletonKeys
      const jobId1 = await ctx.boss.send(ctx.schema, { order: 1 }, { singletonKey: 'order-123' })
      const jobId2 = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'order-456' })

      expect(jobId1).toBeTruthy()
      expect(jobId2).toBeTruthy()

      // Both jobs should be fetchable since they have different singletonKeys
      const jobs = await ctx.boss.fetch(ctx.schema, { batchSize: 2 })
      expect(jobs.length).toBe(2)
    })

    it(`key_strict_fifo policy blocks queue during retry state using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      // Send two jobs with the same singletonKey, first with retry enabled
      const jobId1 = await ctx.boss.send(ctx.schema, { order: 1 }, {
        singletonKey: 'order-123',
        retryLimit: 2,
        retryDelay: 1
      })
      const jobId2 = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'order-123' })

      expect(jobId1).toBeTruthy()
      expect(jobId2).toBeTruthy()

      // Fetch and fail the first job - it should go to retry state
      const [job1] = await ctx.boss.fetch(ctx.schema)
      expect(job1.id).toBe(jobId1)

      await ctx.boss.fail(ctx.schema, job1.id)

      assertTruthy(jobId1)
      const job1WithData = await ctx.boss.getJobById(ctx.schema, jobId1)
      assertTruthy(job1WithData)
      expect(job1WithData.state).toBe('retry')

      // The second job should NOT be fetchable because first is in retry
      const [job2] = await ctx.boss.fetch(ctx.schema)
      expect(job2).toBeFalsy()

      // Wait for retry delay and fetch again - should get the first job again
      await delay(1500)
      const [job1Retry] = await ctx.boss.fetch(ctx.schema)
      expect(job1Retry).toBeTruthy()
      expect(job1Retry.id).toBe(jobId1)

      // Complete the retried job
      await ctx.boss.complete(ctx.schema, job1Retry.id)

      // Now the second job should be fetchable
      const [job2AfterComplete] = await ctx.boss.fetch(ctx.schema)
      expect(job2AfterComplete).toBeTruthy()
      expect(job2AfterComplete.id).toBe(jobId2)
    })

    it(`key_strict_fifo retry only blocks jobs with the same key using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const firstA = await ctx.boss.send(ctx.schema, { key: 'A', order: 1 }, {
        singletonKey: 'A',
        retryLimit: 1,
        retryDelay: 60
      })
      await ctx.boss.send(ctx.schema, { key: 'A', order: 2 }, { singletonKey: 'A' })
      const firstB = await ctx.boss.send(ctx.schema, { key: 'B', order: 1 }, { singletonKey: 'B' })

      const [jobA] = await ctx.boss.fetch(ctx.schema)
      expect(jobA.id).toBe(firstA)
      await ctx.boss.fail(ctx.schema, jobA.id)

      const [jobB] = await ctx.boss.fetch(ctx.schema)
      expect(jobB?.id).toBe(firstB)
    })

    it(`key_strict_fifo active job only blocks jobs with the same key using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const firstA = await ctx.boss.send(ctx.schema, { key: 'A', order: 1 }, { singletonKey: 'A' })
      await ctx.boss.send(ctx.schema, { key: 'A', order: 2 }, { singletonKey: 'A' })
      const firstB = await ctx.boss.send(ctx.schema, { key: 'B', order: 1 }, { singletonKey: 'B' })

      const [jobA] = await ctx.boss.fetch(ctx.schema)
      expect(jobA.id).toBe(firstA)

      const [jobB] = await ctx.boss.fetch(ctx.schema)
      expect(jobB?.id).toBe(firstB)
    })

    it(`key_strict_fifo failed job only blocks jobs with the same key using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const firstA = await ctx.boss.send(ctx.schema, { key: 'A', order: 1 }, { singletonKey: 'A', retryLimit: 0 })
      await ctx.boss.send(ctx.schema, { key: 'A', order: 2 }, { singletonKey: 'A' })
      const firstB = await ctx.boss.send(ctx.schema, { key: 'B', order: 1 }, { singletonKey: 'B' })

      const [jobA] = await ctx.boss.fetch(ctx.schema)
      expect(jobA.id).toBe(firstA)
      await ctx.boss.fail(ctx.schema, jobA.id)

      const [jobB] = await ctx.boss.fetch(ctx.schema)
      expect(jobB?.id).toBe(firstB)
    })

    it(`key_strict_fifo batch fetch returns one head per key using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const firstA = await ctx.boss.send(ctx.schema, { key: 'A', order: 1 }, { singletonKey: 'A' })
      await ctx.boss.send(ctx.schema, { key: 'A', order: 2 }, { singletonKey: 'A' })
      const firstB = await ctx.boss.send(ctx.schema, { key: 'B', order: 1 }, { singletonKey: 'B' })

      const jobs = await ctx.boss.fetch(ctx.schema, { batchSize: 3 })
      expect(jobs.map(job => job.id).sort()).toEqual([firstA, firstB].sort())
    })

    it(`key_strict_fifo priority does not reorder jobs within a key using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const older = await ctx.boss.send(ctx.schema, { order: 1 }, { singletonKey: 'A', priority: 0 })
      const newer = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'A', priority: 10 })

      const [first] = await ctx.boss.fetch(ctx.schema)
      expect(first.id).toBe(older)
      await ctx.boss.complete(ctx.schema, first.id)

      const [second] = await ctx.boss.fetch(ctx.schema)
      expect(second.id).toBe(newer)
    })

    it(`key_strict_fifo runs one insert() in array order within a key using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      await ctx.boss.insert(ctx.schema, sequence.map(order => ({ data: { order }, singletonKey: 'A' })))

      expect(await drain(ctx.boss)).toEqual(sequence)
    })

    helper.itPglite(`key_strict_fifo runs jobs sent in one transaction in send order using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const tx = await connect()

      try {
        await tx.query('BEGIN')
        for (const order of sequence) {
          await ctx.boss.send(ctx.schema, { order }, { singletonKey: 'A', db: asDb(tx) })
        }
        await tx.query('COMMIT')
      } finally {
        await tx.end()
      }

      expect(await drain(ctx.boss)).toEqual(sequence)
    })

    // CockroachDB aborts the transaction that started first with a retry error.
    helper.describeMultiConnectionOnly('overlapping transactions', function () {
      it(`key_strict_fifo runs jobs in send order when a later sender's transaction started first using partition=${partition}`, async function () {
        ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

        await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

        const early = await connect()
        const late = await connect()

        try {
          await early.query('BEGIN')
          await early.query('SELECT now()')

          await late.query('BEGIN')
          await ctx.boss.send(ctx.schema, { order: 1 }, { singletonKey: 'A', db: asDb(late) })
          await late.query('COMMIT')

          await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'A', db: asDb(early) })
          await early.query('COMMIT')
        } finally {
          await early.end()
          await late.end()
        }

        expect(await drain(ctx.boss)).toEqual([1, 2])
      })
    })

    it(`key_strict_fifo allows a ready job past a deferred job using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      await ctx.boss.send(ctx.schema, { order: 1 }, { singletonKey: 'A', startAfter: 60 })
      const ready = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'A' })

      const [job] = await ctx.boss.fetch(ctx.schema)
      expect(job.id).toBe(ready)
    })

    it(`key_strict_fifo retry job stays fetchable ahead of an older deferred job using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      // The older job is deferred, so the newer ready job runs first via the deferred-job carve-out
      // It must still be deferred at the first fetch, and two sends can take seconds on CockroachDB
      const deferral = helper.isCockroachDb ? 10 : 1
      const deferred = await ctx.boss.send(ctx.schema, { order: 1 }, { singletonKey: 'A', startAfter: deferral })
      const ready = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'A', retryLimit: 1, retryDelay: 0 })

      const [job] = await ctx.boss.fetch(ctx.schema)
      expect(job.id).toBe(ready)
      await ctx.boss.fail(ctx.schema, job.id)

      // Let the deferred job's startAfter pass so it competes for the key head
      await delay(deferral * 1000 + 500)

      // The retry job must remain the key's head; if the deferred job claimed it,
      // the key would deadlock (head blocked by the retry sibling, retry not the head)
      const [retriedJob] = await ctx.boss.fetch(ctx.schema)
      expect(retriedJob?.id).toBe(ready)
      await ctx.boss.complete(ctx.schema, retriedJob.id)

      const [afterComplete] = await ctx.boss.fetch(ctx.schema)
      expect(afterComplete?.id).toBe(deferred)
    })

    it(`key_strict_fifo priority filters cannot skip a key head using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const head = await ctx.boss.send(ctx.schema, { order: 1 }, { singletonKey: 'A', priority: 0 })
      await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'A', priority: 10 })

      const filtered = await ctx.boss.fetch(ctx.schema, { minPriority: 5 })
      expect(filtered).toEqual([])

      const [job] = await ctx.boss.fetch(ctx.schema)
      expect(job.id).toBe(head)
    })

    it(`key_strict_fifo policy blocks queue permanently on failure using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      // Send two jobs with the same singletonKey, first with no retries
      const jobId1 = await ctx.boss.send(ctx.schema, { order: 1 }, {
        singletonKey: 'order-123',
        retryLimit: 0
      })
      const jobId2 = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'order-123' })

      expect(jobId1).toBeTruthy()
      expect(jobId2).toBeTruthy()

      // Fetch and fail the first job - it should go to failed state
      const [job1] = await ctx.boss.fetch(ctx.schema)
      expect(job1.id).toBe(jobId1)

      await ctx.boss.fail(ctx.schema, job1.id)

      assertTruthy(jobId1)
      const job1WithData = await ctx.boss.getJobById(ctx.schema, jobId1)
      assertTruthy(job1WithData)
      expect(job1WithData.state).toBe('failed')

      // The second job should NOT be fetchable because first is failed
      const [job2] = await ctx.boss.fetch(ctx.schema)
      expect(job2).toBeFalsy()
    })

    it(`key_strict_fifo policy unblocks queue when failed job is deleted using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      // Send two jobs with the same singletonKey
      const jobId1 = await ctx.boss.send(ctx.schema, { order: 1 }, {
        singletonKey: 'order-123',
        retryLimit: 0
      })
      const jobId2 = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'order-123' })

      // Fetch and fail the first job
      const [job1] = await ctx.boss.fetch(ctx.schema)
      await ctx.boss.fail(ctx.schema, job1.id)

      // Verify queue is blocked
      const [blockedJob] = await ctx.boss.fetch(ctx.schema)
      expect(blockedJob).toBeFalsy()

      // Delete the failed job
      assertTruthy(jobId1)
      await ctx.boss.deleteJob(ctx.schema, jobId1)

      // Now the second job should be fetchable
      const [job2] = await ctx.boss.fetch(ctx.schema)
      expect(job2).toBeTruthy()
      expect(job2.id).toBe(jobId2)
    })

    it(`key_strict_fifo policy unblocks queue when failed job is retried using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      // Send two jobs with the same singletonKey
      const jobId1 = await ctx.boss.send(ctx.schema, { order: 1 }, {
        singletonKey: 'order-123',
        retryLimit: 0
      })
      const jobId2 = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'order-123' })

      // Fetch and fail the first job
      const [job1] = await ctx.boss.fetch(ctx.schema)
      await ctx.boss.fail(ctx.schema, job1.id)

      // Verify queue is blocked
      const [blockedJob] = await ctx.boss.fetch(ctx.schema)
      expect(blockedJob).toBeFalsy()

      // Retry the failed job
      assertTruthy(jobId1)
      await ctx.boss.retry(ctx.schema, jobId1)

      // The retried job should be fetchable (it goes back to retry state with incremented retry limit)
      const [retriedJob] = await ctx.boss.fetch(ctx.schema)
      expect(retriedJob).toBeTruthy()
      expect(retriedJob.id).toBe(jobId1)

      // Complete it
      await ctx.boss.complete(ctx.schema, retriedJob.id)

      // Now the second job should be fetchable
      const [job2] = await ctx.boss.fetch(ctx.schema)
      expect(job2).toBeTruthy()
      expect(job2.id).toBe(jobId2)
    })

    it(`fail() leaves a queued job queued while another job holds its key using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const jobId1 = await ctx.boss.send(ctx.schema, { order: 1 }, { singletonKey: 'order-123' })
      const jobId2 = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'order-123', retryLimit: 0 })
      assertTruthy(jobId2)

      const [job1] = await ctx.boss.fetch(ctx.schema)
      expect(job1.id).toBe(jobId1)

      // job_i8 allows one active, retry or failed job per key, and the active job holds it
      const result = await ctx.boss.fail(ctx.schema, jobId2)
      expect(result.affected).toBe(0)

      const job2 = await ctx.boss.getJobById(ctx.schema, jobId2)
      assertTruthy(job2)
      expect(job2.state).toBe('created')
    })

    it(`fail() of queued jobs with the same key fails only the oldest using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const jobId1 = await ctx.boss.send(ctx.schema, { order: 1 }, { singletonKey: 'order-123', retryLimit: 0 })
      const jobId2 = await ctx.boss.send(ctx.schema, { order: 2 }, { singletonKey: 'order-123', retryLimit: 0 })
      assertTruthy(jobId1)
      assertTruthy(jobId2)

      const result = await ctx.boss.fail(ctx.schema, [jobId2, jobId1])
      expect(result.affected).toBe(1)

      const job1 = await ctx.boss.getJobById(ctx.schema, jobId1)
      const job2 = await ctx.boss.getJobById(ctx.schema, jobId2)
      expect(job1?.state).toBe('failed')
      expect(job2?.state).toBe('created')
    })

    for (const holder of ['retry', 'failed'] as const) {
      it(`fail() leaves a queued job queued while a ${holder} job holds its key using partition=${partition}`, async function () {
        ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

        await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

        const retryLimit = holder === 'retry' ? 1 : 0
        const jobId1 = await ctx.boss.send(ctx.schema, null, { singletonKey: 'order-123', retryLimit, retryDelay: 60 })
        const jobId2 = await ctx.boss.send(ctx.schema, null, { singletonKey: 'order-123', retryLimit: 0 })
        assertTruthy(jobId1)
        assertTruthy(jobId2)

        await ctx.boss.fetch(ctx.schema)
        await ctx.boss.fail(ctx.schema, jobId1)
        expect((await ctx.boss.getJobById(ctx.schema, jobId1))?.state).toBe(holder)

        const result = await ctx.boss.fail(ctx.schema, jobId2)
        expect(result.affected).toBe(0)
        expect((await ctx.boss.getJobById(ctx.schema, jobId2))?.state).toBe('created')
      })
    }

    it(`fail() of an active job and a queued job behind it fails only the active job using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      const jobId1 = await ctx.boss.send(ctx.schema, null, { singletonKey: 'order-123', retryLimit: 0 })
      const jobId2 = await ctx.boss.send(ctx.schema, null, { singletonKey: 'order-123', retryLimit: 0 })
      assertTruthy(jobId1)
      assertTruthy(jobId2)
      await ctx.boss.fetch(ctx.schema)

      const result = await ctx.boss.fail(ctx.schema, [jobId1, jobId2])
      expect(result.affected).toBe(1)
      expect((await ctx.boss.getJobById(ctx.schema, jobId1))?.state).toBe('failed')
      expect((await ctx.boss.getJobById(ctx.schema, jobId2))?.state).toBe('created')
    })

    it(`getBlockedKeys returns blocked singletonKeys using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      // Initially no blocked keys
      const blockedKeys1 = await ctx.boss.getBlockedKeys(ctx.schema)
      expect(blockedKeys1).toEqual([])

      // Send and fail a job
      const jobId1 = await ctx.boss.send(ctx.schema, { order: 1 }, {
        singletonKey: 'order-123',
        retryLimit: 0
      })
      const [job1] = await ctx.boss.fetch(ctx.schema)
      await ctx.boss.fail(ctx.schema, job1.id)

      // Should have one blocked key
      const blockedKeys2 = await ctx.boss.getBlockedKeys(ctx.schema)
      expect(blockedKeys2).toContain('order-123')

      // Fail another job with different singletonKey
      await ctx.boss.send(ctx.schema, { order: 2 }, {
        singletonKey: 'order-456',
        retryLimit: 0
      })
      const [job2] = await ctx.boss.fetch(ctx.schema)
      await ctx.boss.fail(ctx.schema, job2.id)

      // Should have two blocked keys
      const blockedKeys3 = await ctx.boss.getBlockedKeys(ctx.schema)
      expect(blockedKeys3).toHaveLength(2)
      expect(blockedKeys3).toContain('order-123')
      expect(blockedKeys3).toContain('order-456')

      // Delete one failed job
      assertTruthy(jobId1)
      await ctx.boss.deleteJob(ctx.schema, jobId1)

      // Should have one blocked key
      const blockedKeys4 = await ctx.boss.getBlockedKeys(ctx.schema)
      expect(blockedKeys4).toHaveLength(1)
      expect(blockedKeys4).toContain('order-456')
    })

    it(`getBlockedKeys throws for non-key_strict_fifo queues using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'standard', partition })

      await expect(ctx.boss.getBlockedKeys(ctx.schema))
        .rejects.toThrow('getBlockedKeys is only available for key_strict_fifo queues')
    })

    it(`key_strict_fifo policy insert requires singletonKey using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      await expect(ctx.boss.insert(ctx.schema, [{ data: { test: 'data' } }]))
        .rejects.toThrow('key_strict_fifo queues require a singletonKey')
    })

    it(`key_strict_fifo policy insert works with singletonKey using partition=${partition}`, async function () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

      await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo', partition })

      // Insert should not throw when singletonKeys are provided
      await ctx.boss.insert(ctx.schema, [
        { data: { order: 1 }, singletonKey: 'order-123' },
        { data: { order: 2 }, singletonKey: 'order-456' }
      ])

      // Verify the jobs were inserted by fetching them
      const jobs = await ctx.boss.fetch(ctx.schema, { batchSize: 2 })
      expect(jobs).toHaveLength(2)
    })
  })

  it('fail() on a distributed database does not count a job whose key was taken after it was read', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true, __test__distributed: true })

    await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo' })

    const jobId1 = await ctx.boss.send(ctx.schema, null, { singletonKey: 'order-123' })
    const jobId2 = await ctx.boss.send(ctx.schema, null, { singletonKey: 'order-123', retryLimit: 0 })
    assertTruthy(jobId1)
    assertTruthy(jobId2)

    // The first job is claimed between the select and the delete.
    const pool = ctx.boss.getDb()
    const db = {
      executeSql: async (text: string, values?: unknown[]) => {
        if (/^\s*DELETE/.test(text)) {
          const [job] = await ctx.boss!.fetch(ctx.schema)
          expect(job.id).toBe(jobId1)
        }
        return pool.executeSql(text, values)
      }
    }

    const result = await ctx.boss.fail(ctx.schema, jobId2, null, { db })
    expect(result.affected).toBe(0)
  })

  it('key_strict_fifo policy rejects direct SQL insert with NULL singleton_key', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { policy: 'key_strict_fifo' })

    // Direct SQL insert with NULL singleton_key should be rejected by CHECK constraint
    const db = ctx.boss.getDb()
    const schema = ctx.bossConfig.schema || 'pgboss'
    // CockroachDB has one job table and no partitions
    const table = helper.isCockroachDb ? 'job' : 'job_common'

    await expect(db.executeSql(`
      INSERT INTO ${schema}.${table} (name, data, policy)
      VALUES ($1, $2::text::jsonb, 'key_strict_fifo')
    `, [ctx.schema, JSON.stringify({ test: 'data' })]))
      .rejects.toThrow(/singleton_key/)
  })
})
