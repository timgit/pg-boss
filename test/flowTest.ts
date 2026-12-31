import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import * as helper from './testHelper.ts'
import { assertTruthy } from './testHelper.ts'
import { delay } from '../src/tools.ts'
import { ctx } from './hooks.ts'
import { PgBoss, states } from '../src/index.ts'
import * as plans from '../src/plans.ts'
import Manager from '../src/manager.ts'
import * as Attorney from '../src/attorney.ts'

describe('flows', function () {
  it('should block a job until its parent completes', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema },
      { ref: 'child', name: ctx.schema, data: { child: true }, dependsOn: ['parent'] }
    ])

    const parentId = flow.parent
    const childId = flow.child

    const childJob = await ctx.boss.getJobById(ctx.schema, childId)
    assertTruthy(childJob)
    expect(childJob.blocked).toBe(true)

    const parentJob = await ctx.boss.getJobById(ctx.schema, parentId)
    assertTruthy(parentJob)
    expect(parentJob.blocking).toBe(true)

    const fetched1 = await ctx.boss.fetch(ctx.schema)
    expect(fetched1.length).toBe(1)
    expect(fetched1[0].id).toBe(parentId)

    await ctx.boss.complete(ctx.schema, parentId)
    await ctx.boss.resolveFlow()

    const fetched2 = await ctx.boss.fetch(ctx.schema)
    expect(fetched2.length).toBe(1)
    expect(fetched2[0].id).toBe(childId)
  })

  it('should support fan-in: child waits for multiple parents', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'p1', name: ctx.schema, data: { step: 1 } },
      { ref: 'p2', name: ctx.schema, data: { step: 2 } },
      { ref: 'child', name: ctx.schema, data: { step: 'aggregate' }, dependsOn: ['p1', 'p2'] }
    ])

    const parentId1 = flow.p1
    const parentId2 = flow.p2
    const childId = flow.child

    const parent1Job = await ctx.boss.getJobById(ctx.schema, parentId1)
    const parent2Job = await ctx.boss.getJobById(ctx.schema, parentId2)
    assertTruthy(parent1Job)
    assertTruthy(parent2Job)
    expect(parent1Job.blocking).toBe(true)
    expect(parent2Job.blocking).toBe(true)

    const [job1] = await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, job1.id)
    await ctx.boss.resolveFlow()

    const childAfterOne = await ctx.boss.getJobById(ctx.schema, childId)
    assertTruthy(childAfterOne)
    expect(childAfterOne.blocked).toBe(true)

    const [job2] = await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, job2.id)
    await ctx.boss.resolveFlow()

    const childAfterAll = await ctx.boss.getJobById(ctx.schema, childId)
    assertTruthy(childAfterAll)
    expect(childAfterAll.blocked).toBe(false)

    const fetched = await ctx.boss.fetch(ctx.schema)
    expect(fetched.length).toBe(1)
    expect(fetched[0].id).toBe(childId)
  })

  it('should remove the dependencies of deleted jobs in batches during maintenance', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, __test__walk_batch_size: 2 })

    const gone = await ctx.boss.flow([
      { ref: 'p1', name: ctx.schema },
      { ref: 'p2', name: ctx.schema },
      { ref: 'p3', name: ctx.schema },
      { ref: 'c1', name: ctx.schema, dependsOn: ['p1', 'p2', 'p3'] },
      { ref: 'c2', name: ctx.schema, dependsOn: ['p1', 'p2'] }
    ])

    const kept = await ctx.boss.flow([
      { ref: 'p', name: ctx.schema },
      { ref: 'c', name: ctx.schema, dependsOn: ['p'] }
    ])

    expect(await helper.countJobs(ctx.schema, 'job_dependency', 'true')).toBe(6)

    await ctx.boss.deleteJob(ctx.schema, Object.values(gone))
    await ctx.boss.supervise(ctx.schema)

    expect(await helper.countJobs(ctx.schema, 'job_dependency', 'true')).toBe(1)
    expect(await ctx.boss.getDependencies(ctx.schema, kept.c)).toEqual([{ name: ctx.schema, id: kept.p }])
  })

  // A completed parent waits for the resolver to release its dependents. Retention must not delete
  // it first, or nothing ever releases them.
  it('should keep a completed parent past deleteAfterSeconds until its dependents are released', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, maintenanceIntervalSeconds: 1 })

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema, options: { deleteAfterSeconds: 1 } },
      { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
    ])

    await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, flow.parent)

    await delay(1000)
    await ctx.boss.supervise(ctx.schema)
    await ctx.boss.resolveFlow()
    const [child] = await ctx.boss.fetch(ctx.schema)
    expect(child?.id).toBe(flow.child)

    await delay(1000)
    await ctx.boss.supervise(ctx.schema)
    expect(await ctx.boss.getJobById(ctx.schema, flow.parent)).toBeFalsy()
  })

  it('should release dependents when deleteJob() deletes a completed parent', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: false })

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema },
      { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
    ])

    await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, flow.parent)
    await ctx.boss.deleteJob(ctx.schema, flow.parent)

    const [child] = await ctx.boss.fetch(ctx.schema)
    expect(child?.id).toBe(flow.child)
  })

  it('should not decrement dependents twice when deleteJob() follows resolveFlow()', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: false })

    const flow = await ctx.boss.flow([
      { ref: 'p1', name: ctx.schema },
      { ref: 'p2', name: ctx.schema },
      { ref: 'child', name: ctx.schema, dependsOn: ['p1', 'p2'] }
    ])

    const [first] = await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, first.id)
    await ctx.boss.resolveFlow()
    await ctx.boss.deleteJob(ctx.schema, first.id)

    const child = await ctx.boss.getJobById(ctx.schema, flow.child)
    assertTruthy(child)
    expect(child.blocked).toBe(true)
    expect(child.pendingDependencies).toBe(1)
  })

  it('should release dependents when deleteStoredJobs() deletes a completed parent', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: false })

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema },
      { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
    ])

    await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, flow.parent)
    expect(await ctx.boss.deleteStoredJobs(ctx.schema)).toBe(1)

    const [child] = await ctx.boss.fetch(ctx.schema)
    expect(child?.id).toBe(flow.child)
  })

  it('should release dependents in another queue on deleteAllJobs(name) and deleteQueue(name)', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: false })
    const parentQueue = `${ctx.schema}_parent`
    const childQueue = `${ctx.schema}_child`
    await ctx.boss.createQueue(parentQueue)
    await ctx.boss.createQueue(childQueue)

    const flow1 = await ctx.boss.flow([
      { ref: 'parent', name: parentQueue },
      { ref: 'child', name: childQueue, dependsOn: ['parent'] }
    ])

    await ctx.boss.fetch(parentQueue)
    await ctx.boss.complete(parentQueue, flow1.parent)
    await ctx.boss.deleteAllJobs(parentQueue)

    const [child1] = await ctx.boss.fetch(childQueue)
    expect(child1?.id).toBe(flow1.child)

    const flow2 = await ctx.boss.flow([
      { ref: 'parent', name: parentQueue },
      { ref: 'child', name: childQueue, dependsOn: ['parent'] }
    ])

    await ctx.boss.fetch(parentQueue)
    await ctx.boss.complete(parentQueue, flow2.parent)
    await ctx.boss.deleteQueue(parentQueue)

    const [child2] = await ctx.boss.fetch(childQueue)
    expect(child2?.id).toBe(flow2.child)
  })

  helper.itPostgresOnly('should release dependents in another queue on partitioned deleteAllJobs(name) and deleteQueue(name)', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: false })
    const parentQueue = `${ctx.schema}_p_parent`
    const childQueue = `${ctx.schema}_p_child`
    await ctx.boss.createQueue(parentQueue, { partition: true })
    await ctx.boss.createQueue(childQueue, { partition: true })

    const flow1 = await ctx.boss.flow([
      { ref: 'parent', name: parentQueue },
      { ref: 'child', name: childQueue, dependsOn: ['parent'] }
    ])

    await ctx.boss.fetch(parentQueue)
    await ctx.boss.complete(parentQueue, flow1.parent)
    expect(await ctx.boss.deleteAllJobs(parentQueue)).toBeNull()

    const [child1] = await ctx.boss.fetch(childQueue)
    expect(child1?.id).toBe(flow1.child)

    const flow2 = await ctx.boss.flow([
      { ref: 'parent', name: parentQueue },
      { ref: 'child', name: childQueue, dependsOn: ['parent'] }
    ])

    await ctx.boss.fetch(parentQueue)
    await ctx.boss.complete(parentQueue, flow2.parent)
    await ctx.boss.deleteQueue(parentQueue)

    const [child2] = await ctx.boss.fetch(childQueue)
    expect(child2?.id).toBe(flow2.child)
  })

  helper.itPostgresOnly('should only audit the queue tables that have a completed parent', async function () {
    const db = await helper.getDb()
    const statements: string[] = []
    const recorder = {
      async executeSql (text: string, values?: unknown[]) {
        statements.push(text)
        return db.executeSql(text, values)
      }
    }

    try {
      ctx.boss = await helper.start({ ...ctx.bossConfig, db: recorder, supervise: false })

      const queues = ['a', 'b', 'c'].map(suffix => `${ctx.schema}_${suffix}`)
      for (const queue of queues) {
        await ctx.boss.createQueue(queue, { partition: true })
      }

      const audits = () => statements.filter(text => text.includes('FOR UPDATE') && text.includes('blocking')).length
      const probes = () => statements.filter(text => text.includes('blocking') && !text.includes('FOR UPDATE'))

      // No flow: the pass reads no job table.
      statements.length = 0
      await ctx.boss.resolveFlow()
      expect(audits()).toBe(0)
      expect(probes()).toHaveLength(0)

      const flow = await ctx.boss.flow([
        { ref: 'parent', name: queues[0] },
        { ref: 'child', name: queues[1], dependsOn: ['parent'] }
      ])
      await ctx.boss.fetch(queues[0])
      await ctx.boss.complete(queues[0], flow.parent)

      statements.length = 0
      await ctx.boss.resolveFlow()
      expect(audits()).toBe(1)

      const [child] = await ctx.boss.fetch(queues[1])
      expect(child?.id).toBe(flow.child)

      // Resolved, with the dependency rows still there: the pass reads only the parent's table.
      const tables = await Promise.all(queues.map(async queue => (await ctx.boss!.getQueue(queue))!.table))
      statements.length = 0
      await ctx.boss.resolveFlow()
      expect(audits()).toBe(0)
      expect(probes()).toHaveLength(1)
      expect(probes()[0]).toContain(tables[0])
      expect(probes()[0]).not.toContain(tables[1])
      expect(probes()[0]).not.toContain(tables[2])
      expect(probes()[0]).not.toMatch(/\.job\b/)
    } finally {
      await ctx.boss?.stop({ graceful: false })
      await db.close()
    }
  })

  // The audit reads a child's table through job with the child queue names it is given, so Postgres
  // reads only those tables.
  helper.itPostgresOnly('should release children in other queues, given only their queue names', async function () {
    const db = await helper.getDb()
    const audits: unknown[][] = []
    const recorder = {
      async executeSql (text: string, values?: unknown[]) {
        if (text.includes('FOR UPDATE') && text.includes('blocking')) audits.push(values ?? [])
        return db.executeSql(text, values)
      }
    }

    try {
      ctx.boss = await helper.start({ ...ctx.bossConfig, db: recorder, supervise: false })

      const parentQueue = `${ctx.schema}_parent`
      const partitionedChild = `${ctx.schema}_child`
      const sharedChild = `${ctx.schema}_shared`
      await ctx.boss.createQueue(parentQueue, { partition: true })
      await ctx.boss.createQueue(partitionedChild, { partition: true })
      await ctx.boss.createQueue(sharedChild)
      await ctx.boss.createQueue(`${ctx.schema}_other`, { partition: true })

      const flow = await ctx.boss.flow([
        { ref: 'parent', name: parentQueue },
        { ref: 'a', name: partitionedChild, dependsOn: ['parent'] },
        { ref: 'b', name: sharedChild, dependsOn: ['parent'] }
      ])
      await ctx.boss.fetch(parentQueue)
      await ctx.boss.complete(parentQueue, flow.parent)

      await ctx.boss.resolveFlow()

      expect(audits).toHaveLength(1)
      expect([...(audits[0][1] as string[])].sort()).toEqual([partitionedChild, sharedChild].sort())

      const [a] = await ctx.boss.fetch(partitionedChild)
      const [b] = await ctx.boss.fetch(sharedChild)
      expect(a?.id).toBe(flow.a)
      expect(b?.id).toBe(flow.b)
    } finally {
      await ctx.boss?.stop({ graceful: false })
      await db.close()
    }
  })

  // A parent that completes after the child queue names were read may have a child in a queue the
  // audit wasn't given. The audit leaves it blocking for the next pass instead of clearing it with
  // its child still blocked. Both the standard and the distributed statements are checked.
  helper.itPostgresOnly('should leave a parent blocking when its child queue is not in the audit', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, supervise: false })
    const childQueue = `${ctx.schema}_child`
    await ctx.boss.createQueue(childQueue)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema },
      { ref: 'child', name: childQueue, dependsOn: ['parent'] }
    ])
    await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, flow.parent)

    const queue = await ctx.boss.getQueue(ctx.schema)
    assertTruthy(queue)
    const db = await helper.getDb()

    try {
      const manager = new Manager(db, Attorney.getConfig({ ...ctx.bossConfig, supervise: false }))
      expect(await manager.resolveFlowJobsDistributed(queue.table, [ctx.schema], [ctx.schema])).toBe(0)

      const audit = plans.resolveFlowJobs(ctx.schema, queue.table, [ctx.schema], [ctx.schema])
      expect(Number((await db.executeSql(audit.text, audit.values)).rows[0].resolved)).toBe(0)
    } finally {
      await db.close()
    }

    expect((await ctx.boss.getJobById(ctx.schema, flow.parent))?.blocking).toBe(true)
    expect((await ctx.boss.getJobById(childQueue, flow.child))?.blocked).toBe(true)

    await ctx.boss.resolveFlow()

    expect((await ctx.boss.getJobById(ctx.schema, flow.parent))?.blocking).toBe(false)
    expect((await ctx.boss.getJobById(childQueue, flow.child))?.blocked).toBe(false)
  })

  // Deleting the child removes the dependency rows, but the parent is still marked as blocking.
  // Retention skips it until maintenance clears the flag, since the resolver reads only queues with
  // dependency rows.
  it('should release a completed parent whose dependency rows are gone', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema },
      { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
    ])

    await ctx.boss.deleteJob(ctx.schema, flow.child)
    await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, flow.parent)

    // One maintenance pass deletes the dependency row, then clears the flag.
    await ctx.boss.supervise(ctx.schema)
    expect(await helper.countJobs(ctx.schema, 'job_dependency', 'true')).toBe(0)

    const parent = await ctx.boss.getJobById(ctx.schema, flow.parent)
    expect(parent?.blocking).toBe(false)
  })

  it('should allow getDependencies and getDependents', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema, data: { role: 'parent' } },
      { ref: 'child', name: ctx.schema, data: { role: 'child' }, dependsOn: ['parent'] }
    ])

    const parentId = flow.parent
    const childId = flow.child

    const deps = await ctx.boss.getDependencies(ctx.schema, childId)
    expect(deps.length).toBe(1)
    expect(deps[0].name).toBe(ctx.schema)
    expect(deps[0].id).toBe(parentId)

    const dependents = await ctx.boss.getDependents(ctx.schema, parentId)
    expect(dependents.length).toBe(1)
    expect(dependents[0].name).toBe(ctx.schema)
    expect(dependents[0].id).toBe(childId)
  })

  it('should keep child blocked when parent fails permanently', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema, options: { retryLimit: 0 } },
      { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
    ])

    const parentId = flow.parent
    const childId = flow.child

    const [job] = await ctx.boss.fetch(ctx.schema)
    expect(job.id).toBe(parentId)
    await ctx.boss.fail(ctx.schema, parentId, new Error('permanent failure'))

    const childJob = await ctx.boss.getJobById(ctx.schema, childId)
    assertTruthy(childJob)
    expect(childJob.blocked).toBe(true)

    const fetched = await ctx.boss.fetch(ctx.schema)
    expect(fetched.length).toBe(0)
  })

  it('should unblock child after a blocking parent fails and is retried', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema, options: { retryLimit: 1 } },
      { ref: 'child', name: ctx.schema, data: { child: true }, dependsOn: ['parent'] }
    ])

    const parentId = flow.parent
    const childId = flow.child

    // Fail the parent while it still has a retry available
    const [job1] = await ctx.boss.fetch(ctx.schema)
    expect(job1.id).toBe(parentId)
    await ctx.boss.fail(ctx.schema, parentId, new Error('transient failure'))

    // The retried parent must still be flagged as blocking, otherwise completing it later
    // would never unblock its dependents (regression guard for distributed fail+retry).
    const retriedParent = await ctx.boss.getJobById(ctx.schema, parentId)
    assertTruthy(retriedParent)
    expect(retriedParent.state).toBe(states.retry)
    expect(retriedParent.blocking).toBe(true)

    // Child stays blocked while the parent is pending its retry
    const blockedChild = await ctx.boss.getJobById(ctx.schema, childId)
    assertTruthy(blockedChild)
    expect(blockedChild.blocked).toBe(true)

    // Retry and complete the parent
    const [job2] = await ctx.boss.fetch(ctx.schema)
    expect(job2.id).toBe(parentId)
    await ctx.boss.complete(ctx.schema, parentId)
    await ctx.boss.resolveFlow()

    // Child should now be unblocked and fetchable
    const unblockedChild = await ctx.boss.getJobById(ctx.schema, childId)
    assertTruthy(unblockedChild)
    expect(unblockedChild.blocked).toBe(false)
    expect(unblockedChild.pendingDependencies).toBe(0)

    const fetched = await ctx.boss.fetch(ctx.schema)
    expect(fetched.length).toBe(1)
    expect(fetched[0].id).toBe(childId)
  })

  it('should keep child blocked when parent is cancelled', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema },
      { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
    ])

    const parentId = flow.parent
    const childId = flow.child

    await ctx.boss.cancel(ctx.schema, parentId)

    const childJob = await ctx.boss.getJobById(ctx.schema, childId)
    assertTruthy(childJob)
    expect(childJob.blocked).toBe(true)

    const fetched = await ctx.boss.fetch(ctx.schema)
    expect(fetched.length).toBe(0)
  })

  it('should support cross-queue dependencies', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    const queue1 = ctx.schema + '-q1'
    const queue2 = ctx.schema + '-q2'

    await ctx.boss.createQueue(queue1)
    await ctx.boss.createQueue(queue2)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: queue1, data: { role: 'parent' } },
      { ref: 'child', name: queue2, data: { role: 'child' }, dependsOn: ['parent'] }
    ])

    const parentId = flow.parent
    const childId = flow.child

    const fetched1 = await ctx.boss.fetch(queue2)
    expect(fetched1.length).toBe(0)

    const [job] = await ctx.boss.fetch(queue1)
    expect(job.id).toBe(parentId)
    await ctx.boss.complete(queue1, parentId)
    await ctx.boss.resolveFlow()

    const fetched2 = await ctx.boss.fetch(queue2)
    expect(fetched2.length).toBe(1)
    expect(fetched2[0].id).toBe(childId)
  })

  it('should reject invalid flow input', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await expect(async () => {
      await ctx.boss!.flow([
        { ref: 'a', name: ctx.schema }
      ])
    }).rejects.toThrow('flow requires at least 2 jobs')

    await expect(async () => {
      await ctx.boss!.flow([
        { ref: 'a', name: ctx.schema },
        { ref: 'a', name: ctx.schema }
      ])
    }).rejects.toThrow('duplicate ref')

    await expect(async () => {
      await ctx.boss!.flow([
        { ref: 'a', name: ctx.schema },
        { ref: 'b', name: ctx.schema, dependsOn: ['missing'] }
      ])
    }).rejects.toThrow('not found in flow')

    await expect(async () => {
      await ctx.boss!.flow([
        { ref: 'a', name: ctx.schema },
        { ref: 'b', name: ctx.schema }
      ])
    }).rejects.toThrow('flow requires at least one job with dependsOn')

    await expect(async () => {
      await ctx.boss!.flow([
        { ref: 'x', name: ctx.schema },
        { ref: 'z', name: ctx.schema },
        { ref: 'y', name: ctx.schema, dependsOn: ['x', 'z'] },
        { ref: 'a', name: ctx.schema, dependsOn: ['b'] },
        { ref: 'b', name: ctx.schema, dependsOn: ['a'] }
      ])
    }).rejects.toThrow('flow contains a dependency cycle: a -> b -> a')
  })

  it('should validate flow job options like send()', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await expect(async () => {
      await ctx.boss!.flow([
        { ref: 'parent', name: ctx.schema },
        { ref: 'child', name: ctx.schema, options: { priority: 1.5 }, dependsOn: ['parent'] }
      ])
    }).rejects.toThrow('priority must be an integer')

    await expect(async () => {
      await ctx.boss!.flow([
        { ref: 'parent', name: ctx.schema, options: { retryLimit: -1 } },
        { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
      ])
    }).rejects.toThrow('retryLimit must be an integer >= 0')

    // nothing should have been inserted when validation fails
    const fetched = await ctx.boss.fetch(ctx.schema, { batchSize: 10 })
    expect(fetched.length).toBe(0)
  })

  it('should support flow with a provided db', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const db = await helper.getDb()
    const calls: string[] = []

    try {
      const flow = await ctx.boss.flow([
        { ref: 'parent', name: ctx.schema },
        { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
      ], {
        db: {
          async executeSql (sql, values) {
            calls.push(sql)
            return db.executeSql(sql, values)
          }
        }
      })

      const childJob = await ctx.boss.getJobById(ctx.schema, flow.child)
      assertTruthy(childJob)
      expect(childJob.blocked).toBe(true)
      expect(calls.length).toBeGreaterThan(0)
    } finally {
      await db.close()
    }
  })

  it('should support flow with a constructor-provided db', async function () {
    const db = await helper.getDb()
    const calls: string[] = []

    try {
      ctx.boss = new PgBoss({
        ...ctx.bossConfig,
        db: {
          async executeSql (sql, values) {
            calls.push(sql)
            return db.executeSql(sql, values)
          }
        }
      })

      await ctx.boss.start()
      await ctx.boss.createQueue(ctx.schema)

      const flow = await ctx.boss.flow([
        { ref: 'parent', name: ctx.schema },
        { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
      ])

      const childJob = await ctx.boss.getJobById(ctx.schema, flow.child)
      assertTruthy(childJob)
      expect(childJob.blocked).toBe(true)
      expect(calls.length).toBeGreaterThan(0)
    } finally {
      await ctx.boss?.stop({ close: false })
      await db.close()
    }
  })

  it('should roll back flow when job creation fails', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    await expect(async () => {
      await ctx.boss!.flow([
        { ref: 'parent', name: ctx.schema, options: { id: 'not-a-uuid' } },
        { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
      ])
    }).rejects.toThrow(/invalid input syntax for type uuid|could not parse "not-a-uuid" as type uuid/)

    const fetched = await ctx.boss.fetch(ctx.schema, { batchSize: 10 })
    expect(fetched.length).toBe(0)
  })

  it('should start a dependent job when it is unblocked, not when the flow was sent', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema },
      { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
    ])

    const db = await helper.getDb()
    await db.executeSql(
      `UPDATE ${ctx.bossConfig.schema}.job SET created_on = created_on - interval '45 minutes', start_after = start_after - interval '45 minutes'
       WHERE id = $1`, [flow.child])
    const sent = await ctx.boss.getJobById(ctx.schema, flow.child)
    assertTruthy(sent)

    const [parent] = await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, parent.id)
    const released = Date.now()
    await ctx.boss.resolveFlow()

    const child = await ctx.boss.getJobById(ctx.schema, flow.child)
    assertTruthy(child)
    expect(child.blocked).toBe(false)
    expect(Math.abs(child.startAfter.getTime() - released)).toBeLessThan(30_000)
    expect(child.createdOn.getTime()).toBe(sent.createdOn.getTime())
  })

  it('should honor startAfter on a dependent job', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema },
      { ref: 'child', name: ctx.schema, options: { startAfter: 3600 }, dependsOn: ['parent'] }
    ])

    const childId = flow.child

    const [job] = await ctx.boss.fetch(ctx.schema)
    await ctx.boss.complete(ctx.schema, job.id)
    await ctx.boss.resolveFlow()

    const childJob = await ctx.boss.getJobById(ctx.schema, childId)
    assertTruthy(childJob)
    expect(childJob.blocked).toBe(false)
    // Unblocking keeps a start_after that is still in the future.
    expect(childJob.startAfter.getTime() - Date.now()).toBeGreaterThan(3000_000)

    const fetched = await ctx.boss.fetch(ctx.schema)
    expect(fetched.length).toBe(0)
  })

  it('should complete batch including dependency unblock', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'p1', name: ctx.schema, data: { p: 1 } },
      { ref: 'p2', name: ctx.schema, data: { p: 2 } },
      { ref: 'c1', name: ctx.schema, data: { c: 1 }, dependsOn: ['p1'] },
      { ref: 'c2', name: ctx.schema, data: { c: 2 }, dependsOn: ['p2'] }
    ])

    const parents = await ctx.boss.fetch(ctx.schema, { batchSize: 10 })
    expect(parents.length).toBe(2)

    await ctx.boss.complete(ctx.schema, parents.map(j => j.id))
    await ctx.boss.resolveFlow()

    const children = await ctx.boss.fetch(ctx.schema, { batchSize: 10 })
    expect(children.length).toBe(2)
    const childIds = children.map(j => j.id).sort()
    expect(childIds).toEqual([flow.c1, flow.c2].sort())
  })

  it('should unblock fan-in child when sibling parents complete concurrently', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const db1 = await helper.getDb()
    const db2 = await helper.getDb()

    try {
      const flow = await ctx.boss.flow([
        { ref: 'p1', name: ctx.schema },
        { ref: 'p2', name: ctx.schema },
        { ref: 'child', name: ctx.schema, dependsOn: ['p1', 'p2'] }
      ])

      const parents = await ctx.boss.fetch(ctx.schema, { batchSize: 2 })
      expect(parents.length).toBe(2)

      await Promise.all([
        ctx.boss.complete(ctx.schema, flow.p1, null, { db: db1 }),
        ctx.boss.complete(ctx.schema, flow.p2, null, { db: db2 })
      ])
      await ctx.boss.resolveFlow()

      const childJob = await ctx.boss.getJobById(ctx.schema, flow.child)
      assertTruthy(childJob)
      expect(childJob.blocked).toBe(false)
      expect(childJob.pendingDependencies).toBe(0)

      const fetched = await ctx.boss.fetch(ctx.schema)
      expect(fetched.length).toBe(1)
      expect(fetched[0].id).toBe(flow.child)
    } finally {
      await db1.close()
      await db2.close()
    }
  })

  it('should roll back flow when an insert conflict skips a job', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const id = randomUUID()

    await expect(async () => {
      await ctx.boss!.flow([
        { ref: 'parent', name: ctx.schema, options: { id } },
        { ref: 'child', name: ctx.schema, options: { id }, dependsOn: ['parent'] }
      ])
    }).rejects.toThrow('one or more jobs could not be created')

    const jobCount = await helper.countJobs(ctx.schema, 'job', 'name = $1', [ctx.schema])
    const dependencyCount = await helper.countJobs(ctx.schema, 'job_dependency', 'true')
    expect(jobCount).toBe(0)
    expect(dependencyCount).toBe(0)
  })

  it('should raise a helpful error when a queue policy dedupes flow jobs', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { policy: 'short' })

    await expect(async () => {
      await ctx.boss!.flow([
        { ref: 'parent', name: ctx.schema },
        { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
      ])
    }).rejects.toThrow('one or more jobs could not be created')

    const jobCount = await helper.countJobs(ctx.schema, 'job', 'name = $1', [ctx.schema])
    expect(jobCount).toBe(0)
  })

  helper.itPglite('should support two complete calls in one transaction', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const db = await helper.getDb()

    try {
      const flow = await ctx.boss.flow([
        { ref: 'parent', name: ctx.schema },
        { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
      ])

      const [parent] = await ctx.boss.fetch(ctx.schema)
      expect(parent.id).toBe(flow.parent)

      await db.withTransaction(async txDb => {
        const parentResult = await ctx.boss!.complete(ctx.schema, flow.parent, null, { db: txDb })
        expect(parentResult.affected).toBe(1)

        const childResult = await ctx.boss!.complete(ctx.schema, flow.child, null, { db: txDb, includeQueued: true })
        expect(childResult.affected).toBe(1)
      })

      const childJob = await ctx.boss.getJobById(ctx.schema, flow.child)
      assertTruthy(childJob)
      expect(childJob.blocked).toBe(false)
      expect(childJob.pendingDependencies).toBe(0)
      expect(childJob.state).toBe(states.completed)
    } finally {
      await db.close()
    }
  })

  it('should complete a blocked child with its parent when includeQueued is true', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema },
      { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
    ])

    const result = await ctx.boss.complete(ctx.schema, [flow.parent, flow.child], null, { includeQueued: true })
    expect(result.affected).toBe(2)

    const parentJob = await ctx.boss.getJobById(ctx.schema, flow.parent)
    const childJob = await ctx.boss.getJobById(ctx.schema, flow.child)
    assertTruthy(parentJob)
    assertTruthy(childJob)
    expect(parentJob.state).toBe(states.completed)
    expect(childJob.state).toBe(states.completed)
    expect(childJob.blocked).toBe(false)
    expect(childJob.pendingDependencies).toBe(0)
  })

  helper.itPostgresOnly('should block and unblock a job on a partitioned queue', async function () {
    ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true })

    await ctx.boss.createQueue(ctx.schema, { partition: true })

    const flow = await ctx.boss.flow([
      { ref: 'parent', name: ctx.schema },
      { ref: 'child', name: ctx.schema, data: { child: true }, dependsOn: ['parent'] }
    ])

    const parentId = flow.parent
    const childId = flow.child

    const childJob = await ctx.boss.getJobById(ctx.schema, childId)
    assertTruthy(childJob)
    expect(childJob.blocked).toBe(true)

    const parentJob = await ctx.boss.getJobById(ctx.schema, parentId)
    assertTruthy(parentJob)
    expect(parentJob.blocking).toBe(true)

    const fetched1 = await ctx.boss.fetch(ctx.schema)
    expect(fetched1.length).toBe(1)
    expect(fetched1[0].id).toBe(parentId)

    await ctx.boss.complete(ctx.schema, parentId)
    await ctx.boss.resolveFlow()

    const childAfter = await ctx.boss.getJobById(ctx.schema, childId)
    assertTruthy(childAfter)
    expect(childAfter.blocked).toBe(false)
    expect(childAfter.pendingDependencies).toBe(0)

    const fetched2 = await ctx.boss.fetch(ctx.schema)
    expect(fetched2.length).toBe(1)
    expect(fetched2[0].id).toBe(childId)
  })

  // A redriven job gets a new id, and the dependency rows move to it. The dependents of a
  // dead-lettered parent then wait for the redriven copy.
  for (const distributed of [false, true]) {
    const suffix = distributed ? ' (distributed)' : ''

    async function startWithDeadLetter () {
      ctx.boss = await helper.start({ ...ctx.bossConfig, noDefault: true, __test__distributed: distributed })
      const deadLetter = `${ctx.schema}_dlq`
      await ctx.boss.createQueue(deadLetter)
      await ctx.boss.createQueue(ctx.schema, { deadLetter, retryLimit: 0 })
      return deadLetter
    }

    it(`should release the dependents of a redriven parent when it completes${suffix}`, async function () {
      const deadLetter = await startWithDeadLetter()
      assertTruthy(ctx.boss)

      const flow = await ctx.boss.flow([
        { ref: 'parent', name: ctx.schema },
        { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
      ])

      const [failed] = await ctx.boss.fetch(ctx.schema)
      expect(failed.id).toBe(flow.parent)
      await ctx.boss.fail(ctx.schema, failed.id)

      expect(await ctx.boss.redrive(deadLetter)).toBe(1)

      const [redriven] = await ctx.boss.fetch(ctx.schema)
      expect(redriven.id).not.toBe(flow.parent)
      expect(await ctx.boss.getDependencies(ctx.schema, flow.child)).toEqual([{ name: ctx.schema, id: redriven.id }])
      expect(await ctx.boss.getDependents(ctx.schema, redriven.id)).toEqual([{ name: ctx.schema, id: flow.child }])
      expect(await ctx.boss.getDependents(ctx.schema, flow.parent)).toEqual([])

      const redrivenJob = await ctx.boss.getJobById(ctx.schema, redriven.id)
      assertTruthy(redrivenJob)
      expect(redrivenJob.blocking).toBe(true)

      await ctx.boss.resolveFlow()
      expect(await ctx.boss.fetch(ctx.schema)).toEqual([])

      await ctx.boss.complete(ctx.schema, redriven.id)
      await ctx.boss.resolveFlow()

      const [child] = await ctx.boss.fetch(ctx.schema)
      expect(child.id).toBe(flow.child)
    })

    it(`should leave the dependents blocked when the failed job was deleted before the redrive${suffix}`, async function () {
      const deadLetter = await startWithDeadLetter()
      assertTruthy(ctx.boss)

      const flow = await ctx.boss.flow([
        { ref: 'parent', name: ctx.schema },
        { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
      ])

      await ctx.boss.fetch(ctx.schema)
      await ctx.boss.fail(ctx.schema, flow.parent)

      // Stands in for the failed job's deleteAfterSeconds passing.
      await ctx.boss.deleteJob(ctx.schema, flow.parent)
      await ctx.boss.supervise(ctx.schema)
      expect(await ctx.boss.getDependencies(ctx.schema, flow.child)).toEqual([])

      expect(await ctx.boss.redrive(deadLetter)).toBe(1)

      const [redriven] = await ctx.boss.fetch(ctx.schema)
      const redrivenJob = await ctx.boss.getJobById(ctx.schema, redriven.id)
      assertTruthy(redrivenJob)
      expect(redrivenJob.blocking).toBe(false)

      await ctx.boss.complete(ctx.schema, redriven.id)
      await ctx.boss.resolveFlow()

      const child = await ctx.boss.getJobById(ctx.schema, flow.child)
      assertTruthy(child)
      expect(child.blocked).toBe(true)
    })

    it(`should keep a fan-in child blocked until a redriven parent completes${suffix}`, async function () {
      const deadLetter = await startWithDeadLetter()
      assertTruthy(ctx.boss)

      const flow = await ctx.boss.flow([
        { ref: 'p1', name: ctx.schema, data: { n: 1 } },
        { ref: 'p2', name: ctx.schema, data: { n: 2 } },
        { ref: 'child', name: ctx.schema, dependsOn: ['p1', 'p2'] }
      ])

      const parents = await ctx.boss.fetch(ctx.schema, { batchSize: 2 })
      expect(parents.length).toBe(2)

      await ctx.boss.fail(ctx.schema, flow.p1)
      await ctx.boss.complete(ctx.schema, flow.p2)
      await ctx.boss.resolveFlow()

      const waiting = await ctx.boss.getJobById(ctx.schema, flow.child)
      assertTruthy(waiting)
      expect(waiting.blocked).toBe(true)
      expect(waiting.pendingDependencies).toBe(1)

      expect(await ctx.boss.redrive(deadLetter)).toBe(1)
      const [redriven] = await ctx.boss.fetch(ctx.schema)
      expect(redriven.data).toEqual({ n: 1 })

      await ctx.boss.complete(ctx.schema, redriven.id)
      await ctx.boss.resolveFlow()

      const released = await ctx.boss.getJobById(ctx.schema, flow.child)
      assertTruthy(released)
      expect(released.blocked).toBe(false)
      expect(released.pendingDependencies).toBe(0)
    })

    it(`should follow a parent that fails and is redriven more than once${suffix}`, async function () {
      const deadLetter = await startWithDeadLetter()
      assertTruthy(ctx.boss)

      const flow = await ctx.boss.flow([
        { ref: 'parent', name: ctx.schema },
        { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
      ])

      let failedId = flow.parent

      for (let attempt = 0; attempt < 2; attempt++) {
        const [job] = await ctx.boss.fetch(ctx.schema)
        expect(job.id).toBe(failedId)
        await ctx.boss.fail(ctx.schema, job.id)
        expect(await ctx.boss.redrive(deadLetter)).toBe(1)

        const [dependency] = await ctx.boss.getDependencies(ctx.schema, flow.child)
        expect(dependency.id).not.toBe(failedId)
        failedId = dependency.id
      }

      const [last] = await ctx.boss.fetch(ctx.schema)
      expect(last.id).toBe(failedId)
      await ctx.boss.complete(ctx.schema, last.id)
      await ctx.boss.resolveFlow()

      const [child] = await ctx.boss.fetch(ctx.schema)
      expect(child.id).toBe(flow.child)
    })

    it(`should point the dependents at a parent redriven to another queue${suffix}`, async function () {
      const deadLetter = await startWithDeadLetter()
      assertTruthy(ctx.boss)
      const other = `${ctx.schema}_other`
      await ctx.boss.createQueue(other)

      const flow = await ctx.boss.flow([
        { ref: 'parent', name: ctx.schema },
        { ref: 'child', name: ctx.schema, dependsOn: ['parent'] }
      ])

      const [job] = await ctx.boss.fetch(ctx.schema)
      await ctx.boss.fail(ctx.schema, job.id)

      expect(await ctx.boss.redrive(deadLetter, { destination: other })).toBe(1)

      const [moved] = await ctx.boss.fetch(other)
      expect(await ctx.boss.getDependencies(ctx.schema, flow.child)).toEqual([{ name: other, id: moved.id }])

      await ctx.boss.complete(other, moved.id)
      await ctx.boss.resolveFlow()

      const [child] = await ctx.boss.fetch(ctx.schema)
      expect(child.id).toBe(flow.child)
    })
  }
})
