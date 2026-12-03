# Events

Each pg-boss instance is an EventEmitter, and contains the following events.

## `error`
The `error` event could be raised during internal processing, such as scheduling and maintenance. Adding a listener to the error event is strongly encouraged because of the default behavior of Node.

> If an EventEmitter does not have at least one listener registered for the 'error' event, and an 'error' event is emitted, the error is thrown, a stack trace is printed, and the Node.js process exits.
>
>Source: [Node.js Events > Error Events](https://nodejs.org/api/events.html#events_error_events)

Ideally, code similar to the following example would be used after creating your instance, but before `start()` is called.

```js
boss.on('error', error => logger.error(error));
```
## `warning`

During monitoring and maintenance, pg-boss may raise warning events. The payload contains `message` and `data` properties with details about the warning.

```js
boss.on('warning', ({ message, data }) => {
  console.log('pg-boss warning:', message, data);
});
```

### Warning Persistence

Warnings are emitted as events by default. To also persist warnings to the database for historical tracking, enable the `persistWarnings` option:

```js
const boss = new PgBoss({
  connectionString: 'postgres://...',
  persistWarnings: true
});
```

When enabled, warnings are stored in the `warning` table. Read them with [`getWarnings()`](#getwarnings-options), query the table directly, or view them in the [pg-boss dashboard](https://www.npmjs.com/package/@pg-boss/dashboard). See [SQL](/sql/warning-table) for the table schema.

Only the types under [Warning Types](#warning-types) are written. [Startup and configuration warnings](#startup-and-configuration-warnings) are emitted as events only. `listen_notify_unavailable` appears in both tables, since the cause decides: a listener that fails to start is written, and a backend or adapter without `LISTEN` is not.

Warnings older than 365 days are pruned automatically. To keep them for less time, set the `warningRetentionDays` option:

```js
const boss = new PgBoss({
  connectionString: 'postgres://...',
  persistWarnings: true,
  warningRetentionDays: 30  // Auto-delete warnings older than 30 days
});
```

### `getWarnings(options)`

Returns persisted warnings, newest first. `options.type` returns only warnings of that type. `options.limit` sets the most it returns, from 1 to 100,000, and defaults to 1000. Pass the last warning's `id` as `options.after` to read the next page. It rejects if that warning has been deleted since.

```js
const warnings = await boss.getWarnings({ type: 'slow_query', limit: 20 })
// [
//   {
//     id: '6f1c2a3e-8d4b-4c1a-9e2f-3b5d7a9c1e20',
//     type: 'slow_query',
//     message: 'Warning: slow query. Your queues and/or database server should be reviewed',
//     data: { elapsed: 42.1, sql: 'SELECT ...', values: [] },
//     createdOn: 2026-11-22T10:30:00.000Z
//   }
// ]

const next = await boss.getWarnings({ type: 'slow_query', limit: 20, after: warnings.at(-1).id })
```

It returns an empty array when `persistWarnings` is off, unless an earlier instance wrote warnings that are still within `warningRetentionDays`.

### Warning Types

These warnings are written to the `warning` table when [`persistWarnings`](#warning-persistence) is enabled.

| Type | Description | Data Properties |
|------|-------------|-----------------|
| `slow_query` | A maintenance query exceeded the slow query threshold | `elapsed` (seconds) |
| `queue_backlog` | A queue has exceeded its warning threshold | `name`, `queuedCount`, `warningQueued` |
| `queue_paused` | A [paused](./queues.md#pausequeue-name) queue holds jobs in the created or retry state. Emitted on the first monitor pass after the pause that finds jobs waiting. While the queue stays paused, each instance that runs its monitor pass emits it at most once an hour. A restart or a new pause emits it again at once. Only instances with [`supervise`](./constructor.md#supervise) on run the check | `name`, `pausedOn`, `queuedCount` |
| `clock_skew` | Database clock is out of sync with application server | `seconds`, `direction` |
| `listen_notify_unavailable` | `useListenNotify` is enabled and establishing the `LISTEN/NOTIFY` listener failed, for example through PgBouncer transaction pooling, a database still waking up, or a dropped connection. pg-boss polls while it retries the listener with backoff (1 second doubling to 30), and emits [`listening`](#listening) once it is established. Emitted once per `start()`, on the first failure | `type`, `instance`, `error` |
| `index_bloat` | A job index is holding far more pages than its live entries need and was not rebuilt, because rebuilds are disabled, the connected role does not own the index, the index exceeds `maxIndexBytes`, or `REINDEX CONCURRENTLY` failed. The message names the reason. Emitted once per index rather than on every pass, and again if the condition returns after being cleared | `name`, `table`, `pages`, `entries`, `bytes`, `owned` |
| `xmin_horizon` | Something is holding the database's MVCC transaction horizon back: an open transaction, a replication slot, a standby with `hot_standby_feedback`, or a prepared transaction. Autovacuum then cannot reclaim the rows pg-boss deletes, and both tables and indexes grow without bound. Fires on measured evidence: a job table past the point Postgres would vacuum it, a vacuum that has since run and reclaimed nothing, and a holder old enough to explain it (see [`monitorVacuum`](./constructor.md#monitorvacuum)). The message names the holder class and the table it was measured on. Emitted once per episode rather than on every pass, and again if the horizon is pinned a second time. Also emitted once per instance, with `instance` and `error`, when the connected role can read none of the horizon sources and the check is disabled | `source`, `holder`, `transactions`, `table`, `tables`, `liveTuples`, `deadTuples`, `budget`, `vacuumAgeSeconds`, `oldestTransactionSeconds`, `unreadableSources`, `instance`, `error` |
| `autovacuum_disabled` | (see [`monitorVacuum`](./constructor.md#monitorvacuum)) A job table has `autovacuum_enabled = false`, holds more dead rows than Postgres's own vacuum point, and is still growing with no vacuum running against it at all. Distinct from `xmin_horizon`, where vacuum does run and cannot reclaim: here the fix is autovacuum rather than a stuck transaction, so no holder is named. Stays quiet for an operator vacuuming on their own schedule, whose manual vacuum both moves the timestamp and drops the count. Emitted once per episode | `table`, `tables`, `liveTuples`, `deadTuples`, `budget`, `vacuumAgeSeconds` |
| `monitor_backoff` | The queue-stats aggregate spent long enough scanning the job table to risk holding autovacuum back, so the next refresh is deferred (see [`monitorVacuum`](./constructor.md#monitorvacuum)). Cached counts are served in the meantime, including to `getQueueStats({ force: true })`; `capturedOn` tells you how old they are. Job expiry and heartbeat failure are unaffected. The fix is to shrink the job table (retention, `deleteAfterSeconds`) or partition its busiest queues | `elapsedSeconds`, `naptimeSeconds`, `backoffSeconds`, `backoffUntil` |
| `handler_overrun` | A [`work()`](./workers.md#work-name-options-handler) handler ran past `expireInSeconds` and was still running after its batch was failed and its signals aborted. Its worker fetches nothing until the handler returns, or until the worker is stopped with [`offWork()`](./workers.md#offwork-name-options) or [`stop()`](./ops.md#stop-options), which do not wait for it. Emitted once per batch. Written to the `warning` table once per queue per hour rather than per batch (see below) | `type`, `instance`, `queue`, `jobs`, `expireInSeconds` |
| `invalid_schedule` | A stored schedule could not be evaluated (for example an unusable `timezone` or an empty expression written by an older release, or a recurrence rule on an instance whose release predates rule support) and was skipped for this cron pass; the remaining schedules are unaffected. Emitted once per broken schedule rather than on every pass, and again if the schedule is edited or the instance restarts | `queue`, `key`, `cron`, `timezone` |

`handler_overrun` is emitted once per batch, but a handler that overruns on every job would write a row per batch. The first overrun on a queue is written at once, and after that each instance counts the queue's overruns and writes one row an hour while they continue. Each row carries `count`, the overruns since the previous row, the `since` and `until` of that window, the largest `expireInSeconds` in it, up to 10 of the jobs, and `instance`, the id [`getInstances()`](./ops.md#getinstances-options) reports for the instance that wrote it. An hour without one ends the count, so the next overrun is written at once again. `stop()` writes the count so far.

### Startup and configuration warnings

These warnings describe how this instance is set up, not the state of its queues or the database. Each fires when the instance starts, a worker registers, or a transactional worker first runs, and would fire again on every restart, so they are emitted as events only and never written to the `warning` table. Log them from a `warning` listener at startup.

| Type | Description | Data Properties |
|------|-------------|-----------------|
| `listen_notify_unavailable` | `useListenNotify` is enabled on a backend without `LISTEN/NOTIFY`, such as CockroachDB, or with a `db` adapter that has no `listen`. pg-boss continues with polling only. Emitted once per `start()` | `type`, `backend` |
| `transactional_pool_headroom` | A [`transactional`](./workers.md#work-name-options-handler) worker was registered on a pool with no connections to spare. Each handler in flight holds one for its own duration, so at this size the fetches, the failures, and maintenance have nothing left to run on and wait out `connectionTimeoutMillis` instead. Emitted from `work()`, once per call | `type`, `max`, `transactionalWorkers` |
| `transaction_timeout_probe` | pg-boss asked the server which transaction timeout it recognises, or rehearsed the `pg_settings` read that applying it needs, and the statement failed, so transactional handlers run with no database-side bound (see [`transactionTimeoutSeconds`](./workers.md#work-name-options-handler)). Every other bound still applies: the handler's own timeout, the rollback deadline, and `expireInSeconds`. The probe is retried a minute later; the warning is emitted once per process | `type` |
| `start_retry` | [`start({ attempts })`](./ops.md#start-options) failed its first try and will try again. Emitted once per call, not per try | `type`, `attempts`, `error` |
| `schema_newer` | The database's schema version is newer than the one this release of pg-boss uses, as during a rolling upgrade or after a rollback. The instance runs without honoring what the newer versions added (see [Upgrades](../install.md#upgrades)). Emitted once per `start()` | `type`, `schemaVersion`, `releaseSchemaVersion` |

## `wip`

Emitted at most once every 2 seconds whenever at least one worker has an active job. The payload is an array that represents each worker in this instance of pg-boss.

```js
[
  {
    id: 'fc738fb0-1de5-4947-b138-40d6a790749e',
    workId: 'a1b2c3d4-5678-90ab-cdef-1234567890ab',
    name: 'my-queue',
    options: { pollingInterval: 2000 },
    state: 'active',
    count: 1,
    createdOn: 1620149137015,
    lastFetchedOn: 1620149137015,
    lastJobStartedOn: 1620149137015,
    lastJobEndedOn: null,
    lastJobDuration: 343,
    lastError: null,
    lastErrorOn: null
  }
]
```

`workId` is the value returned by `work()`. When using `localConcurrency`, multiple worker entries in the array will share the same `workId`, allowing you to correlate them back to a specific `work()` call.

```js
const workId = await boss.work('my-queue', { localConcurrency: 5 }, handler)

boss.on('wip', workers => {
  const myWorkers = workers.filter(w => w.workId === workId)
  const working = myWorkers.filter(w => w.count > 0).length
  const idle = myWorkers.length - working
  console.log(`working: ${working}/${myWorkers.length}, idle: ${idle}`)
})
```

## `stopped`

Emitted after `stop()` once all workers have completed their work and maintenance has been shut down.

After `stop({ close: false })` this fires while the connection pool is still open. A later `stop()` that closes the pool does not emit it again, since workers and maintenance were already shut down.

## `listening`

Emitted when the [`LISTEN/NOTIFY`](./workers.md#low-latency-dispatch-with-listen-notify) listener is established by `start()` or by a retry after it failed. `attempts` counts the attempts since `start()`. A value above 1 means the listener recovered from a [`listen_notify_unavailable`](#warning-types) warning. Workers on notify-enabled queues then wait on NOTIFY and poll only at `notifyPollingIntervalSeconds`. A listener that drops later reconnects on its own without emitting this again.

```js
boss.on('listening', ({ attempts }) => {
  if (attempts > 1) logger.info(`LISTEN/NOTIFY listener established after ${attempts} attempts`)
})
```

## `bam`

Emitted when a boss async migration (BAM) command changes status. BAM commands are database operations that run asynchronously after schema migrations, such as index builds and data migrations.

```js
boss.on('bam', event => {
  console.log(`BAM ${event.name}: ${event.status}`)
})
```

The event payload contains:

```js
{
  id: '550e8400-e29b-41d4-a716-446655440000',
  name: 'create-index',
  status: 'completed',  // 'in_progress', 'completed', 'failed' or 'rejected'
  queue: 'my-queue',    // queue name if applicable
  table: 'j1a2b3c4...', // target table name
  error: undefined,     // error message if status is 'failed' or 'rejected'
  commandSha256: undefined // SHA-256 of the command's text if status is 'rejected'
}
```

This event is useful for monitoring migration progress in production environments or for logging purposes.

## `flow`

Emitted by the background flow resolver each time it unblocks one or more dependent jobs (created via [`flow()`](./jobs.md#flow-jobs-options)) whose parents have completed. See [`flowIntervalSeconds`](./constructor.md#flowintervalseconds) in the constructor options for how often the resolver runs.

```js
boss.on('flow', event => {
  console.log(`Resolved ${event.resolved} flow job(s) in ${event.table}`)
})
```

The event payload contains:

```js
{
  table: 'job_common',  // partition table the dependents were unblocked in
  resolved: 3           // number of dependent jobs unblocked in this batch
}
```
