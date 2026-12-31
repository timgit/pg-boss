# Queues

### `createQueue(name, Queue)`

Creates a queue.

```js
// a basic queue with the default (standard) policy
await boss.createQueue('email-send')

// a queue with retry and dead letter configuration
// (the dead letter queue must exist before it can be referenced)
await boss.createQueue('order-processing-dlq')
await boss.createQueue('order-processing', {
  policy: 'singleton',
  retryLimit: 5,
  retryDelay: 60,
  retryBackoff: true,
  deadLetter: 'order-processing-dlq'
})
```

```ts
type Queue = {
  name: string;
  policy?: QueuePolicy;
  partition?: boolean;
  deadLetter?: string;
  warningQueueSize?: number;
  notify?: boolean;
} & QueueOptions
```

Allowed policy values:

| Policy | Description |
| - | - |
| `standard` | (Default) Supports all standard features such as deferral, priority, and throttling |
| `short` | Only allows 1 job in `created`, unlimited active. Can be extended with `singletonKey` |
| `singleton` | Only allows 1 job to be active, unlimited queued. Can be extended with `singletonKey` |
| `stately` | Combines short and singleton. Only allows 1 job per state, queued and/or active. Can be extended with `singletonKey` |
| `exclusive` | Only allows 1 job to be queued or active. Can be extended with `singletonKey` |
| `key_strict_fifo` | FIFO ordering per `singletonKey`. Requires `singletonKey` on every job. Holds back successors while a job with the same key is active, in retry, or failed. Other keys aren't blocked. |

> [!WARNING]
> `stately` queues handle retries differently. A stately queue allows only one job in the `retry` state. Once a job is in `retry`, failing another `active` job skips the retry and moves that job straight to `failed`. If that job needs retries, build your own retry with a dead letter queue.

> [!NOTE]
> `key_strict_fifo` queues enforce FIFO (First-In-First-Out) ordering per `singletonKey`. Use the policy when jobs for the same entity (the same order, customer, or resource, for example) must run one after another. The queue holds back later jobs with the same `singletonKey` while any job with that key is:
> - **active**: currently being processed
> - **retry**: waiting to be retried after a failure
> - **failed**: permanently failed (exhausted all retries)
>
> The order within a key is the order in which the jobs were inserted, including jobs inserted in one transaction. Two transactions that insert jobs for the same key at the same time have no fixed order, because the first to commit can run its job before the other commits. Take a lock for the key before `send()` when that order matters.
>
> Jobs with other keys remain fetchable, because blocking is scoped to the individual key. Priority can order work across keys but can't reorder jobs within a key. When pg-boss picks a key's FIFO head, it skips any job that can't be fetched yet. A later job can then run ahead of the skipped job. A job can't be fetched yet when `startAfter` defers it or an unmet flow dependency holds it. If that later job fails into `retry`, it keeps the key's head position until it completes or permanently fails, even once the earlier job becomes eligible. A job that has started must finish before any sibling runs. Fetch filters such as `minPriority` and `maxPriority` can't skip the head, because pg-boss applies them after it selects the head.
>
> **Fetch cost.** Each fetch selects one head per key across the whole queue before it applies priority and the batch limit. Its cost grows with the number of *distinct keys that have queued jobs* and doesn't depend on the `batchSize` or the total number of queued jobs. A few keys each holding a long backlog is the cheap case: 200 keys holding 1,000 jobs each means only 200 heads to rank. Many keys holding one job each is the expensive case, because every job is its own head. At 200,000 distinct keys with a single job each, a fetch takes roughly 1s, where a `standard` queue over the same rows takes 0.1s. If your keys are that numerous and don't build up a backlog, `standard` might be a better policy, because their jobs don't wait on each other.
>
> To unblock a key after a permanent failure, delete the failed job with `deleteJob()` or retry it with `retry()`. `getBlockedKeys()` lists the keys blocked by failed jobs.

#### Job states that hold a key

Each policy except `standard` has a unique index on the queue name and `singletonKey`, limited to some job states. A job can't enter one of those states while another job with the same key is in it. A send returns `null` when the state it would create is taken, and a fetch skips a job that can't become `active` yet.

