# ORM transaction adapters

pg-boss operations such as `send()`, `insert()`, `fetch()`, and `complete()` accept a `db` option that runs them inside an existing database transaction. Use it to make creating or completing a job atomic with your application's own writes. If the transaction rolls back, the job rolls back with it.

> [!NOTE]
> To go the other way and commit a worker's writes with the job's completion, use a [transactional worker](./workers.md#work-name-options-handler). pg-boss opens that transaction itself. The ORM adapters below don't apply to a transactional worker, because they wrap a transaction you already have.

Each adapter wraps the ORM's transaction object as a pg-boss `Db` (the `executeSql` interface) so that pg-boss can run its own SQL in your transaction.

```ts
interface Db {
  executeSql(text: string, values: any[]): Promise<{ rows: any[] }>;
}
```

## Knex

```ts
import { fromKnex } from 'pg-boss'

await knex.transaction(async (trx) => {
  // your application writes ...
  await trx('orders').insert({ item: 'widget', qty: 1 })

  // schedule a pg-boss job in the same transaction
  await boss.send('order-processing', { item: 'widget' }, { db: fromKnex(trx) })
})
```

## Kysely

```ts
import { fromKysely } from 'pg-boss'

await db.transaction().execute(async (trx) => {
  await trx.insertInto('orders').values({ item: 'widget', qty: 1 }).execute()

  await boss.send('order-processing', { item: 'widget' }, { db: fromKysely(trx) })
})
```

`fromKysely` wraps a transaction for per-call operations. It can't be the constructor `db` in `new PgBoss({ db })` while `migrate: true` or `supervise: true` (both the default) is set, because Kysely's driver returns no rows from a multi-statement query. To run pg-boss on the same pool as Kysely, pass `{ executeSql: (text, values) => pool.query(text, values) }` or a connection string to `new PgBoss()` instead.

## Drizzle

The Drizzle adapter requires the `sql` tagged-template function from `drizzle-orm` as its second argument. Because pg-boss builds parameterized queries with it through Drizzle's public API, pg-boss doesn't need `drizzle-orm` as a runtime dependency. The adapter supports the `node-postgres`, `postgres-js` and `bun-sql` drivers. For `bun-sql`, see [Bun](../database-backends.md#bun-driver), which covers running pg-boss on Bun's client as well as enqueueing through it.

```ts
import { fromDrizzle } from 'pg-boss'
import { sql } from 'drizzle-orm'

await db.transaction(async (tx) => {
  await tx.insert(orders).values({ item: 'widget', qty: 1 })

  await boss.send('order-processing', { item: 'widget' }, { db: fromDrizzle(tx, sql) })
})
```

## Prisma

Requires Prisma v7+ with `@prisma/adapter-pg`.

```ts
import { fromPrisma } from 'pg-boss'

await prisma.$transaction(async (tx) => {
  await tx.order.create({ data: { item: 'widget', qty: 1 } })

  await boss.send('order-processing', { item: 'widget' }, { db: fromPrisma(tx) })
})
```

`fromPrisma` wraps a transaction for per-call operations. It can't be the constructor `db` in `new PgBoss({ db })` while `migrate: true` or `supervise: true` (both the default) is set, because Prisma rejects a multi-statement query.

## Rollback behavior

When the ORM transaction rolls back, whether you roll it back or an error is thrown, every pg-boss operation run through the adapter rolls back with it.

### Require a new job

[`send()`](./jobs.md#send) can resolve to `null` without throwing. If your write requires a new job, check the result inside the transaction.

To allow one queued or active report per account, create the queue once with `await boss.createQueue('build-report', { policy: 'exclusive' })`. The [queue policy](./queues.md#job-states-that-hold-a-key) applies to each `singletonKey`.

In this Drizzle example, `reportRequests` has a UUID primary key `id` and a text column `accountId`. Take `accountId` from the signed-in account. Give the request a UUID `reportId` before submission. The job uses the same id.

```ts
import { fromDrizzle } from 'pg-boss'
import { sql } from 'drizzle-orm'

const jobId = await db.transaction(async (tx) => {
  await tx.insert(reportRequests).values({ id: reportId, accountId })

  const id = await boss.send('build-report', { reportId }, {
    db: fromDrizzle(tx, sql),
    id: reportId,
    singletonKey: accountId
  })

  if (id === null) {
    throw new Error('No report job was created')
  }

  return id
})
```

If another job holds the account's key, `send()` returns `null`. The error rolls back the new report request. Without the check, the request would commit without a job.

If the client misses the reply, look up the request by account and report id on the primary. The saved row records the job id even after pg-boss deletes the job. A missing row can mean the transaction is still in progress.
