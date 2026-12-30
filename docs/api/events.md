# Events

Each pg-boss instance is an EventEmitter and emits the events below.

## `error`

pg-boss can emit `error` during internal processing, such as scheduling and maintenance. Always add a listener for it, because of what Node does by default:

> If an EventEmitter does not have at least one listener registered for the 'error' event, and an 'error' event is emitted, the error is thrown, a stack trace is printed, and the Node.js process exits.
>
>Source: [Node.js Events > Error Events](https://nodejs.org/api/events.html#events_error_events)

Add the listener after you create the instance and before you call `start()`:

```js
boss.on('error', error => logger.error(error));
```

### Version row locked

pg-boss keeps the times of its background passes on the one row of the `version` table in its schema. Its cron, flow and BAM passes each update that row before they run. On PostgreSQL, a pass that finds the row locked by another session tries again every second. When a pass has been blocked for too long, pg-boss emits an `error` with the code `PGBOSS_VERSION_ROW_LOCKED`. It repeats the error once a minute while the lock lasts. Each instance emits its own.

| Pass | Blocked for |
|---|---|
| `cron` | 30 seconds |
| `flow` | 30 seconds, or `flowIntervalSeconds` when that is longer |
| `bam` | 30 seconds, or `bamIntervalSeconds` when that is longer (60 seconds by default) |

The usual cause is a transaction that touched the `version` table and was left open, such as one in a database console. While it lasts, scheduled jobs aren't sent and the children of completed flow jobs stay blocked. Index builds that a migration left to run don't start. Sending and fetching jobs isn't affected.

The error has these properties:

* `code`: `PGBOSS_VERSION_ROW_LOCKED`
* `passes`: the blocked passes, any of `cron`, `flow` and `bam`
* `blockedSeconds`: how long the first of them has been blocked
* `holder`: the session that has the lock, with `pid`, `applicationName`, `userName`, `state` and `xactSeconds` (the age of its transaction). It is `null` when pg-boss couldn't identify the session.

`state` and `xactSeconds` are `null` when the session belongs to another role and pg-boss's role doesn't have `pg_read_all_stats`.

```js
boss.on('error', error => {
  if (error.code === 'PGBOSS_VERSION_ROW_LOCKED') {
    alertLocked(error.passes, error.holder?.pid, error.holder?.applicationName);
  }
  logger.error(error);
});
```

To fix it:

1. Find the application from `applicationName`, `userName` and `pid`. When `holder` is `null`, run this query with your schema's name:

   ```sql
   SELECT a.pid, a.application_name, a.usename, a.state, a.xact_start
   FROM pg_locks l
     JOIN pg_stat_activity a ON a.pid = l.pid
   WHERE l.relation = 'pgboss.version'::regclass
     AND l.mode <> 'AccessShareLock';
   ```

2. Commit or roll back the transaction there. If you can't, end its session with `SELECT pg_terminate_backend(<pid>)`.
3. If the state was `idle in transaction`, set `idle_in_transaction_session_timeout` for that role. PostgreSQL then ends abandoned transactions by itself.

The passes start again within a second or two of the release.

## `warning`

pg-boss can emit `warning` events at startup, from workers, and during monitoring and maintenance. The payload has these properties:

* `type`: one of the types under [Warning types](#warning-types) or [Startup and configuration warnings](#startup-and-configuration-warnings)
* `message`: a description of the issue
* `data`: the details, which depend on `type`

Some warnings also repeat the type in `data.type`. That field is deprecated. Use the top-level `type` instead. `queue_backlog` and `queue_paused` also repeat the queue in `data.name`, which is deprecated. Use `data.queue`.

```js
boss.on('warning', warning => {
  switch (warning.type) {
    case 'queue_paused':
      alertPaused(warning.data.queue, warning.data.pausedOn);
      break;
    case 'queue_backlog':
      alertBacklog(warning.data.queue, warning.data.queuedCount);
      break;
    default:
      console.log('pg-boss warning:', warning.type, warning.message, warning.data);
  }
});
```

The exported `warningTypes` object has a constant for each type:

```js
import { warningTypes } from 'pg-boss';

boss.on('warning', warning => {
  if (warning.type === warningTypes.queue_paused) {
    alertPaused(warning.data.queue, warning.data.pausedOn);
  }
});
```

### Warning persistence

By default, pg-boss emits warnings as events only. To also keep a history of them in the database, enable the `persistWarnings` option:

```js
const boss = new PgBoss({
  connectionString: 'postgres://...',
  persistWarnings: true
});
```

With `persistWarnings` enabled, pg-boss writes warnings to the `warning` table. Read them with [`getWarnings()`](#getwarnings-options), query the table directly, or view them in the [pg-boss dashboard](https://www.npmjs.com/package/@pg-boss/dashboard). See [SQL](/sql/warning-table) for the table schema.

pg-boss writes only the types under [Warning Types](#warning-types). It emits [startup and configuration warnings](#startup-and-configuration-warnings) as events only. `listen_notify_unavailable` appears in both tables because whether pg-boss writes it depends on the cause. pg-boss writes it when a listener fails to start, and only emits it when the backend or adapter has no `LISTEN`.

pg-boss deletes warnings older than 365 days automatically. To keep them for less time, set the `warningRetentionDays` option:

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

### Warning types

pg-boss writes these warnings to the `warning` table when [`persistWarnings`](#warning-persistence) is enabled.

| Type | Description | Data Properties |
|------|-------------|-----------------|
| `slow_query` | A maintenance query exceeded the slow query threshold | `elapsed` (seconds), `sql`, `values` |
| `queue_backlog` | A queue has exceeded its warning threshold | `queue`, `queuedCount`, `warningQueueSize` (the limit it exceeded), `pinSeconds` |
| `queue_paused` | A [paused](./queues.md#pausequeue-name) queue holds jobs in the created or retry state. Emitted on the first monitor pass after the pause that finds jobs waiting. While the queue stays paused, each instance that runs its monitor pass emits it at most once an hour. A restart or a new pause emits it again at once. Only instances with [`supervise`](./constructor.md#supervise) on run the check | `queue`, `pausedOn`, `queuedCount` |
| `clock_skew` | The database clock is out of sync with the application server | `seconds`, `direction` |
| `listen_notify_unavailable` | `useListenNotify` is enabled and establishing the `LISTEN/NOTIFY` listener failed, for example through PgBouncer transaction pooling, a database still waking up, or a dropped connection. pg-boss polls while it retries the listener with backoff (1 second doubling to 30), and emits [`listening`](#listening) once it is established. Emitted once per `start()`, on the first failure | `type`, `instance`, `error` |
| `index_bloat` | A job index holds far more pages than its live entries need, and pg-boss didn't rebuild it. Either rebuilds are disabled, the connected role doesn't own the index, the index exceeds `maxIndexBytes`, or `REINDEX CONCURRENTLY` failed. The message names the cause. Emitted once per index, and again if the condition clears and comes back | `name`, `table`, `pages`, `entries`, `bytes`, `owned` |
| `xmin_horizon` | Something is holding the database's MVCC transaction horizon back: an open transaction, a replication slot, a standby with `hot_standby_feedback`, or a prepared transaction. Autovacuum then can't reclaim the rows pg-boss deletes, which leaves both tables and indexes growing without bound. It fires when pg-boss measures all three of these: a job table past the point Postgres would vacuum it, a vacuum that has run since and reclaimed nothing, and a holder old enough to explain it (see [`monitorVacuum`](./constructor.md#monitorvacuum)). The message names the holder class and the table it was measured on. Emitted once per episode, and again if the horizon is pinned a second time. Also emitted once per instance, with `instance` and `error`, when the connected role can read none of the horizon sources, which disables the check | `source`, `holder`, `transactions`, `table`, `tables`, `liveTuples`, `deadTuples`, `budget`, `vacuumAgeSeconds`, `oldestTransactionSeconds`, `unreadableSources`, `instance`, `error` |
| `autovacuum_disabled` | A job table has `autovacuum_enabled = false`, holds more dead rows than Postgres's own vacuum point, and is still growing with no vacuum running against it at all (see [`monitorVacuum`](./constructor.md#monitorvacuum)). In `xmin_horizon`, vacuum runs and can't reclaim. Because no transaction is stuck here, the warning names no holder. The fix is autovacuum. It stays quiet for an operator who vacuums on their own schedule, because each manual vacuum moves the timestamp and drops the count. Emitted once per episode | `table`, `tables`, `liveTuples`, `deadTuples`, `budget`, `vacuumAgeSeconds` |
| `monitor_backoff` | The queue-stats aggregate spent long enough scanning the job table to risk holding autovacuum back. pg-boss defers the next refresh (see [`monitorVacuum`](./constructor.md#monitorvacuum)). Until then pg-boss serves cached counts, including to `getQueueStats({ force: true })`. `capturedOn` shows how old the counts are. Job expiry and heartbeat failure are unaffected. To fix it, shrink the job table (retention, `deleteAfterSeconds`) or partition its busiest queues | `elapsedSeconds`, `naptimeSeconds`, `backoffSeconds`, `backoffUntil` |
| `handler_overrun` | A [`work()`](./workers.md#work-name-options-handler) handler ran past `expireInSeconds` and was still running after pg-boss failed its batch and aborted its signals. Its worker fetches nothing until the handler returns, or until [`offWork()`](./workers.md#offwork-name-options) or [`stop()`](./ops.md#stop-options) stops the worker. Neither waits for the handler. Emitted once per batch, and written to the `warning` table once per queue per hour (see below) | `type`, `instance`, `queue`, `jobs`, `expireInSeconds` |
| `invalid_schedule` | pg-boss couldn't evaluate a stored schedule and skipped it for this cron pass. The cause might be an unusable `timezone`, an empty expression written by an older release, or a recurrence rule on an instance whose release predates rule support. The other schedules are unaffected. Emitted once per broken schedule, and again if the schedule is edited or the instance restarts | `queue`, `key`, `cron`, `timezone` |

pg-boss emits `handler_overrun` once per batch, but a handler that overruns on every job would then produce a row per batch. So pg-boss writes the first overrun on a queue at once. After that, each instance counts the queue's overruns and writes one row an hour while they continue. Each row has `count` (the overruns since the previous row), the `since` and `until` of that window, the largest `expireInSeconds` in it, up to 10 of the jobs, and `instance` (the id [`getInstances()`](./ops.md#getinstances-options) reports for the instance that wrote it). After an hour with no overrun, the count ends and pg-boss writes the next overrun at once again. `stop()` writes the count so far.

### Startup and configuration warnings

These warnings describe how this instance is set up. Each fires when the instance starts, a worker registers, or a transactional worker first runs. pg-boss emits them as events only and doesn't write them to the `warning` table, because they'd fire again on every restart. Log them from a `warning` listener at startup.

| Type | Description | Data Properties |
|------|-------------|-----------------|
| `listen_notify_unavailable` | `useListenNotify` is enabled on a backend without `LISTEN/NOTIFY`, such as CockroachDB, or with a `db` adapter that has no `listen`. pg-boss continues with polling only. Emitted once per `start()` | `type`, and `backend` when the backend has no `LISTEN` |
| `transactional_pool_headroom` | A [`transactional`](./workers.md#work-name-options-handler) worker was registered on a pool with no connections to spare. Each handler in flight holds a connection until it finishes. At this pool size, fetches, failures and maintenance have no connection left and wait out `connectionTimeoutMillis`. Emitted from `work()`, once per call | `type`, `max`, `transactionalWorkers` |
| `transaction_timeout_probe` | pg-boss asked the server which transaction timeout it recognizes, or did a trial run of the `pg_settings` read it needs to apply a timeout, and the statement failed. Transactional handlers then run with no database-side bound (see [`transactionTimeoutSeconds`](./workers.md#work-name-options-handler)). Every other bound still applies: the handler's own timeout, the rollback deadline and `expireInSeconds`. pg-boss retries the probe a minute later and emits the warning once per process | `type` |
| `start_retry` | [`start({ attempts })`](./ops.md#start-options) failed its first try and will try again. Emitted once per call, not per try | `type`, `attempts`, `error` |
| `schema_newer` | The database's schema version is newer than the one this release of pg-boss uses, as during a rolling upgrade or after a rollback. The instance runs without honoring what the newer versions added (see [Upgrades](../install.md#upgrades)). Emitted once per `start()` | `type`, `schemaVersion`, `releaseSchemaVersion` |
| `unsupported_backend` | The database is YugabyteDB, which pg-boss doesn't support, and the instance doesn't use `backend: 'yugabytedb'` (see [Database backends](../database-backends.md#not-supported-yugabytedb)). Emitted once per `start()` | `backend` |

## `wip`

Emitted at most once every 2 seconds whenever at least one worker has an active job. The payload is an array with an entry for each worker in this pg-boss instance.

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

`workId` is the value `work()` returns. With `localConcurrency`, several worker entries in the array share the same `workId`, which matches each entry to the `work()` call that started it.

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

Emitted after `stop()`, once every worker has finished its work and maintenance has shut down.

After `stop({ close: false })` the event fires while the connection pool is still open. A later `stop()` that closes the pool doesn't emit it again, since workers and maintenance have already shut down.

## `listening`

Emitted when the [`LISTEN/NOTIFY`](./workers.md#low-latency-dispatch-with-listen-notify) listener is established by `start()`, by a retry after it failed, or by a reconnect after it dropped. Workers on notify-enabled queues then wait on NOTIFY and poll only at `notifyPollingIntervalSeconds`. After a reconnect they also fetch right away, to pick up jobs whose notifications were missed.

The payload has these properties:

* `attempts`: how many attempts since `start()` it took to establish the listener. A value above 1 means it recovered from a [`listen_notify_unavailable`](#warning-types) warning. A reconnect doesn't change it.
* `reconnected`: `true` after a reconnect, and `false` the first time the listener is established after `start()`.

## `notListening`

Emitted when an established [`LISTEN/NOTIFY`](./workers.md#low-latency-dispatch-with-listen-notify) listener loses its connection. It fires once per outage and has no payload. pg-boss retries the connection with backoff (1 second doubling to 30) and emits [`listening`](#listening) once it succeeds. Until then, workers on notify-enabled queues find jobs by polling at `notifyPollingIntervalSeconds`.

```js
let lostAt

boss.on('notListening', () => {
  lostAt = Date.now()
  logger.warn('LISTEN/NOTIFY listener lost, polling until it reconnects')
})

boss.on('listening', ({ attempts, reconnected }) => {
  if (reconnected && lostAt) logger.info(`LISTEN/NOTIFY listener back after ${Date.now() - lostAt}ms`)
  else if (attempts > 1) logger.info(`LISTEN/NOTIFY listener established after ${attempts} attempts`)
})
```

The connection failure itself is also emitted as an [`error`](#error). Two cases don't emit `notListening`:

* A listener that fails to start emits a [`listen_notify_unavailable`](#warning-types) warning instead.
* `stop()` closes the listener and emits neither event, even during an outage. To close an alert, also listen for [`stopped`](#stopped).

A `notListening` and `listening` pair that repeats every few seconds means the connection doesn't hold its `LISTEN`, as through PgBouncer in transaction or statement pooling mode. Connect pg-boss without the pooler, or turn [`useListenNotify`](./constructor.md#uselistennotify) off.

`notListening` needs a connection that reports the loss. pg-boss's built-in connection does. The Bun adapter reconnects without reporting it. There, `notListening` never fires and `listening` fires on each reconnect. A custom `db` adapter reports the loss by calling the `onDisconnect` argument of `listen`.

## `bam`

Emitted when a boss async migration (BAM) command changes status. BAM commands are database operations, such as index builds and data migrations, that run asynchronously after schema migrations.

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

Use the `bam` event to monitor migration progress in production, or to log it.

## `flow`

The background flow resolver emits `flow` each time it unblocks one or more dependent jobs (created with [`flow()`](./jobs.md#flow-jobs-options)) whose parents have completed. [`flowIntervalSeconds`](./constructor.md#flowintervalseconds) in the constructor options sets how often the resolver runs.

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
