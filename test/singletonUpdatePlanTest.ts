import { expect, it } from 'vitest'
import * as helper from './testHelper.ts'
import { ctx } from './hooks.ts'
import * as plans from '../src/plans.ts'

interface PlanNode {
  'Index Name'?: string
  'Index Cond'?: string
  Plans?: PlanNode[]
}

function primaryKeyCondition (node: PlanNode): string | undefined {
  if (node['Index Name'] === 'job_common_pkey') return node['Index Cond']

  for (const child of node.Plans ?? []) {
    const condition = primaryKeyCondition(child)
    if (condition) return condition
  }
}

interface UpdatePlan {
  'Execution Time': number
  Plan: PlanNode & {
    'Actual Rows': number
    'Shared Hit Blocks': number
    'Shared Read Blocks': number
  }
}

function median (values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
}

const itPostgres = it.skipIf(
  helper.isCockroachDb || helper.isYugabyteDb || helper.isCitus || helper.isPglite || helper.isDistributed
)

itPostgres.each(['singleton', 'stately'])('benchmarks replacing a pending %s job on the shared job table', { timeout: 120000 }, async function (policy) {
  const { schema } = ctx
  const queue = 'target-queue'
  ctx.boss = await helper.start(ctx.bossConfig)
  await ctx.boss.createQueue(queue, { policy })
  await ctx.boss.upsert(queue, { v: 0 }, { singletonKey: 'target' })

  const db = await helper.getDb()
  try {
    // A small table can favor a sequential scan even with a usable index.
    // Mix pending and completed jobs from both queues in the shared table.
    await db.executeSql(`
      INSERT INTO ${schema}.job_common (name, policy, singleton_key, state)
      SELECT CASE WHEN i % 2 = 0 THEN $1 ELSE $2 END,
             CASE WHEN i % 2 = 0 THEN $3 ELSE 'standard' END,
             'key-' || i,
             (CASE WHEN i % 5 = 0 THEN 'created' ELSE 'completed' END)::${schema}.job_state
      FROM generate_series(1, 50000) i
    `, [queue, schema, policy])
    await db.executeSql(`ANALYZE ${schema}.job_common`)

    const sql = plans.updateJob(schema, 'job_common', queue, 'singletonKey', 'newest')
    const samples: UpdatePlan[] = []
    for (let i = 1; i <= 9; i++) {
      const { rows } = await db.executeSql(
        `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${sql}`,
        [JSON.stringify({ singletonKey: 'target', data: { v: i } })]
      )
      const result: UpdatePlan = rows[0]['QUERY PLAN'][0]
      expect(result.Plan['Actual Rows']).toBe(1)
      if (i > 2) samples.push(result)
    }

    // Report the baseline even when the plan check fails.
    const ms = median(samples.map(sample => sample['Execution Time']))
    const blocks = median(samples.map(({ Plan }) => Plan['Shared Hit Blocks'] + Plan['Shared Read Blocks']))
    console.log(`${policy} replacement median (50k background jobs): ${ms} ms, ${blocks} shared blocks`)

    // The singleton lookup finds the target ID. The outer UPDATE still needs
    // the queue name to use the leading column of the (name, id) primary key.
    for (const sample of samples) {
      const condition = primaryKeyCondition(sample.Plan)
      expect(condition, 'Expected a primary key lookup on job_common').toBeDefined()
      expect(condition).toMatch(/\bname\s*=/)
      expect(condition).toMatch(/\bid\s*=/)
    }
  } finally {
    await db.close()
  }
})