| Policy | States that hold a key |
| - | - |
| `standard` | None |
| `short` | `created` |
| `singleton` | `active` |
| `stately` | `created`, `retry` and `active`, one job in each |
| `exclusive` | `created`, `retry` and `active`, one job across the three |
| `key_strict_fifo` | `active`, `retry` and `failed`, one job across the three |

- In `short`, a job that fails into `retry` leaves `created`. A new job with the same key can then be sent beside it.
- In `stately`, one key can hold three jobs at once, one each in `created`, `retry` and `active`.
- In `key_strict_fifo`, a failed job keeps its key until it is deleted or retried. `getBlockedKeys()` lists those keys.
- No other policy holds a key in `completed`, `cancelled` or `failed`.
- A job sent without `singletonKey` counts as one shared empty key. A `short` queue then takes one keyless job in `created` at a time.
- Throttling with `singletonSeconds` is a separate index that applies on every policy. It covers every state except `cancelled`. A job that has already completed still holds its time slot.

**Options**

* **partition**, boolean, default false

  When true, pg-boss creates a dedicated table for the queue in the partition scheme. By default every queue's jobs share one table. A queue that grows large or builds an unexpected backlog can slow that table down for the other queues. A dedicated table keeps a large queue from being that "noisy neighbor".

  > [!NOTE]
  > Each partitioned queue has its own table with its own indexes. Sending, fetching and completing jobs read only that table. The number of partitioned queues doesn't slow them down, but it does raise the memory each database connection uses and the number of locks some statements take.
  >
  > Every database connection keeps the definitions of the tables and indexes it has used in memory until it closes. Behind a pooler such as PgBouncer, each server connection ends up using every queue's table. Memory use then grows with the number of partitioned queues multiplied by the number of server connections.
  >
  > Some statements read every queue's table at once, such as `deleteQueue()` and `uninstall`. Postgres locks each table and index the statement reads. When its lock table is full, the statement fails with `out of shared memory`. The lock table's size is set by `max_locks_per_transaction` and `max_connections`. With their default values, a statement that reads every queue's table fails past about 1,000 partitioned queues.
  >
  > Give a partition to a queue that handles high volume or can build a large backlog, and keep other queues in the shared table. Up to about 100 partitioned queues needs no tuning. For more, raise `max_locks_per_transaction` and allow for the memory each pooled connection uses. To separate many tenants, use one queue with `groupConcurrency` ([`work()`](./workers.md#work-name-options-handler)) and give a queue of its own only to a tenant that needs one.

* **deadLetter**, string

  When a job fails after all its retries, pg-boss copies its payload into the queue named here. The copy is a job on the dead letter queue and runs under *that* queue's configuration. Its own `deadLetter` and its retry, retention, expiration, and heartbeat settings come from the dead letter queue. Ordering weight and group concurrency limits still apply, because the copy keeps the original job's `priority`, `singletonKey`, and `group`. The dead-lettered job also records its source in the `sourceName`, `sourceId`, `sourceCreatedOn`, `sourceRetryCount`, and `sourceOutput` fields. Its `sourceRootId` field names the first job in the chain and survives any number of redrives. See [`redrive()`](jobs#redrive-name-options).

  Every failed job gets its copy. A `singleton` or `key_strict_fifo` dead letter queue applies its policy to the copies. Copies from different source queues count as the same key when their `singletonKey` matches. A copy doesn't take a `short`, `stately` or `exclusive` policy, which would refuse a copy whose key another job holds. Copies with the same key can then be active at the same time. A `key_strict_fifo` dead letter queue fetches only copies of jobs that have a `singletonKey`. A copy without a key isn't fetched, and retention deletes it once the dead letter queue's `retentionSeconds` passes. For a dead letter queue that many queues share, use `standard` or `singleton`.

* **warningQueueSize**, int

  How many jobs can be in the created or retry state before pg-boss emits a warning event.

* **notify**, boolean, default false

  When true, creating a job on this queue, or putting one back with `retry()`, `resume()` or `redrive()`, emits a Postgres `NOTIFY` when the job can run now or comes due within 30 seconds, the default [`notifyPollingIntervalSeconds`](./workers.md#work-name-options-handler). Workers then wake right away, or set a timer for the job's due time, instead of waiting for their next poll. A job due later emits no notification, and workers find it through polling. The option has an effect only when the instance starts with the [`useListenNotify`](./constructor.md#uselistennotify) option, which runs the listener. Postgres commits each transaction that emitted a `NOTIFY` on its own, without sharing a disk flush with other commits. Concurrent producers on a notify queue therefore commit fewer transactions per second than on a queue without it. Commits that emit no notification are not affected. See [Workers › Low-latency dispatch with LISTEN/NOTIFY](./workers.md#low-latency-dispatch-with-listen-notify).

**Retry options**

* **retryLimit**, int

  How many times pg-boss retries a failed job. Default: 2.

* **retryDelay**, int

  Delay between retries of failed jobs, in seconds. Default: 0.

* **retryBackoff**, bool

  Uses exponential backoff based on `retryDelay` instead of a fixed delay, and sets `retryDelay` to 1 when it isn't set. Default: false. Roughly, the delay between runs is `retryDelay * 2 ^ retryCount` with some jitter. The exact backoff delay is `Math.min(retryDelayMax, retryDelay * (2 ** Math.min(16, retryCount + 1) / 2 + 2 ** Math.min(16, retryCount + 1) / 2 * Math.random()))`, where `retryCount` is the count before this retry (0 on the first failure).

* **retryDelayMax**, int

  Maximum delay between retries of failed jobs, in seconds. Default: no limit. Used only when `retryBackoff` is true.

**Heartbeat options**

* **heartbeatSeconds**, int

  Expected heartbeat interval in seconds. Default: none (disabled). When it's set, `work()` workers send heartbeats on their own. If no heartbeat arrives within this interval, the monitor fails or retries the job. Must be >= 10. Override it per job with the `send()` options.

#### Heartbeat vs expiration

Heartbeat and expiration are two independent mechanisms that catch different failures:

- **Expiration** (`expireInSeconds`) is the longest a job can stay active. After that time, pg-boss treats the attempt as stale. Whether the worker is alive or dead, the attempt has taken too long and is no longer relevant. Set it to the longest the job should ever take.

- **Heartbeat** (`heartbeatSeconds`) is a worker liveness check. The worker periodically signals "I'm still alive and working on this job." If the signal stops, the worker has died (a crash, OOM, network partition or node shutdown). The job itself may still be valid, and should be retried on another worker as soon as possible.

| | Heartbeat | Expiration |
| - | - | - |
| **Purpose** | Detect dead workers quickly | Abandon stale job attempts |
| **What it means** | The worker stopped responding. The job is still valid and should be retried elsewhere | The job has been active too long. This attempt is no longer relevant |
| **Failure scenario** | Worker crash, OOM kill, network partition, node shutdown | Infinite loop, deadlock, unresponsive external dependency, or exceeding the time budget |
| **Detection speed** | Fast (seconds to minutes) | Matches expected job duration |
| **Default** | Disabled | 15 minutes |

You can use both. A job that fails through either mechanism follows the same retry logic (`retryLimit`, `retryDelay`, etc.).

A worker that only looked dead (a network partition, a stalled event loop) keeps running its handler after pg-boss fails its job this way. Because the job can then run twice, handlers should be idempotent. The original worker can't settle the retry, because a worker's completion, failure and heartbeat apply only to the attempt it claimed. The job's `retryCount` identifies that attempt. Once the job has been retried, pg-boss discards the original worker's result. A [transactional worker](./workers.md#work-name-options-handler) rolls its writes back. The original worker also finds out, because its next heartbeat that reaches the database aborts the job's `signal`. A handler that listens to the signal can stop early.

Use a heartbeat for long-running jobs where the gap between "worker died" and "job expired" would be unacceptably large. For example, with `expireInSeconds: 7200`, pg-boss won't detect that a 2-hour video processing job failed until 2 hours after it started, even if its worker crashed right away. With `heartbeatSeconds: 60`, pg-boss detects a dead worker within about two minutes at the default intervals.

Expiration alone is enough only when the expiration time is short enough that you can wait for it to trigger a retry. `expireInSeconds` is usually set well above the typical job duration, to allow for slowdowns, rate limiting, and transient errors. With the default of 15 minutes, even a quick task like sending an email could wait 15 minutes before expiration catches a dead worker. A heartbeat detects the dead worker within `heartbeatSeconds` plus a monitor interval, however long the expiration is.

#### Recommended values

Set `expireInSeconds` to the maximum time a job should ever take (allowing for the slowest conditions). Set `heartbeatSeconds` based on how quickly you need to detect a dead worker and retry.

Actual detection time is `heartbeatSeconds` plus up to the longer of [`monitorIntervalSeconds`](./constructor.md#monitorintervalseconds) and [`superviseIntervalSeconds`](./constructor.md#superviseintervalseconds), which both default to 60 seconds. Because pg-boss finds a stale heartbeat only when the monitor next checks the queue, detection in seconds needs both intervals lowered too.

| Job type | `expireInSeconds` | `heartbeatSeconds` | Dead worker detected in |
| - | - | - | - |
| Quick tasks (email, notifications) | 900 (default) | 30-60 | ~1-2 min |
| Medium tasks (report generation) | 900-1800 | 30-60 | ~1-2 min |
| Long tasks (video processing, ML) | 7200 (2 hr) | 60-300 | ~2-6 min |
| Very long tasks (data migration) | 86400 (24 hr) | 300-600 | ~6-11 min |

**Expiration options**

* **expireInSeconds**, number

  How many seconds a job can stay active before pg-boss retries or fails it. Default: 15 minutes. Must be >=1 and <= 1209600 (14 days).

  The policy maximum leaves margin below Node.js's approximately 24.8-day timer limit. Heartbeats do not extend the deadline, and expiration does not stop external work. When tracking external work with `fetch()` and `complete()`, include its queueing time in the bound. Before retrying, check whether the external work from the last attempt is still running.

**Retention options**

* **retentionSeconds**, number

  How many seconds a job can stay in the created or retry state before pg-boss deletes it, counted from when it may start (`startAfter`). A retry, `retry()`, `resume()`, an `update()` that changes `startAfter` and a [flow](./jobs.md#flow-jobs-options) releasing the job each start the count again from the job's new start time. A job sent 30 days ahead with the default retention is kept until 14 days after its start time. Default: 14 days. Must be >=1.

* **deleteAfterSeconds**, int

  How long pg-boss keeps a completed job in the database. Default: 7 days. Set to 0 to keep completed jobs indefinitely.

  Keep it above a few minutes if you rely on throughput counts. The monitor counts a completed job at its first pass at least 10 seconds after the job finishes (see [`getQueueStats()`](#getqueuestats-name-options)), and doesn't count a job deleted before then.

* Each job inherits the retry, expiration, and retention options set on its queue, unless the job overrides them.

### `updateQueue(name, options)`

Updates options on an existing queue. The `policy` and `partition` settings can't be changed.

```js
await boss.updateQueue('email-send', { retryLimit: 5, retryDelay: 120 })
```

`updateQueue()` changes only the options you pass. Pass `null` to clear the nullable options `deadLetter`, `retryDelayMax`, and `heartbeatSeconds`.

```js
await boss.updateQueue('email-send', { deadLetter: null })
```

### `deleteQueue(name)`

Deletes a queue and all its jobs.

```js
await boss.deleteQueue('email-send')
```

For a queue in the shared job table, `deleteQueue()` first deletes its jobs in batches, as [`deleteAllJobs()`](./jobs.md#deletealljobs-name) does, and then deletes the queue. If it fails partway, the jobs already deleted stay deleted and the queue remains. While another queue, or a job in another queue, names the queue as its dead letter queue, `deleteQueue()` rejects before it deletes anything.

A queue created with `partition: true` has its own table. Dropping that table needs brief exclusive locks on it and on the shared job table, but not on other partitioned queues' tables. Because `deleteQueue()` takes the locks without waiting, it doesn't deadlock with work in flight. While the locks are busy, `deleteQueue()` tries again for about 3 seconds, then rejects with `Queue <name> was not deleted` and leaves the queue as it was.

Other instances find out on their next write to the deleted queue. Their `send()`, `insert()`, `upsert()` and `flow()` calls reject with `Queue <name> does not exist`, as for a queue that wasn't created. A job naming the deleted queue as its `deadLetter` rejects with `Dead letter queue <name> does not exist`.

Inside a transaction passed as `db`, with the default partitioned layout, the database checks a queue in the shared job table when that transaction commits. So `send()` resolves with an id. The `COMMIT` then fails with a foreign key violation (`23503`). For a queue created with `partition: true`, or any queue under `noTablePartitioning` (CockroachDB), the `send()` itself rejects.

If another instance deletes a queue and creates it again with a different `partition` setting, the first write from an instance that cached the queue fails with `relation ... does not exist` or a partition constraint violation. That instance writes to the new table from its next call.

### `pauseQueue(name)`

Pauses a queue. While it is paused, [`fetch()`](./jobs.md#fetch-name-options) returns no jobs from it, and its workers keep polling and get none.

```js
await boss.pauseQueue('email-send')
```

Every fetch reads the pause from the queue's row, without the queue cache. It applies on every instance from that instance's next fetch. An instance on a release before 12.40 doesn't read the pause and keeps fetching from the queue. Pause a queue once every instance runs 12.40 or later. Pausing a queue that is already paused keeps its first `pausedOn`. A queue that doesn't exist rejects with `Queue <name> does not exist`.

A pause stops only fetching and moves no job. The rest keeps working:

* `send()`, `insert()`, `publish()` and cron schedules keep adding jobs to a paused queue, which builds a backlog. While it holds jobs, the monitor emits a `queue_paused` [`warning`](./events.md#warning) once an hour. A backlog past `warningQueueSize` also emits `queue_backlog`.
* Jobs already active run to completion. Expiration, heartbeat failure, retries and dead letter queues keep working.
* Monitoring, queue stats and retention keep running.
* [`drain()`](./workers.md#drain-name-options) resolves without waiting for the paused queue's backlog, because the queue has nothing to fetch.

### `resumeQueue(name)`

Resumes a paused queue. Fetches return its jobs again. Resuming a queue that isn't paused does nothing. A queue that doesn't exist rejects with `Queue <name> does not exist`.

```js
await boss.resumeQueue('email-send')
```

It wakes this instance's workers on the queue, which fetch the backlog without waiting for their next poll. With [`notify`](#createqueue-name-queue) on, it wakes the workers on every instance.

[`resume(name, id)`](./jobs.md#resume-name-id-options) is a different method, which brings back cancelled jobs.

### `getQueues(names?, options)`

Returns the queues sorted by name, or only the named queues when an array of names is provided. `options.limit` sets the most it returns, from 1 to 100,000, and defaults to 1000. Pass the last queue's name as `options.after` to read the next page.

```js
const queues = await boss.getQueues(['email-send'])

// The first 50 queues by name
const first = await boss.getQueues(undefined, { limit: 50 })
```

Each queue is a `QueueResult`:

```js
interface QueueResult {
  name: string;
  policy: 'standard' | 'short' | 'singleton' | 'stately' | 'exclusive' | 'key_strict_fifo';
  partition: boolean;
  deadLetter: string | null;
  retryLimit: number;
  retryDelay: number;
  retryBackoff: boolean;
  retryDelayMax: number | null;
  expireInSeconds: number;
  retentionSeconds: number;
  deleteAfterSeconds: number;
  heartbeatSeconds: number | null;
  warningQueueSize: number;
  notify: boolean;
  paused: boolean;
  pausedOn: Date | null;
  queuedCount: number;
  deferredCount: number;
  blockedCount: number;
  readyCount: number;
  activeCount: number;
  failedCount: number;
  totalCount: number;
  createdDelta: number;
  completedDelta: number;
  failedDelta: number;
  deltaSeconds: number | null;
  deltaOn: Date | null;
  waitBins: number[] | null;
  runBins: number[] | null;
  readyOldestSeconds: number | null;
  singletonsActive: string[] | null;
  table: string;
  createdOn: Date;
  updatedOn: Date;
}
```

The settings `policy` through `notify` are the stored values of the options described under [`createQueue()`](#createqueue-name-queue).

**Counts**

The monitor updates the counts on each pass, which runs every `monitorIntervalSeconds`. `queuedCount` is `deferredCount + blockedCount + readyCount`, because a queued job is exactly one of deferred, blocked or ready.

* `queuedCount`: jobs waiting to run. The queue backlog warning is based on it
* `deferredCount`: queued jobs whose `startAfter` is in the future
* `blockedCount`: queued jobs waiting on a [`flow()`](./jobs.md#flow-jobs-options) parent (`getQueues()` and `getQueue()` only)
* `readyCount`: queued jobs that can run now
* `activeCount`: jobs currently being processed
* `failedCount`: failed jobs still retained in the table (a rolling count of recent failures, because the queue's retention policy bounds it)
* `totalCount`: all jobs currently stored for the queue

`totalCount` is the jobs the monitor pass counts as waiting, active or failed, plus the completed and cancelled jobs the maintenance pass counts as it walks the queue. Between maintenance passes, the total stays current because each monitor pass adds the jobs that finished since. A job completed in a transaction that commits more than 10 seconds after it began can be left out until the next maintenance pass. `deleteJob()` and `resume()` immediately subtract the completed and cancelled jobs a pass has already counted. When they're passed a `db`, the next maintenance pass corrects the total instead. The other jobs they move show at the next monitor pass. A delete or `resume()` that runs while a monitor or maintenance pass is counting the queue can leave the total off by the jobs it moved until the next maintenance pass. Queued jobs deleted just before a maintenance pass can count again until the next monitor pass. Until a queue's first maintenance pass after upgrading to 12.38, `totalCount` holds the count from before the upgrade minus the jobs deleted since, or the number of live jobs if that's higher.

**Monitor pass fields**

These fields hold what a monitor pass counted for the queue. Three deltas count the jobs created, completed and failed in the window since the previous pass. Other fields record how long the jobs that finished in that window waited and ran. pg-boss records these fields only when [`persistQueueStats`](./constructor.md#persistqueuestats) is enabled on the instances that run monitoring. `getQueueStats()` returns these fields as `null` when `persistQueueStats` is disabled on the calling instance, and on snapshots captured before pg-boss 12.35 (the deltas) or 12.36 (the rest). `getQueues()` and `getQueue()` return the latest pass that counted. Until a pass has counted, the three deltas are `0` and the rest are `null`.

Subtracting two snapshots' counts doesn't give a delta. The change in `failedCount`, for example, differs from `failedDelta` because `failedCount` also falls as retention deletes failed jobs.

* `createdDelta`: jobs created
* `completedDelta`: jobs completed
* `failedDelta`: jobs that failed terminally (a job that will be retried isn't counted, because it hasn't finished)
* `deltaSeconds`: how many seconds the deltas cover. Because monitor passes aren't evenly spaced (a deferred or missed pass covers several intervals), compute a rate as `completedDelta / deltaSeconds * 60` instead of dividing by the bucket width. `null` on the first monitor pass that records a queue's deltas, and wherever the deltas are `null`. When a queue goes more than two hours (or two monitor intervals, if that's longer) without its deltas being recorded, its next window starts fresh. No single snapshot reports the whole gap.
* `deltaOn`: when the interval the deltas cover ends, 10 seconds behind `capturedOn`.
* `waitBins`: how long each job that finished in the deltas' window waited, from when it could first start (the later of when it was created and its `startAfter`) to when a worker started it, as a histogram (see **Wait and run histograms** below). A deferred job, a retry sitting out its backoff, a flow job waiting on its parents, or a cancelled or failed job before `resume()` or `retry()` brings it back isn't counted as waiting. The histogram can hold fewer jobs than `completedDelta + failedDelta` but not more, because a job that failed without ever starting has no wait.
* `runBins`: how long the same jobs ran, from start to finish, in the same bins.
* `readyOldestSeconds`: how long the oldest ready job had waited when the pass ran, leaving out deferred and blocked jobs. `0` when no ready job was waiting. Because `waitBins` counts a wait only once its job finishes, a queue whose workers have stopped records no waits at all. `readyOldestSeconds` is the figure that keeps rising.

The deltas are eventually consistent. A job lands in a delta by the time pg-boss stamped on it, which is the start of the transaction that created or finished it. The job's row becomes visible only when the transaction commits. So each window ends 10 seconds behind the pass. A transaction that commits within 10 seconds of starting is counted in the first pass after its stamp is 10 seconds old. Work done inside a longer transaction, such as a [transactional worker](./workers.md#work-name-options-handler) whose handler runs longer than that, commits after its window was recorded. A later pass then adds it to the snapshot its stamp belongs to, as long as it commits within an hour of starting (or within the queue's `deleteAfterSeconds` or `retentionSeconds`, if either is shorter). So a snapshot from the last hour can still rise after it has been returned. It doesn't fall. The histograms leave out a job that finishes inside a transaction longer than 10 seconds, even though the deltas take it in afterwards.

**Wait and run histograms**

`waitBins` and `runBins` are histograms: 48 bins, each counting the jobs whose time fell in its range. The bins are spaced logarithmically, each about 1.4 times as wide as the bin before. They cover everything from under 10 ms to about 23 hours with the same relative precision for fast and slow jobs. To read percentiles from them, use [`getQueueStats()`](#getqueuestats-name-options)'s `percentiles` option, or [`addBins()`](./utils.md#addbins-a-b) and [`percentile()`](./utils.md#percentile-bins-p) for a single percentile over a whole window or across several queues.

In `queue_stats` the histograms are stored as the `int[]` columns `wait_bins` and `run_bins`. Because a bin no job landed in holds `NULL`, coalesce the bins when adding them up in SQL.

**Other fields**

* `singletonsActive`, **deprecated**: the `singletonKey` of each active job in a `singleton` or `stately` queue, as of the last monitor pass; `null` when there are none. Since 12.37.1 it's informational only, because `fetch()` checks a key's active job directly instead of reading this list. It will be removed in the next major.
* `paused`: whether [`pauseQueue()`](#pausequeue-name) paused the queue
* `pausedOn`: when it was paused, or `null` while it runs
* `table`: the table the queue's jobs are stored in, `job_common` unless the queue is partitioned
* `createdOn`: when the queue was created
* `updatedOn`: when [`updateQueue()`](#updatequeue-name-options) last changed the queue, or the same as `createdOn` if the queue hasn't been updated

### `getQueue(name)`

Returns a queue by name, with the same fields as [`getQueues()`](#getqueues-names-options), or `null` if it doesn't exist.

```js
const queue = await boss.getQueue('email-send')

if (!queue) {
  await boss.createQueue('email-send')
}
```

### `getQueueStats(name, options)`

Returns an array of queue-depth snapshots, most recent first. Each holds the queue's counts and monitor pass fields, described under [`getQueues()`](#getqueues-names-options). Each also holds `capturedOn`, which is when the snapshot was captured, or the start of its bucket when downsampled.

```js
interface QueueStats {
  name: string;
  queuedCount: number;
  deferredCount: number;
  readyCount: number;
  activeCount: number;
  failedCount: number;
  totalCount: number;
  createdDelta: number | null;
  completedDelta: number | null;
  failedDelta: number | null;
  deltaSeconds: number | null;
  deltaOn: Date | null;
  waitBins: number[] | null;
  runBins: number[] | null;
  readyOldestSeconds: number | null;
  percentiles?: { p: number, waitSeconds: number | null, runSeconds: number | null }[];
  capturedOn: Date;
}
```

The result depends on whether stats are persisted:

* When [`persistQueueStats`](./constructor.md#persistqueuestats) is enabled, `getQueueStats()` returns the recorded time series, filtered and downsampled by the options below.
* When `persistQueueStats` is disabled it returns a single datapoint as a one-element array. By default pg-boss reads it from the cached counts in the queue table (refreshed every `monitorIntervalSeconds`). The value can be up to one monitor interval stale.

**Options**

* **from**, Date

  Only snapshots captured at or after this time. Applies only with `persistQueueStats` enabled.

* **to**, Date

  Only snapshots captured at or before this time. Applies only with `persistQueueStats` enabled.

* **limit**, int, default 1000

  The most snapshots to return, from 1 to 100000, or the most buckets when downsampling. Applies only with `persistQueueStats` enabled.

* **force**, boolean, default false

  With `persistQueueStats` disabled, counts directly from the job table and updates the values in the queue table instead of reading the cache. Repeated calls with `force` don't always count again, because the count still runs at most once a minute.

**Downsampling options**

Over a wide window the raw series can be far larger than `limit`. The newest `limit` rows then show only the most recent slice. To sample the whole window evenly, downsample it into time buckets. Downsampling applies only with `persistQueueStats` enabled.

* **bucketSeconds**, int

  Groups snapshots into fixed-width buckets this many seconds wide and returns one aggregated snapshot per bucket. Because bucket boundaries align to the Unix epoch, they're stable across calls.

* **maxDataPoints**, int

  Picks a bucket width so the series fits in roughly this many points, such as a chart's pixel width. The window runs from `from` to `to` when you pass them, and otherwise from the data's own earliest timestamp to its latest. An explicit range gives stable buckets even with sparse data. Ignored when `bucketSeconds` is set, because the explicit width wins.

* **aggregate**, `'max'` | `'min'` | `'avg'`, default `'max'`

  How each count is combined within a bucket. `'max'` gives the peak depth (best for backlog alerting), `'min'` the trough, and `'avg'` the rounded mean. Applies only when `bucketSeconds` or `maxDataPoints` is set.

`aggregate` applies to the counts only. The deltas, `deltaSeconds`, `waitBins` and `runBins` are summed within a bucket, and `readyOldestSeconds` is the largest in it. Bucketing counts by `capturedOn` and deltas by `deltaOn` lines the two up with no shifting on your side. As a result, the newest bucket's deltas are `null` until the monitor pass that covers it has run. Every bucket returned has real counts, because deltas whose bucket holds no snapshot are folded into the bucket of the newest snapshot before it.

Because `limit` still caps the number of buckets returned, size the bucket to stay within it. The covering index on `queue_stats` and daily partition pruning keep these aggregates fast with no extra setup.

**Percentile options**

Percentiles are read from the [wait and run histograms](#getqueues-names-options) described under `getQueues()`.

* **percentiles**, array of numbers

  The percentiles to read from each snapshot's histograms, as percents from 1 to 100, such as `[50, 95, 99.9]`. Each snapshot gets a `percentiles` list with one entry per distinct value, in the order asked, and each entry has `p`, `waitSeconds` and `runSeconds`. The values are percentiles of that snapshot, or of that bucket when downsampled.

Histograms add up, but percentiles don't. Averaging the p95 of several snapshots doesn't give their p95. With `bucketSeconds` or `maxDataPoints`, each bucket's histograms are already added up before its percentiles are read. For a single percentile over a whole window, or across several queues, add their histograms with [`addBins()`](./utils.md#addbins-a-b) and read it with [`percentile()`](./utils.md#percentile-bins-p).

```js
// current queue depth (single snapshot when persistQueueStats is disabled)
const [stats] = await boss.getQueueStats('email-send')
console.log(`${stats.readyCount} jobs ready, ${stats.activeCount} active`)

// with persistQueueStats enabled: last 24 hours, downsampled for a 300px-wide chart
const series = await boss.getQueueStats('email-send', {
  from: new Date(Date.now() - 24 * 60 * 60 * 1000),
  to: new Date(),
  maxDataPoints: 300,
  aggregate: 'max',
  percentiles: [50, 95] // p50 and p95 wait and run time per bucket
})
// [
//   {
//     name: 'email-send',
//     deferredCount: 0,
//     queuedCount: 0,
//     readyCount: 0,
//     activeCount: 9,
//     failedCount: 0,
//     totalCount: 21148,
//     completedDelta: 179,
//     failedDelta: 0,
//     createdDelta: 178,
//     deltaSeconds: 180,
//     deltaOn: 2026-10-01T19:53:01.805Z,
//     waitBins: [5, 1, 1, 5, 2, 9, 8, 12, 14, 20, 20, 33, 45, 4, 0, … 48 counts],
//     runBins: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 14, 35, 43, 40, 47, 0, … 48 counts],
//     readyOldestSeconds: 0,
//     capturedOn: 2026-10-01T19:50:24.000Z,
//     percentiles: [
//       { p: 50, waitSeconds: 0.281, runSeconds: 1.254 },
//       { p: 95, waitSeconds: 0.616, runSeconds: 2.397 }
//     ]
//   },
//   … one per bucket
// ]
```

### `getBlockedKeys(name, options)`

Returns the `singletonKey` values blocked by failed jobs, as a sorted array. It's available only for queues with the `key_strict_fifo` policy. `options.limit` sets the most it returns, from 1 to 100,000, and defaults to 1000. Pass the last key as `options.after` to read the next page.

```js
const blockedKeys = await boss.getBlockedKeys('my-queue')
// ['order-123', 'order-456']
```

Use it to monitor and alert on queues stalled by failed jobs. To unblock processing, delete the failed jobs or retry them.
