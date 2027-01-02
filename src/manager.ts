import assert, { notStrictEqual } from 'node:assert'
import { randomUUID } from 'node:crypto'
import EventEmitter from 'node:events'
import { serializeError as stringify } from 'serialize-error'
import * as Attorney from './attorney.ts'
import { untracked } from './activity.ts'
import type Db from './db.ts'
import { TRANSACTION_ROLLBACK_TIMEOUT_MS } from './db.ts'
import type Navigator from './navigator.ts'
import type Notifier from './notifier.ts'
import * as plans from './plans.ts'
import { percentile } from './latency.ts'
import type Timekeeper from './timekeeper.ts'
import * as timekeeper from './timekeeper.ts'
import { delay, isConnectionError, resolveWithinSeconds, toJsonText, toStorableJson } from './tools.ts'
import * as types from './types.ts'
import Worker from './worker.ts'
import { JobSpy, type JobSpyInterface } from './spy.ts'
import { emitWarning, persistWarning, WARNING_TYPES } from './warning.ts'
import Telemetry, { type TraceCarrier } from './telemetry.ts'

// The waits before each retry of a worker's complete() or fail() that lost its connection or a deadlock.
const SETTLE_RETRY_DELAYS_MS = [250, 1000]

const INTERNAL_QUEUES = Object.values(timekeeper.QUEUES).reduce<Record<string, string | undefined>>((acc, i) => ({ ...acc, [i]: i }), {})

// postgres: current transaction is aborted, commands ignored until end of transaction block
const TRANSACTION_ABORTED = '25P02'

// Bun.SQL reports the SQLSTATE in errno, and its own code in code.
function isDeadlock (err: any): boolean {
  return err?.code === plans.PG_ERROR.deadlockDetected || err?.errno === plans.PG_ERROR.deadlockDetected
}

function isUniqueViolation (err: any): boolean {
  return err?.code === plans.PG_ERROR.uniqueViolation || err?.errno === plans.PG_ERROR.uniqueViolation
}

// serialization_failure, which CockroachDB raises for a transaction it has to restart.
const SERIALIZATION_FAILURE = '40001'
const UPSERT_ATTEMPTS = 3

const QUEUE_NOT_FOUND = 'PGBOSS_QUEUE_NOT_FOUND'

// retry_count is always non-negative. This sentinel never matches a row in SQL.
const CONFLICTING_ATTEMPT = -1

// How long deleteQueue() keeps trying for the locks a queue with its own table needs: 25 ms doubling
// to 400 ms between tries, about 3 seconds in all.
const DELETE_QUEUE_ATTEMPTS = 12
const DELETE_QUEUE_MAX_DELAY_MS = 400

// pg's own default when the pool size is not configured. Used to tell a transactional worker how
// much room it actually has, since each handler in flight holds a connection of its own.
const DEFAULT_POOL_MAX = 10

// A where key the method doesn't read would widen the result to the whole queue, which a caller
// deleting or redriving the found jobs wouldn't notice. Unknown keys throw instead.
const FIND_JOBS_WHERE_FIELDS: string[] = ['id', 'singletonKey', 'data', 'state'] satisfies Array<keyof types.FindJobsWhere>
const FIND_JOBS_TOP_LEVEL_FILTERS = ['id', 'key', 'data', 'queued'] as const

function overrunMessage (name: string, expireInSeconds: number) {
  return `a handler on queue ${name} is still running after exceeding ${expireInSeconds}s. Its jobs were failed and their signals aborted, and this worker fetches nothing until it returns. Stop the handler on job.signal.`
}

const TRANSACTIONAL_HEARTBEAT_UNSUPPORTED = 'this backend cannot run a transactional worker on a queue with heartbeatSeconds: the heartbeat refreshes the claimed row from a pooled connection, which the handler transaction is then refused a write to. Drop heartbeatSeconds and let expireInSeconds bound the job, or drop transactional and settle it with complete({ db })'

const TRANSACTIONAL_LONG_EXPIRATION = 'transactional jobs with expiration above 24 hours require transactionTimeoutSeconds'

// The same refusal from inside a batch, where the queue passed work()'s check and the heartbeat
// arrived afterwards: on the job itself (heartbeatSeconds on send()), or on the queue, through
// updateQueue() or through a createQueue() that work() ran ahead of. Pointing at the queue's
// configuration there would send the user to a setting that is not the one they need to drop.
const TRANSACTIONAL_HEARTBEAT_ON_BATCH = 'this backend cannot run a transactional handler over a job with heartbeatSeconds: the heartbeat refreshes the claimed row from a pooled connection, which the handler transaction is then refused a write to. The queue carried no heartbeat when this worker registered, so it came from the job (heartbeatSeconds on send()) or from the queue after registration. Drop it there and let expireInSeconds bound the job, or drop transactional and settle it with complete({ db })'

// Candidates for bounding a transactional handler's transaction from the database side, best
// first. transaction_timeout covers the whole transaction; idle_in_transaction_session_timeout only
// covers the gaps between statements, which still catches a handler that stops issuing them.
// statement_timeout is deliberately absent: it bounds one statement, and leaves the next one with
// 25P02, which would have the aborted-transaction message blame the handler for a SQL error it
// never swallowed.
const TRANSACTION_TIMEOUT_GUCS = ['transaction_timeout', 'idle_in_transaction_session_timeout'] as const

// current_setting(name, true) answers NULL for a parameter the server does not recognise, on every
// backend pg-boss supports, so which of the two is available takes one statement and no version
// parsing. transaction_timeout arrived in PostgreSQL 17 and exists on CockroachDB; asking for it on
// 13-16 any other way is a hard error.
const TRANSACTION_TIMEOUT_PROBE = `SELECT ${TRANSACTION_TIMEOUT_GUCS.map(name => `current_setting('${name}', true) AS ${name}`).join(', ')}`

// The tighter of pg-boss's bound ($2, milliseconds) and the one the connection already carries for
// GUC $1. A role, a managed provider or a pooler that sets idle_in_transaction_session_timeout means
// it, and the transactions this runs on are the longest ones pg-boss opens, so overwriting it is
// exactly the wrong place to do so. pg_settings reports both GUCs unitless in milliseconds on every
// backend that has them, which current_setting does not, so the comparison needs no parsing and no
// second round trip. LEAST ignores nulls, which covers both cases where there is nothing to be
// tighter than: 0 is how either GUC spells "no bound" (NULLIF turns it into one of them), and a
// backend that recognises the parameter without listing it in pg_settings is the other. Read per
// transaction rather than cached, since the value belongs to the connection and not to the process.
const TRANSACTION_TIMEOUT_TIGHTEST = 'LEAST($2::bigint, NULLIF((SELECT s.setting::bigint FROM pg_settings s WHERE s.name = $1), 0))'

// Applies the bound. This is the first statement of the handler's transaction, so it must not be
// the first place a statement can fail: the read half is rehearsed by the probe below, on the
// pooled connection, and only set_config is new here. Sharing the expression is what keeps the two
// from drifting apart.
const TRANSACTION_TIMEOUT_APPLY = `SELECT set_config($1, ${TRANSACTION_TIMEOUT_TIGHTEST}::text, true)`

// The read half of the apply, run once by the probe with a bound of 0 so it can set nothing. A
// backend or a db adapter that answers current_setting but has no pg_settings view fails here,
// where failing costs the bound, rather than inside the transaction, where it would cost the batch.
// set_config is left out on purpose: a custom adapter's executeSql may sit inside the caller's own
// open transaction, and a rehearsal must not be able to change anything there.
const TRANSACTION_TIMEOUT_REHEARSE = `SELECT ${TRANSACTION_TIMEOUT_TIGHTEST}`

// How long a refused probe is remembered before the next transactional batch asks again. The bound
// is a backstop, so the retry has to stay; a backend that will never answer does not need to be
// asked on every batch for the life of the process either.
const TRANSACTION_TIMEOUT_PROBE_COOLDOWN_MS = 60_000

// Transaction-local GUC holding ids settled by a transactional handler on its own transaction.
// PostgreSQL reverts set_config(..., true) on ROLLBACK TO SAVEPOINT, including savepoints issued
// outside tx.executeSql. Each entry carries a per-batch token prefix. An outer transaction
// sharing the GUC cannot collide with this batch or lose its own ids.
const HANDLER_SETTLED_GUC = 'pgboss.handler_settled'
const HANDLER_SETTLED_APPEND = "SELECT set_config($1, concat_ws(',', NULLIF(current_setting($1, true), ''), $2::text), true)"
const HANDLER_SETTLED_READ = 'SELECT current_setting($1, true) AS value'

// How long a queue's handler_overrun tally runs before it is written to the warning table, and how
// many job ids a row samples.
const HANDLER_OVERRUN_WINDOW_MS = 60 * 60 * 1000
const HANDLER_OVERRUN_SAMPLE_JOBS = 10

interface OverrunTally {
  since: number
  count: number
  expireInSeconds: number
  jobs: string[]
  timer: types.ClockTimer
}

// One drain() call. `name` is the queue it drains, or null for every queue with a worker. closedAt
// is the batch sequence number at the moment it stopped waiting, so a batch that started after that
// is not counted.
interface DrainRun {
  name: string | null
  processed: number
  failed: number
  timedOut: boolean
  closedAt: number | null
  close: (timedOut: boolean) => void
}

// What #processJobs reports back past its return value: a wait for a handler that outran its timeout,
// and how many jobs of the batch were failed.
interface BatchOutcome {
  wait?: () => Promise<void>
  failed?: number
}

// CockroachDB returns integer columns (INT8) as strings; these aliased metadata
// fields must be coerced back to numbers when backend === 'cockroachdb'.
const NUMERIC_METADATA_FIELDS = [
  'priority',
  'retryLimit',
  'retryCount',
  'retryDelay',
  'retryDelayMax',
  'expireInSeconds',
  'heartbeatSeconds',
  'deleteAfterSeconds',
  'pendingDependencies',
  'sourceRetryCount'
] as const

// Queue rows (plans.getQueues) return these integer columns as strings on CockroachDB too.
const NUMERIC_QUEUE_FIELDS = [
  'blockedCount',
  'retryLimit',
  'retryDelay',
  'retryDelayMax',
  'expireInSeconds',
  'retentionSeconds',
  'deleteAfterSeconds',
  'heartbeatSeconds',
  'deferredCount',
  'warningQueueSize',
  'queuedCount',
  'readyCount',
  'activeCount',
  'failedCount',
  'totalCount',
  'createdDelta',
  'completedDelta',
  'failedDelta',
  'deltaSeconds',
  'readyOldestSeconds'
] as const

// The gauges shared by live stats and recorded snapshots (the QueueStats shape).
const STATS_COUNT_FIELDS = [
  'deferredCount',
  'queuedCount',
  'readyCount',
  'activeCount',
  'failedCount',
  'totalCount'
] as const

// A snapshot's histogram, LATENCY_SLOTS counts from a recorded pass or added up over a bucket, with
// the slots stored as null (no job landed there) handed out as 0. Null when no pass counted it; all
// zeros when one did and nothing finished. CockroachDB hands integers over as strings.
function toBins (bins: unknown): number[] | null {
  return Array.isArray(bins) ? bins.map(n => (n == null ? 0 : Number(n))) : null
}

// The throughput counters and the seconds they cover. Only recorded snapshots carry them; see
// getQueueStats.
const STATS_DELTA_FIELDS = [
  'completedDelta',
  'failedDelta',
  'createdDelta',
  'deltaSeconds'
] as const

// Stale-cache budget for getQueueStats when persistQueueStats is off. A queue-table cache older than
// this means monitoring isn't keeping it current (e.g. supervise was enabled once but isn't now), so
// the counts are recomputed and re-cached instead of returned. Defaults to one hour, raised to the
// configured monitor/supervise interval when that's larger (both capped at MAX_EXPIRATION_HOURS).
const QUEUE_STATS_CACHE_TTL_SECONDS = 60 * 60

// Tighter budget applied when getQueueStats is called with { force: true }: recompute for a fresh
// reading, but still reuse anything computed within the last minute so back-to-back forced calls
// don't each re-run the job-table aggregate.
const QUEUE_STATS_FORCE_TTL_SECONDS = 60

const events = {
  error: 'error',
  warning: 'warning',
  wip: 'wip'
}

// The fetch options that were performance escapes from the fetch's sort. The index is now ordered to
// match the fetch, so they escape nothing, `priority: false` is the only remaining shape that
// still full-sorts, making it slower than the default it was meant to beat. Accepted and ignored
// for now; removed in the next major.
const DEPRECATED_FETCH_OPTIONS = ['priority', 'orderByCreatedOn'] as const

// Shared code for both options, so --no-deprecation and friends can be scoped to this one change.
const DEPRECATED_FETCH_OPTIONS_CODE = 'PGBOSS_DEP_FETCH_SORT'

// Standard translation of low-level Postgres errors raised by job-creation SQL
// into actionable pg-boss errors. Centralized so any write path can reuse it.
// Always throws; rethrows untranslated errors unchanged.
function rethrowWriteError (err: any): never {
  // the in-SQL insert guard raises division_by_zero when ON CONFLICT skipped a job
  if (err?.code === plans.PG_ERROR.divisionByZero) {
    throw new Error('one or more jobs could not be created. This usually means a job id was duplicated, collided with an existing job, or was rejected by a queue policy (short, singleton, stately, or exclusive).', { cause: err })
  }

  throw err
}

// The foreign key a job insert broke, from the error's constraint field where the driver reports one
// and from the message otherwise, and the key value it could not find. Bun.SQL carries the SQLSTATE
// in errno.
function brokenForeignKey (err: any): { constraint?: string, value?: string } | undefined {
  if (err?.code !== plans.PG_ERROR.foreignKeyViolation && err?.errno !== plans.PG_ERROR.foreignKeyViolation) return

  const constraint = err.constraint ?? err.constraint_name ?? /foreign key constraint "(\w+)"/.exec(err.message)?.[1]
  const value = /\)=\('?(.*?)'?\) is not present/.exec(err.detail ?? err.message)?.[1]

  return { constraint, value }
}

interface LocalGroups {
  config: types.GroupConcurrencyConfig
  maxLimit: number
  active: ReadonlyMap<string, number> | undefined
}

// A job over its own tier's limit must not be claimed. Handing it back returns it to the head of
// the queue, where it blocks the groups behind it.
function localGroupTiers (config: types.GroupConcurrencyConfig | undefined, active: ReadonlyMap<string, number> | undefined): plans.FetchJobOptions['localGroupTiers'] {
  if (!config?.tiers || !active?.size) return undefined
  return { default: config.default, tiers: config.tiers, active: Object.fromEntries(active) }
}

// The group fetch statements return their status columns on every row, and one row with no job
// when they claim nothing. This drops that row and the status columns.
function withoutStatusColumns (rows: any[], columns: string[]): any[] {
  return rows.filter(row => row.id != null).map(row => {
    for (const column of columns) delete row[column]
    return row
  })
}

// A fetch with a group option reads at most this many waiting jobs, or 4 batches, in its first step.
const GROUP_FETCH_MIN_WINDOW = 500
// A group hop stops once this many visited groups can take a job.
const GROUP_FETCH_MAX_GROUPS = 50
// The most waiting groups one group hop visits, skipped ones included.
const GROUP_FETCH_MAX_VISITS = 500
// How often, per queue in this process, a short group fetch runs the full scan in place of the hop.
// A full scan that claims an ungrouped job runs again on the next short fetch.
const GROUP_FETCH_FULL_SCAN_MS = 60_000

// The full-scan timer is kept per queue and per option set that changes which jobs a scan can reach.
// A worker with its own priority range then runs its own scans, and another worker's scan on the
// same queue doesn't reset its timer.
function fullScanKey ({ name, minPriority, maxPriority, ignoreStartAfter }: plans.FetchJobOptions): string {
  return [name, minPriority ?? '', maxPriority ?? '', ignoreStartAfter ? 1 : 0].join('|')
}

class Manager extends EventEmitter implements types.EventsMixin {
  events = events
  // Warn once per option per instance, not once per fetch.
  #warnedFetchOptions = new Set<string>()
  // The last group the group hop visited on each queue, and when a group fetch on it last ran the full scan.
  #groupHopCursors = new Map<string, string>()
  #groupFullScanAt = new Map<string, number>()
  db: (types.IDatabase & { _pgbdb?: false }) | Db
  config: types.ResolvedConstructorOptions
  wipTs: number
  workers: Map<string, Worker>
  #pendingRegistrations = new Set<symbol>()
  stopped: boolean | undefined
  queueCacheInterval: types.ClockTimer | undefined
  wipInterval: types.ClockTimer | undefined
  timekeeper: Timekeeper | undefined
  notifier: Notifier | undefined
  navigator: Navigator | undefined
  queues: Record<string, types.QueueResult> | null
  pendingOffWorkCleanups: Set<Promise<any>>
  #spies: Map<string, JobSpy>
  // Job ids are unique within a queue. Each transaction tracks the retryCount of each claim
  // and a token for its entries in HANDLER_SETTLED_GUC. The weak keys let the batch go with the transaction.
  #handlerClaims: WeakMap<types.IDatabase, { name: string, attempts: Map<string, number>, token: string, hasManualSettle: boolean }>
  // Which GUC this server bounds a transaction with, resolved on the first transactional batch and
  // kept for the life of the process. Resolving to null means neither is recognised, or the probe
  // itself failed; a failed probe clears the memo and sets the instant before which no batch asks
  // again.
  #transactionTimeoutGuc: Promise<string | null> | null
  #transactionTimeoutProbeRetryAt: number
  #transactionTimeoutProbeCooldownMs: number
  // One warning per process for a probe the server will not answer. A backend or adapter that
  // cannot answer it today will not answer it tomorrow, so there is no episode to report twice.
  #warnedTransactionTimeoutProbe: boolean
  #localGroupActive: Map<string, Map<string, number>>
  #localGroupConfig: Map<string, types.GroupConcurrencyConfig>
  #localGroupMaxLimit: Map<string, number>
  #instanceId: string
  // handler_overrun is emitted per batch but written to the warning table per queue per window, so
  // a handler that overruns on every job does not write a row per batch. See #recordOverrun.
  #overruns: Map<string, OverrunTally>
  #overrunWindowMs: number
  #overrunWrites: Set<Promise<void>>
  #telemetry: Telemetry
  // The trace context each fetched job was sent with, kept off the job object handed to the handler.
  #traceContexts: WeakMap<object, TraceCarrier>
  // drain() bookkeeping. The epoch moves when a drain starts and after every batch handled while one
  // runs, and a worker counts as idle only once a fetch it began in the current epoch came back
  // empty. See drain().
  #drains: Set<DrainRun>
  #drainEpoch: number
  #drainIdle: Map<string, number>
  #batchSeq: number

  constructor (db: types.IDatabase, config: types.ResolvedConstructorOptions, instanceId: string = randomUUID()) {
    super()

    this.config = config
    this.db = db
    this.wipTs = config.clock.now()
    this.workers = new Map()
    this.queues = {}
    this.pendingOffWorkCleanups = new Set()
    this.#spies = new Map()
    this.#handlerClaims = new WeakMap()
    this.#transactionTimeoutGuc = null
    this.#transactionTimeoutProbeRetryAt = 0
    this.#transactionTimeoutProbeCooldownMs = config.__test__transactionTimeoutProbeCooldownMs ?? TRANSACTION_TIMEOUT_PROBE_COOLDOWN_MS
    this.#warnedTransactionTimeoutProbe = false
    this.#localGroupActive = new Map()
    this.#localGroupConfig = new Map()
    this.#localGroupMaxLimit = new Map()
    this.#instanceId = instanceId
    this.#overruns = new Map()
    this.#overrunWindowMs = config.__test__handlerOverrunWindowMs ?? HANDLER_OVERRUN_WINDOW_MS
    this.#overrunWrites = new Set()
    this.#telemetry = new Telemetry(config.openTelemetry, config.schema, () => this.queues)
    this.#traceContexts = new WeakMap()
    this.#drains = new Set()
    this.#drainEpoch = 0
    this.#drainIdle = new Map()
    this.#batchSeq = 0
  }

  // The id getInstances() reports, for the warnings other components write about this instance.
  get instanceId (): string {
    return this.#instanceId
  }

  getSpy<T = object> (name: string): JobSpyInterface<T> {
    if (!this.config.__test__enableSpies) {
      throw new Error('Spy is not enabled. Set __test__enableSpies: true in constructor options to use spies.')
    }
    let spy = this.#spies.get(name)
    if (!spy) {
      spy = new JobSpy()
      this.#spies.set(name, spy)
    }
    return spy as unknown as JobSpyInterface<T>
  }

  clearSpies (): void {
    for (const spy of this.#spies.values()) {
      spy.clear()
    }
    this.#spies.clear()
  }

  #getLocalGroupLimit (queueName: string, groupTier?: string | null): number {
    const config = this.#localGroupConfig.get(queueName)
    if (!config) return Infinity
    if (groupTier && config.tiers && groupTier in config.tiers) {
      return config.tiers[groupTier]
    }
    return config.default
  }

  #getGroupsAtLocalCapacity (queueName: string): string[] {
    const config = this.#localGroupConfig.get(queueName)
    if (!config) return []

    const queueGroups = this.#localGroupActive.get(queueName)
    if (!queueGroups) return []

    // Only exclude a group from fetching when it has no remaining capacity for
    // any tier. Using config.default alone would exclude groups that still have
    // room for higher tier jobs. Those jobs never reach the per tier check in
    // #trackLocalGroupStart because ignoreGroups filters them out of the fetch
    // query before that point. maxLimit is precomputed once at setup time so
    // Object.values is not called on every fetch cycle.
    const maxLimit = this.#localGroupMaxLimit.get(queueName) ?? config.default

    const atCapacity: string[] = []
    for (const [groupId, activeCount] of queueGroups.entries()) {
      if (activeCount >= maxLimit) {
        atCapacity.push(groupId)
      }
    }
    return atCapacity
  }

  #incrementLocalGroupCount (queueName: string, groupId: string): void {
    let queueGroups = this.#localGroupActive.get(queueName)
    if (!queueGroups) {
      queueGroups = new Map()
      this.#localGroupActive.set(queueName, queueGroups)
    }
    const current = queueGroups.get(groupId) || 0
    queueGroups.set(groupId, current + 1)
  }

  #decrementLocalGroupCount (queueName: string, groupId: string): void {
    const queueGroups = this.#localGroupActive.get(queueName)
    if (!queueGroups) return
    const current = queueGroups.get(groupId) || 0
    if (current <= 1) {
      queueGroups.delete(groupId)
      if (queueGroups.size === 0) this.#localGroupActive.delete(queueName)
    } else {
      queueGroups.set(groupId, current - 1)
    }
  }

  #trackJobsActive<T> (name: string, jobs: types.Job<T>[]): void {
    const spy = this.config.__test__enableSpies ? this.#spies.get(name) : undefined
    if (spy) {
      for (const job of jobs) {
        spy.addJob(job.id, name, job.data as object, 'active')
      }
    }
  }

  async #trackJobsCompleted<T> (name: string, jobs: types.Job<T>[], result: unknown, affected: number): Promise<void> {
    const spy = this.config.__test__enableSpies ? this.#spies.get(name) : undefined
    if (!spy) return

    // Fast path: complete() transitioned every job (it only touches jobs still in the
    // active state), so the handler's return value is the output for each one.
    if (affected === jobs.length) {
      const output = jobs.length === 1 ? result as object : undefined
      for (const job of jobs) {
        spy.addJob(job.id, name, job.data as object, 'completed', output)
      }
      return
    }

    // Otherwise the handler transitioned one or more jobs itself before returning (e.g. a
    // validation failure routed through boss.fail()), making complete() a no-op for those.
    // Reflect each job's real persisted state rather than assuming completion.
    for (const job of jobs) {
      const persisted = await this.getJobById<object>(name, job.id)
      const state = persisted?.state
      if (state === 'completed' || state === 'failed' || state === 'active' || state === 'created') {
        spy.addJob(job.id, name, job.data as object, state, persisted?.output)
      } else if (!persisted) {
        // The handler deleted the job itself (e.g. boss.deleteJob in the handler), so there is
        // no persisted row to inspect. The handler still returned normally, so from the spy's
        // perspective the work succeeded, record 'completed', matching the behavior before
        // manual-failure tracking was added.
        spy.addJob(job.id, name, job.data as object, 'completed', undefined)
      }
      // 'retry' / 'cancelled' have no spy-state equivalent, so they are intentionally skipped
    }
  }

  async #trackJobsFailed<T> (name: string, jobs: types.Job<T>[], err?: Error): Promise<void> {
    const spy = this.config.__test__enableSpies ? this.#spies.get(name) : undefined
    if (!spy) return

    // A handler throw routes through fail(), but fail() only lands the job in the terminal
    // 'failed' state once its retries are exhausted (retry_count >= retry_limit). While retries
    // remain the job goes back to 'retry' and will run again, so recording 'failed' here would be
    // wrong. The spy would report a permanent failure for a job that may yet succeed on retry,
    // and (if the retry does succeed) it would hold contradictory 'failed' + 'completed' entries.
    // Read the real persisted state and only record 'failed' when the job actually failed for good.
    // The eventual outcome of a retried job (success, or terminal failure when retries run out)
    // is recorded by whichever attempt produces it. Mirrors the slow path in #trackJobsCompleted.
    for (const job of jobs) {
      const persisted = await this.getJobById<object>(name, job.id)
      if (persisted?.state === 'failed') {
        spy.addJob(job.id, name, job.data as object, 'failed', persisted.output ?? (err && { message: err.message, stack: err.stack }))
      }
      // 'retry' / 'created' (retries remaining) have no terminal spy state, so they are skipped.
    }
  }

  #trackJobsCompletedWithOutputs<T> (name: string, completed: { job: types.Job<T>, output: unknown }[]): void {
    const spy = this.config.__test__enableSpies ? this.#spies.get(name) : undefined
    if (!spy) return
    for (const { job, output } of completed) {
      spy.addJob(job.id, name, job.data as object, 'completed', output as object)
    }
  }

  // Runs a worker's complete() or fail() again when the connection it ran on went away, or when
  // Postgres chose the statement as a deadlock victim. A retry checks out a connection the same way
  // the first run did. Each one is fenced to the fetched attempt. A retry after a statement that
  // landed before the drop therefore settles nothing, and a deadlock victim landed nothing. Any
  // other error, or the last retry's, is thrown.
  async #settleRetrying<R> (settle: () => Promise<R>): Promise<R> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await settle()
      } catch (err) {
        if (attempt >= SETTLE_RETRY_DELAYS_MS.length || !(isConnectionError(err) || isDeadlock(err))) throw err

        await delay(SETTLE_RETRY_DELAYS_MS[attempt])
      }
    }
  }

  // Per-job settlement for `perJobResults` batch handlers. The handler resolves with a JobResult[]
  // describing each job's outcome; we settle completed and failed jobs individually, each with its
  // own output. All completed jobs are settled in a single statement and all failed jobs in another
  // (each output carried per-id via a JSON recordset), so batch size never drives the statement
  // count. Any batch job the handler omits (or returns with an invalid shape) is failed with a
  // descriptive error so it retries / dead-letters per queue config.
  // Resolves with the jobs it failed, and the error when the whole batch was failed with one.
  async #settlePerJob<T> (name: string, jobs: types.Job<T>[], result: unknown, outcome: BatchOutcome): Promise<{ failed: types.Job<T>[], error?: Error }> {
    if (!Array.isArray(result)) {
      // The handler opted into perJobResults but did not return an array: a contract violation.
      // Fail the whole batch so the mistake surfaces and the jobs are retried.
      const error = new Error('perJobResults handler must resolve with an array of job results')
      outcome.failed = jobs.length
      await this.#settleRetrying(() => this.fail(name, jobs, error))
      return { failed: jobs, error }
    }

    // Index the handler's dispositions by job id, keeping only valid entries that reference a job
    // from this batch. Last write wins on duplicate ids.
    const batch = new Map(jobs.map(job => [job.id, job]))
    const disposition = new Map<string, types.JobResult>()
    for (const item of result as types.JobResult[]) {
      if (item && batch.has(item.id) && (item.status === 'completed' || item.status === 'failed' || item.status === 'deadletter')) {
        disposition.set(item.id, item)
      }
    }

    // Partition the batch (the authoritative set of jobs) by disposition. `deadletter` jobs fail
    // terminally and route straight to the dead letter queue, bypassing remaining retries.
    const completed: { job: types.Job<T>, output: unknown }[] = []
    const failed: { job: types.Job<T>, output: unknown }[] = []
    const deadLettered: { job: types.Job<T>, output: unknown }[] = []
    for (const job of jobs) {
      const item = disposition.get(job.id)
      if (item?.status === 'completed') {
        completed.push({ job, output: item.output })
      } else if (item?.status === 'failed') {
        failed.push({ job, output: item.output })
      } else if (item?.status === 'deadletter') {
        deadLettered.push({ job, output: item.output })
      } else {
        failed.push({ job, output: new Error('no disposition returned by handler') })
      }
    }

    outcome.failed = failed.length + deadLettered.length

    const items = (entries: { job: types.Job<T>, output: unknown }[]) =>
      entries.map(({ job, output }) => ({ id: job.id, retryCount: job.retryCount, output }))

    const ids = (entries: { job: types.Job<T> }[]) => entries.map(({ job }) => job.id)

    const completedIds = completed.length > 0
      ? await this.#telemetry.settle('complete', name, ids(completed), () => this.#settleRetrying(() => this.#completeWithOutputs(name, items(completed))))
      : null
    const failedIds = failed.length > 0
      ? await this.#telemetry.settle('fail', name, ids(failed), () => this.#settleRetrying(() => this.#failWithOutputs(name, items(failed))))
      : null
    const deadLetteredIds = deadLettered.length > 0
      ? await this.#telemetry.settle('fail', name, ids(deadLettered), () => this.#settleRetrying(() => this.#failWithOutputs(name, items(deadLettered), true)))
      : null

    // Only the jobs each statement actually settled: the attempt fence leaves a job whose claim
    // lapsed alone, and recording it would tell a spy it settled when another attempt holds it.
    const landed = <E extends { job: types.Job<T> }>(entries: E[], result: types.CommandResponse | null) => {
      const settled = new Set(result?.settled ?? [])
      return entries.filter(entry => settled.has(entry.job.id))
    }

    this.#trackJobsCompletedWithOutputs(name, landed(completed, completedIds))

    return { failed: [...landed(failed, failedIds), ...landed(deadLettered, deadLetteredIds)].map(({ job }) => job) }
  }

  // Complete a set of active jobs, each with its own output, in a constant number of statements
  // (one on Postgres, two on a distributed backend). Outputs are serialized like complete()/fail()
  // and passed as a JSON recordset so the batch size doesn't drive the statement count.
  // Each item carries the retryCount its job was fetched with, which the statement fences on.
  async #completeWithOutputs (name: string, items: { id: string, retryCount: number, output: unknown }[]): Promise<types.CommandResponse> {
    const { table } = await this.getQueueCache(name)
    const payload = items.map(item => ({ id: item.id, retry_count: item.retryCount, output: this.mapCompletionDataArg(item.output) }))
    const ids = items.map(item => item.id)

    if (this.config.noMultiMutationCte) {
      // Dependency unblocking is handled out of band by the background resolver (Navigator), so
      // completion is a single statement here too.
      const sql = plans.completeJobsWithOutputsDistributed(this.config.schema, table)
      const { rows } = await this.db.executeSql(sql, [name, JSON.stringify(payload)])
      return { jobs: ids, requested: ids.length, affected: rows.length, settled: rows.map(row => row.id) }
    }

    const sql = plans.completeJobsWithOutputs(this.config.schema, table)
    const result = await this.db.executeSql(sql, [name, JSON.stringify(payload)])
    return this.mapCommandResponse(ids, result)
  }

  // Fail a set of active jobs, each with its own output, in a constant number of statements. On a
  // distributed backend this reuses the select -> delete -> reinsert split, passing per-id outputs
  // to reinsertFailedJobs so each job keeps its own failure detail. When `forceTerminal` is set the
  // jobs fail terminally and route straight to the dead letter queue, bypassing remaining retries.
  async #failWithOutputs (name: string, items: { id: string, retryCount: number, output: unknown }[], forceTerminal = false): Promise<types.CommandResponse> {
    const { table } = await this.getQueueCache(name)
    const ids = items.map(item => item.id)

    if (this.config.noMultiMutationCte) {
      const outputById = new Map(items.map(item => [item.id, this.mapCompletionDataArg(item.output)]))
      return this.ensureTransaction(this.db, async (tx) => {
        const attempts = items.map(item => item.retryCount)
        const selectQuery = plans.selectJobsToFailById(this.config.schema, table, attempts)
        const { rows: jobs } = await tx.executeSql(selectQuery.text, [name, ids, plans.attemptPairs(ids, attempts)])

        if (jobs.length === 0) {
          return { jobs: ids, requested: ids.length, affected: 0, settled: [] }
        }

        // Only the rows the select matched: see failDistributed.
        const deleteQuery = plans.deleteJobsToFail(this.config.schema, table)
        await tx.executeSql(deleteQuery.text, [name, jobs.map(job => job.id)])

        const count = await this.reinsertFailedJobs(tx, table, jobs, null, outputById, forceTerminal)
        return { jobs: ids, requested: ids.length, affected: count, settled: jobs.map(job => job.id) }
      })
    }

    const payload = items.map(item => ({ id: item.id, retry_count: item.retryCount, output: this.mapCompletionDataArg(item.output) }))
    const sql = forceTerminal
      ? plans.deadLetterJobsByIdWithOutputs(this.config.schema, table)
      : plans.failJobsByIdWithOutputs(this.config.schema, table)
    const result = await this.db.executeSql(sql, [name, JSON.stringify(payload)])
    return this.mapCommandResponse(ids, result)
  }

  #storeLocalGroupConfig (name: string, localGroupConcurrency: number | types.GroupConcurrencyConfig): void {
    const config: types.GroupConcurrencyConfig = typeof localGroupConcurrency === 'number'
      ? { default: localGroupConcurrency }
      : localGroupConcurrency
    this.#localGroupConfig.set(name, config)
    this.#localGroupMaxLimit.set(name, config.tiers
      ? Math.max(config.default, ...Object.values(config.tiers))
      : config.default)
  }

  // The active counts stay: a handler still running, or one stop() abandoned, holds its slots until
  // it settles, and the next work() on the queue must see them. Each count drops itself at zero.
  #cleanupLocalGroupTracking (name: string): void {
    // Only cleanup if no more workers exist for this queue
    const hasWorkersForQueue = this.getWorkers().some(w => w.name === name && !w.stopping && !w.stopped)
    if (!hasWorkersForQueue) {
      this.#localGroupConfig.delete(name)
      this.#localGroupMaxLimit.delete(name)
    }
  }

  #trackLocalGroupStart<T> (
    name: string,
    jobs: types.Job<T>[]
  ): { allowed: types.Job<T>[], excess: types.Job<T>[], groupedJobs: types.Job<T>[] } {
    const allowed: types.Job<T>[] = []
    const excess: types.Job<T>[] = []
    const groupedJobs: types.Job<T>[] = []

    for (const job of jobs) {
      if (!job.groupId) {
        // Jobs without group bypass local group limits
        allowed.push(job)
        continue
      }

      const currentCount = this.#localGroupActive.get(name)?.get(job.groupId) || 0
      const limit = this.#getLocalGroupLimit(name, job.groupTier)

      if (currentCount < limit) {
        this.#incrementLocalGroupCount(name, job.groupId)
        allowed.push(job)
        groupedJobs.push(job)
      } else {
        excess.push(job)
      }
    }

    return { allowed, excess, groupedJobs }
  }

  #trackLocalGroupEnd<T> (name: string, groupedJobs: types.Job<T>[]): void {
    for (const job of groupedJobs) {
      if (job.groupId) {
        this.#decrementLocalGroupCount(name, job.groupId)
      }
    }
  }

  /**
   * Runs a batch through its handler and settles it.
   *
   * With `transactional`, the handler and the completion run in one transaction of their own. The
   * batch is already claimed by the time this is called, so the transaction covers the handler's
   * writes and the completion and nothing else: success commits them together, and a throw rolls
   * both back and then fails the jobs on a pooled connection, where the retry accounting is the
   * same as any other worker's. Because the claim is outside the transaction, the jobs stay
   * visibly `active` throughout, which is what keeps heartbeats, `expireInSeconds`, and another
   * instance's supervisor working on them as usual.
   *
   * Resolves with the error the batch was failed with, or undefined when it completed.
   */
  async #processJobs<T> (
    name: string,
    jobs: types.Job<T>[],
    callback: types.WorkHandler<T>,
    worker?: Worker<T>,
    heartbeatRefreshSeconds?: number,
    perJobResults = false,
    transactional = false,
    transactionTimeoutSeconds?: number,
    outcome: BatchOutcome = {}
  ): Promise<unknown> {
    const jobIds = jobs.map(job => job.id)
    const maxExpiration = jobs.reduce((acc, i) => Math.max(acc, i.expireInSeconds), 0)
    // Minimum, not maximum: heartbeatSeconds is per-job, and failJobsByHeartbeat fails a job once
    // its OWN heartbeat_on is stale by ITS OWN heartbeat_seconds. A refresh cadence derived from
    // the batch max would let a small-heartbeat job in a mixed batch go stale and get failed out
    // from under a still-running handler before the shared timer ever touches it.
    const heartbeatCandidates = jobs.map(j => j.heartbeatSeconds || 0).filter(s => s > 0)
    const heartbeatSeconds = heartbeatCandidates.length ? Math.min(...heartbeatCandidates) : 0
    const ac = new AbortController()

    // Each job also gets a signal of its own, aborted when the heartbeat finds that job's claim gone
    // (see the timer below), so a handler can stop work whose result can no longer land. Per job
    // rather than per batch: a short heartbeat does not say why a job went missing, and the handler
    // settling one of its own jobs early looks the same as another worker taking it. Aborting only
    // the missing job makes that harmless, since a handler that settled a job no longer holds its
    // claim either, and the rest of the batch runs on untouched.
    const claims = new Map(jobs.map(job => [job.id, new AbortController()]))
    // The handler gets its own array and its own copy of each job. Heartbeats, the settle and a
    // shutdown's fail use the batch as fetched, whatever the handler does to its copy.
    const handlerJobs = jobs.map(job => ({
      ...job,
      signal: AbortSignal.any([ac.signal, claims.get(job.id)!.signal])
    }))

    // Store AbortController on worker so it can be aborted after graceful shutdown
    if (worker) {
      worker.abortController = ac
      worker.aborted = false
    }

    let heartbeatTimer: types.ClockTimer | null = null
    // Touches the timer started that have not finished yet.
    const touching = new Set<Promise<void>>()

    // A touch and a settle update the batch's rows in their own order and can deadlock. The settle
    // stops the timer and waits for a touch already running first.
    const stopHeartbeat = async () => {
      if (heartbeatTimer) this.config.clock.clearInterval(heartbeatTimer)
      heartbeatTimer = null
      await Promise.allSettled(touching)
    }

    if (heartbeatSeconds > 0) {
      const refreshSeconds = heartbeatRefreshSeconds ?? (heartbeatSeconds / 2)
      const intervalMs = refreshSeconds * 1000
      const heartbeat = async () => {
        const held = jobs.filter(job => !claims.get(job.id)!.signal.aborted)

        if (held.length === 0) return

        let touched: types.CommandResponse

        try {
          touched = await this.touch(name, held)
        } catch (err) {
          // A heartbeat that could not run says nothing about the claim, so nothing is aborted.
          this.emit(events.error, err)
          return
        }

        // Without the ids it refreshed, a heartbeat cannot tell which job went missing, so it aborts
        // nothing rather than everything.
        if (!touched.settled) return

        // touch() is fenced to the attempts this worker fetched, so a job it did not refresh is no
        // longer active under this worker's claim: retried or settled elsewhere, or settled by the
        // handler itself.
        const refreshed = new Set(touched.settled)

        for (const job of held) {
          if (!refreshed.has(job.id)) {
            claims.get(job.id)!.abort(new Error(`job ${job.id} is no longer active under this worker's claim`))
          }
        }
      }

      heartbeatTimer = this.config.clock.setInterval(() => {
        const beat: Promise<void> = heartbeat().finally(() => touching.delete(beat))
        touching.add(beat)
      }, intervalMs)
    }

    let completedResult: unknown
    let completedAffected = 0
    let failedError: any
    let didFail = false
    // The jobs #settlePerJob failed, and its error when it failed the whole batch. Kept apart from
    // failedError because #settlePerJob has already failed those jobs itself.
    let perJobFailed: types.Job<T>[] = []
    let perJobError: Error | undefined
    // Only for a transactional worker, and only from the begin below until it settles. rollback()
    // is idempotent, so the catch can settle it without tracking whether the commit got there
    // first.
    let transaction: types.TransactionHandle | null = null
    // The handler's own promise, kept past the race below so the batch can tell a handler that
    // outran its timeout from one that returned.
    let handling: Promise<unknown> | undefined
    let handlerSettled = false

    try {
      // A per-job heartbeatSeconds, or updateQueue() after the worker registered, can put a
      // heartbeat on a batch whose queue carried none at work(), which that check cannot see. Thrown
      // before the begin so the batch takes the ordinary failure path rather than the backend's raw
      // write conflict.
      assert(!(transactional && heartbeatSeconds > 0 && this.config.noTransactionalHeartbeat), TRANSACTIONAL_HEARTBEAT_ON_BATCH)

      if (transactional) {
        assert(maxExpiration <= 86400 || transactionTimeoutSeconds !== undefined, TRANSACTIONAL_LONG_EXPIRATION)
        const timeoutMs = transactionTimeoutSeconds !== undefined
          ? transactionTimeoutSeconds * 1000
          : maxExpiration * 1000 + TRANSACTION_ROLLBACK_TIMEOUT_MS

        // Asked before the begin. The probe runs on a pooled connection, and a pool whose
        // connections the handlers in flight are already holding has none to hand it: the wait
        // would then be connectionTimeoutMillis long, with this transaction open across it, and
        // the bound lost for the whole cooldown after. Memoized after the first batch either way.
        const timeoutGuc = timeoutMs > 0 ? await this.#resolveTransactionTimeoutGuc() : null

        transaction = await this.db.beginTransaction!()
        const baseDb = untracked(transaction.db)
        const claims = {
          name,
          attempts: new Map(jobs.map(job => [job.id, job.retryCount])),
          token: randomUUID(),
          hasManualSettle: false
        }
        // The handler receives the untracked view. Settlements on { db: tx } share the same claims entry.
        this.#handlerClaims.set(transaction.db, claims)
        this.#handlerClaims.set(baseDb, claims)

        if (timeoutGuc) {
          await this.#applyTransactionTimeout(transaction, timeoutGuc, timeoutMs)
        }
      }

      // A fetch or transaction begin can finish after stop() has exhausted its active-handler grace.
      if (worker?.graceExpired) {
        throw new Error('pg-boss shut down before the handler started')
      }

      const handler = Promise.resolve(transaction
        ? (callback as unknown as types.TransactionalWorkHandler<T>)(handlerJobs, untracked(transaction.db))
        : callback(handlerJobs))

      handling = handler
      handler.then(() => { handlerSettled = true }, () => { handlerSettled = true })

      const result = await resolveWithinSeconds(this.config.clock, handler, maxExpiration, `handler execution exceeded ${maxExpiration}s`, ac)

      // An abort resolves the race rather than rejecting it, so on this line an abandoned handler
      // looks exactly like one that returned. failWip() aborts after failing the batch, so
      // committing here would leave whatever the handler had written by then in the database
      // beside a job that is already failed: the split a transactional worker exists to prevent.
      // Rolling back instead takes the same path a throw takes, and the fail that follows finds
      // the jobs already settled and does nothing. The worker's flag rather than the signal,
      // because resolveWithinSeconds cancels its own timeout through the same controller and so
      // leaves the signal aborted on every ordinary completion too.
      if (transaction && worker?.aborted) {
        throw new Error('pg-boss shut down while the handler was still running')
      }

      // A touch can be waiting on rows the handler's transaction holds. That settle goes ahead
      // without the wait.
      if (!transaction) await stopHeartbeat()

      if (perJobResults) {
        // #settlePerJob settles each job individually and records the completed ones on the spy.
        // The deferred tracker below looks up the failed ones.
        const settled = await this.#settlePerJob(name, jobs, result, outcome)
        perJobFailed = settled.failed
        perJobError = settled.error
      } else {
        // Read out before the completion below, which goes through the same complete() and would
        // otherwise record pg-boss's own settle as one the handler made.
        const settledByHandler = transaction ? await this.#takeHandlerSettles(transaction) : null

        // A transaction's completion is not retried. Its connection held the handler's writes, and a
        // completion on another connection would land without them.
        const output = jobIds.length === 1 ? result : undefined
        const completion = transaction
          ? await this.complete(name, jobs, output, { db: transaction.db })
          : await this.#settleRetrying(() => this.complete(name, jobs, output))
        completedResult = result
        completedAffected = completion.affected

        if (settledByHandler) {
          this.#assertClaimHeld(jobIds, completion, settledByHandler)
        }
      }

      if (transaction) {
        await transaction.commit()
      }
    } catch (err: any) {
      if (transaction) {
        // Before the fail, not after: fail() runs on a pooled connection and would otherwise wait
        // on the job rows this transaction still holds locked.
        await transaction.rollback()

        // A handler that catches a SQL error it raised through the transaction leaves that
        // transaction aborted, and postgres then rejects every later statement in it with 25P02,
        // including the completion pg-boss runs there. Name the cause, since the raw message
        // arrives with nothing to connect it to the handler.
        if (err?.code === TRANSACTION_ABORTED) {
          err.message = `${err.message} (the handler left its transaction aborted: let a SQL error raised through tx propagate out of the handler, or isolate the statement with a SAVEPOINT)`
        }
      }

      await stopHeartbeat()

      outcome.failed = jobs.length
      await this.#settleRetrying(() => this.fail(name, jobs, err))
      failedError = err
      didFail = true
    } finally {
      if (heartbeatTimer) this.config.clock.clearInterval(heartbeatTimer)
      if (worker) {
        // Clear between jobs
        worker.abortController = null
      }

      // Left to the caller, which waits once the batch's telemetry span has ended, so the span
      // measures the batch rather than the abandoned handler. Set here so a fail() that throws
      // still holds the worker.
      if (handling && !handlerSettled) {
        const abandoned = handling
        outcome.wait = async () => {
          if (handlerSettled) return
          await this.#awaitHandlerOverrun(name, jobIds, maxExpiration, abandoned, worker)
          if (worker && !handlerSettled) worker.abandonedHandler = abandoned
        }
      }
    }

    // Spy tracking runs after the completion/failure logic so a spy lookup error can never
    // be mistaken for a handler failure and re-route the job through fail(). The flag is
    // gated here, not just inside the trackers, so the production hot path (spies off) never
    // even calls the async tracker. No promise allocated, no microtask tick. The checks
    // inside the trackers stay as a safety net.
    if (this.config.__test__enableSpies && this.#spies.has(name)) {
      if (didFail) {
        await this.#trackJobsFailed(name, jobs, failedError)
      } else if (perJobResults) {
        await this.#trackJobsFailed(name, perJobFailed, perJobError)
      } else {
        await this.#trackJobsCompleted(name, jobs, completedResult, completedAffected)
      }
    }

    return didFail ? (failedError ?? new Error('handler rejected without a reason')) : perJobError
  }

  // The timeout only stops the wait for a handler, not the handler, so one that ignores job.signal is
  // still running after its batch was failed. Holding the worker until it returns keeps
  // localConcurrency and localGroupConcurrency a bound on the handlers actually running, and keeps the
  // worker from fetching a retry of the same job beside it. Stopping the worker, through offWork() or
  // stop(), ends the wait: a stopping worker fetches nothing, so there is nothing left to hold.
  async #awaitHandlerOverrun (name: string, jobIds: string[], expireInSeconds: number, handling: Promise<unknown>, worker?: Worker<any>): Promise<void> {
    const ended = worker?.stopSignal

    if (ended?.aborted) return

    // Its jobs were failed, and a retry may already be another worker's, so they are no longer this
    // worker's: its wip counts none, and a shutdown has none of its to fail.
    if (worker) worker.jobs = []

    emitWarning(this, WARNING_TYPES.handler_overrun,
      overrunMessage(name, expireInSeconds),
      { type: WARNING_TYPES.handler_overrun, instance: this.#instanceId, queue: name, jobs: jobIds, expireInSeconds }
    )

    this.#recordOverrun(name, jobIds, expireInSeconds)

    let onEnded: (() => void) | undefined

    try {
      await new Promise<void>(resolve => {
        onEnded = resolve
        ended?.addEventListener('abort', onEnded, { once: true })
        handling.then(() => resolve(), () => resolve())
      })
    } finally {
      if (onEnded) ended?.removeEventListener('abort', onEnded)
    }
  }

  // The first overrun on a queue is written to the warning table at once, then the queue keeps a
  // tally for the window that write opened, and the window's end writes one row with the count if
  // there were more. A window that counted none closes the tally, so the queue's next overrun is
  // written at once again. Each row counts only the overruns since the previous one.
  #recordOverrun (name: string, jobIds: string[], expireInSeconds: number) {
    if (!this.config.persistWarnings || this.stopped) return

    const tally = this.#overruns.get(name)

    if (tally) {
      tally.count++
      tally.expireInSeconds = Math.max(tally.expireInSeconds, expireInSeconds)
      tally.jobs = [...tally.jobs, ...jobIds].slice(-HANDLER_OVERRUN_SAMPLE_JOBS)
      return
    }

    const now = this.config.clock.now()

    this.#writeOverrun(name, now, now, 1, expireInSeconds, jobIds)
    this.#overruns.set(name, { since: now, count: 0, expireInSeconds: 0, jobs: [], timer: this.#overrunTimer(name) })
  }

  #overrunTimer (name: string): types.ClockTimer {
    return this.config.clock.setTimeout(() => this.#closeOverrunWindow(name, true), this.#overrunWindowMs)
  }

  #closeOverrunWindow (name: string, reopen: boolean) {
    const tally = this.#overruns.get(name)

    if (!tally) return

    this.config.clock.clearTimeout(tally.timer)

    if (!tally.count || !reopen) this.#overruns.delete(name)

    if (!tally.count) return

    const now = this.config.clock.now()

    this.#writeOverrun(name, tally.since, now, tally.count, tally.expireInSeconds, tally.jobs)

    if (reopen) {
      this.#overruns.set(name, { since: now, count: 0, expireInSeconds: 0, jobs: [], timer: this.#overrunTimer(name) })
    }
  }

  #writeOverrun (name: string, since: number, until: number, count: number, expireInSeconds: number, jobIds: string[]) {
    const message = count === 1
      ? overrunMessage(name, expireInSeconds)
      : `${count} handlers on queue ${name} kept running after exceeding their timeout of up to ${expireInSeconds}s between ${new Date(since).toISOString()} and ${new Date(until).toISOString()}. Their jobs were failed and their signals aborted, and each held its worker until it returned. Stop the handler on job.signal.`

    const data = {
      type: WARNING_TYPES.handler_overrun,
      instance: this.#instanceId,
      queue: name,
      count,
      since: new Date(since).toISOString(),
      until: new Date(until).toISOString(),
      expireInSeconds,
      jobs: jobIds.slice(0, HANDLER_OVERRUN_SAMPLE_JOBS)
    }

    const write = persistWarning({ emitter: this, db: this.db, schema: this.config.schema, errorEvent: events.error }, WARNING_TYPES.handler_overrun, message, data)
      .finally(() => this.#overrunWrites.delete(write))

    this.#overrunWrites.add(write)
  }

  // On stop, while the pool is still open: each open window writes what it has counted, and every
  // write in flight finishes.
  async #flushOverruns () {
    for (const name of [...this.#overruns.keys()]) {
      this.#closeOverrunWindow(name, false)
    }

    await Promise.allSettled([...this.#overrunWrites])
  }

  /**
   * Gives the handler's transaction a deadline the database enforces.
   *
   * Everything else bounding it lives in this process: `resolveWithinSeconds` and the deadline
   * `rollback()` races its ROLLBACK against. Those cover a handler that hangs. They do not cover
   * the process itself failing under it (a starved event loop, a driver wedged below the promise),
   * which is the case that matters most. An open transaction keeps advertising `backend_xmin` and
   * holds vacuum off the whole database for as long as it lasts, which is the condition
   * `monitorVacuum` and the `xmin_horizon` warning exist to report, and this option is what makes a
   * long-lived transaction reachable from user code in the first place.
   *
   * The default is derived from `expireInSeconds` rather than matched to it. Matching would make
   * the diagnosis a coin flip between `handler execution exceeded Ns` with a clean rollback and a
   * killed connection, and the transaction is open wider than the handler anyway (BEGIN precedes
   * it, the completion and COMMIT follow it), so an equal bound would kill a batch that had already
   * succeeded at its commit. `expireInSeconds` is also the supervisor's reclaim bound, and a third
   * actor on that instant helps nobody. With the rollback deadline added on top, this only fires
   * once the whole Node path has failed, which is when the server should be the one to give up.
   *
   * Issued here on `tx.db` rather than as a `beginTransaction()` argument: that method is public
   * `IDatabase` surface, so an adapter that ignored a new parameter would drop the bound silently.
   * `set_config` with the value bound rather than a built `SET LOCAL` string, so it is one
   * parameterized statement and portable to drivers that reject multi-statement queries.
   */
  async #applyTransactionTimeout (transaction: types.TransactionHandle, guc: string, timeoutMs: number) {
    await transaction.db.executeSql(TRANSACTION_TIMEOUT_APPLY, [guc, `${Math.round(timeoutMs)}`])
  }

  /**
   * Which GUC this server bounds a transaction with, or null if neither is available and the
   * transaction runs unbounded.
   *
   * Asked on the pooled connection rather than the handler's, even though the bound is applied on
   * the handler's. A statement that errors leaves its transaction aborted, so a probe the backend
   * or a `db` adapter cannot answer would poison the very transaction it was meant to protect and
   * every handler statement after it would come back 25P02 blaming the handler for a SQL error it
   * never raised. Off the transaction, a failed probe costs the bound and nothing else.
   *
   * Asked before the begin for the same reason it is asked off the transaction: a pool whose
   * connections the handlers in flight are holding has none left for the probe, so a probe issued
   * after the begin waits out `connectionTimeoutMillis` with that transaction open and then loses
   * the bound for the whole cooldown. Only the first batch of a process pays anything here.
   *
   * The apply statement also reads pg_settings, and it runs as the first statement of the handler's
   * transaction, so the probe rehearses that read here as well. Otherwise a backend with the GUC but
   * without the catalog view would fail every batch, silently as far as the warning system goes,
   * which is the failure the probe exists to keep out of the transaction.
   *
   * The bound is a backstop against a process that has already failed, so losing it degrades rather
   * than fails the batch: warn once, run this batch unbounded, and ask again once the cooldown has
   * passed instead of running unbounded for the life of the process, or asking on every batch.
   */
  #resolveTransactionTimeoutGuc (): Promise<string | null> {
    if (!this.#transactionTimeoutGuc && Date.now() < this.#transactionTimeoutProbeRetryAt) {
      return Promise.resolve(null)
    }

    this.#transactionTimeoutGuc ??= this.db.executeSql(TRANSACTION_TIMEOUT_PROBE)
      .then(({ rows }) => TRANSACTION_TIMEOUT_GUCS.find(name => rows[0][name] !== null) ?? null)
      .then(async guc => {
        if (guc) await this.db.executeSql(TRANSACTION_TIMEOUT_REHEARSE, [guc, '0'])
        return guc
      })
      .catch((err: any) => {
        this.#transactionTimeoutGuc = null
        this.#transactionTimeoutProbeRetryAt = Date.now() + this.#transactionTimeoutProbeCooldownMs

        if (!this.#warnedTransactionTimeoutProbe) {
          this.#warnedTransactionTimeoutProbe = true

          emitWarning(this, WARNING_TYPES.transaction_timeout_probe,
            `could not ask this server which transaction timeout it supports, or read the bound it already carries, so transactional handlers run with no database-side bound until the next probe: ${err.message}`,
            { type: WARNING_TYPES.transaction_timeout_probe }
          )
        }

        return null
      })

    return this.#transactionTimeoutGuc
  }

  /**
   * Guards the commit of a transactional batch on the worker still holding the claim it opened the
   * transaction with.
   *
   * `complete()` only settles a job that is still `active`, so a short count means the rows were
   * taken out of that state while the handler ran. Two things do that. The handler may have settled
   * the jobs itself with `complete()`, `fail()`, `cancel()` or `deleteJob()` on `{ db: tx }`, which
   * is a documented pattern and leaves pg-boss's own completion with nothing to update; those calls
   * record their ids as they land, so they cost no round trip to recognise. Anything left over is a
   * claim that went away: an operator's `cancel()` or `fail()`, a heartbeat the database stopped
   * seeing, `expireInSeconds`, another instance's supervisor. That job is going to run again, so
   * committing the handler's writes beside it produces exactly the duplicate side effect this
   * option exists to prevent. Throwing rolls them back and takes the ordinary failure path, which
   * records the failure against whatever state the job is in by then.
   *
   * A handler that settles its own jobs by writing the job table directly also lands here, since
   * nothing about a raw `UPDATE` is recognisable as a settle. That is a narrowing rather than a
   * regression: direct writes to the job table were never supported. The message has to offer that
   * reading anyway, so the diagnosis is not sent after a claim that was never lost.
   */
  #assertClaimHeld (jobIds: string[], completion: types.CommandResponse, settledByHandler: Set<string>) {
    let accounted: number
    if (completion.settled) {
      const settled = new Set(settledByHandler)
      for (const id of completion.settled) {
        settled.add(plans.canonicalUuid(id))
      }
      accounted = jobIds.filter(id => settled.has(plans.canonicalUuid(id))).length
    } else {
      accounted = completion.affected + jobIds.filter(id => settledByHandler.has(plans.canonicalUuid(id))).length
    }

    if (accounted < jobIds.length) {
      throw new Error(`${jobIds.length - accounted} of ${jobIds.length} job(s) were no longer claimed by this worker when the handler returned, so the transaction was rolled back. Either something took the claim away (expireInSeconds, a heartbeat the database stopped seeing, an operator's cancel() or fail(), another instance's supervisor), or the handler settled the job with SQL of its own instead of complete(), fail(), cancel() or deleteJob() on { db: tx }`)
    }
  }

  // The ids the handler settled through its transaction. Read from PostgreSQL before pg-boss
  // completes the batch. ROLLBACK TO SAVEPOINT has already removed rolled-back entries. Delete
  // claim entries before complete() runs so pg-boss does not record its own settle.
  async #takeHandlerSettles (transaction: types.TransactionHandle): Promise<Set<string>> {
    const claims = this.#handlerClaims.get(transaction.db)!
    this.#handlerClaims.delete(transaction.db)
    this.#handlerClaims.delete(untracked(transaction.db))

    const settled = new Set<string>()
    if (!claims.hasManualSettle) return settled

    const { rows } = await untracked(transaction.db).executeSql(HANDLER_SETTLED_READ, [HANDLER_SETTLED_GUC])
    const raw: string | null = rows[0].value
    if (!raw) return settled

    const prefix = `${claims.token}:`
    for (const entry of raw.split(',')) {
      if (entry.startsWith(prefix)) {
        settled.add(entry.slice(prefix.length))
      }
    }
    return settled
  }

  // A short count can mean a peer took a claim or the handler already settled part of the batch.
  // Only the returned ids tell us which jobs this statement settled. Recording them in a
  // transaction-local GUC lets PostgreSQL revert them on ROLLBACK TO SAVEPOINT.
  async #trackHandlerSettle (name: string, options: types.ConnectionOptions, response: types.CommandResponse) {
    const claims = options.db && this.#handlerClaims.get(options.db)

    if (claims?.name !== name) return

    // Without returned ids, only a full count accounts for every requested job.
    // Leave a partial result for #assertClaimHeld to check.
    const landed = response.settled ?? (response.affected < response.requested ? [] : response.jobs)
    const tracked: string[] = []
    for (const id of landed) {
      const canonical = plans.canonicalUuid(id)
      if (claims.attempts.has(canonical)) {
        tracked.push(`${claims.token}:${canonical}`)
      }
    }
    if (tracked.length === 0) return

    await options.db!.executeSql(HANDLER_SETTLED_APPEND, [HANDLER_SETTLED_GUC, tracked.join(',')])
    claims.hasManualSettle = true
  }

  // A stale handler could settle a newer attempt by id or with a JobAttempt for another
  // attempt and pass #assertClaimHeld. Look up each id in canonical UUID form. A claimed
  // job keeps its batch retry count, and a conflicting JobAttempt matches nothing. An id
  // outside the batch keeps its caller-supplied attempt or usual state check. The same id
  // in another queue has its own retry count.
  #handlerAttempts (name: string, options: types.ConnectionOptions, ids: string[], fetched?: number[]): plans.Attempts | undefined {
    const claims = options.db && this.#handlerClaims.get(options.db)

    if (claims?.name !== name) return fetched

    const attempts = ids.map((id, i) => {
      const claimed = claims.attempts.get(plans.canonicalUuid(id))
      if (claimed === undefined) return fetched?.[i]
      if (fetched !== undefined && fetched[i] !== claimed) return CONFLICTING_ATTEMPT
      return claimed
    })

    return attempts.some(attempt => attempt !== undefined) ? attempts : undefined
  }

  async start () {
    this.stopped = false
    if (this.#telemetry.enabled) {
      const { rows } = await this.db.executeSql(plans.currentDatabase())
      this.#telemetry.setDatabase(rows[0].name)
    }
    this.queueCacheInterval ??= this.config.clock.setInterval(() => this.onCacheQueues({ emit: true }), this.config.queueCacheIntervalSeconds! * 1000)
    this.wipInterval ??= this.config.clock.setInterval(() => {
      const now = this.config.clock.now()
      if ((now - this.wipTs) < 2000) {
        return
      }

      const wip = this.getWipData()
      if (wip.some(w => w.count > 0)) {
        this.emit(events.wip, wip)
        this.wipTs = now
      }
    }, 2000)
    await this.onCacheQueues()
    this.#telemetry.observeQueues()
  }

  async onCacheQueues ({ emit = false } = {}) {
    try {
      assert(!this.config.__test__throw_queueCache, 'test error')
      const queues = await this.getQueues()
      this.queues = queues.reduce<Record<string, types.QueueResult>>((acc, i) => { acc[i.name] = i; return acc }, {})
      this.#telemetry.refreshInstruments()
    } catch (error: any) {
      emit && this.emit(events.error, { ...error, message: error.message, stack: error.stack })
    }
  }

  async getQueueCache (name: string): Promise<types.QueueResult> {
    assert(this.queues, 'Queue cache is not initialized')

    let queue = this.queues[name]

    if (queue) {
      return queue
    }

    queue = await this.getQueue(name)

    if (!queue) {
      throw Object.assign(new Error(`Queue ${name} does not exist`), { code: QUEUE_NOT_FOUND })
    }

    this.queues[name] = queue

    return queue
  }

  #evictQueueCache (name: string) {
    if (this.queues) delete this.queues[name]
  }

  // A job insert is what notices a queue deleted after this instance cached it: q_fkey fails for a
  // queue in the shared table, and a queue with its own table (partition: true) fails on the dropped
  // table (42P01), dlq_fkey for its dead letter queue. Each is rewritten into the error a missing
  // queue gets up front, and a missing queue loses its cache entry so the next call fails before
  // reaching the database. `names` are the queues the statement wrote to.
  async #rethrowInsertError (err: any, names: string[], owned: boolean): Promise<never> {
    const broken = brokenForeignKey(err)

    if (broken?.constraint === 'q_fkey') {
      this.#throwQueueNotFound(broken.value && names.includes(broken.value) ? [broken.value] : names, err, owned)
    }

    // A missing table can also mean a queue deleted and created again elsewhere under its own table, and
    // a partition constraint (23514) one created again with its own table while this instance still
    // writes to the shared one. So the queues are read again: a gone one is reported as missing, and the
    // others take their current row, so the next call writes to the right table. A failed read leaves
    // the original error.
    if (err?.code === plans.PG_ERROR.undefinedTable || err?.code === plans.PG_ERROR.checkViolation) {
      const queues = await Promise.all(names.map(name => this.getQueue(name))).catch(() => null)

      if (queues) {
        const missing = names.filter((name, i) => !queues[i])
        if (missing.length) this.#throwQueueNotFound(missing, err, owned)
        queues.forEach(queue => { if (queue && this.queues) this.queues[queue.name] = queue })
      }
    }

    if (broken?.constraint === 'dlq_fkey') {
      throw new Error(broken.value ? `Dead letter queue ${broken.value} does not exist` : 'Dead letter queue does not exist', { cause: err })
    }

    rethrowWriteError(err)
  }

  // Coded, so publish() skips it, only when the statement ran on pg-boss's own connection: a failed
  // statement in a caller's transaction has aborted it, and that has to reach the caller.
  #throwQueueNotFound (missing: string[], cause: unknown, owned: boolean): never {
    missing.forEach(name => this.#evictQueueCache(name))
    throw Object.assign(new Error(`Queue ${missing.join(', ')} does not exist`, { cause }), owned ? { code: QUEUE_NOT_FOUND } : {})
  }

  // Replaces a queue's cache entry with its row as it stands, rather than evicting it, so a queue
  // created again or updated stays in the cache and the queue gauge while still picking up what
  // changed: new options, or a table that changed under it (deleted and recreated elsewhere with
  // another partition setting).
  async #reloadQueueCache (name: string) {
    if (!this.queues) return

    const queue = await this.getQueue(name)

    if (queue) this.queues[name] = queue
    else this.#evictQueueCache(name)
  }

  get hasWorkers (): boolean {
    return this.workers.size > 0 || this.#pendingRegistrations.size > 0
  }

  async stop () {
    this.stopped = true
    this.#pendingRegistrations.clear()

    if (this.queueCacheInterval !== undefined) {
      this.config.clock.clearInterval(this.queueCacheInterval)
      this.queueCacheInterval = undefined
    }
    if (this.wipInterval !== undefined) {
      this.config.clock.clearInterval(this.wipInterval)
      this.wipInterval = undefined
    }
    this.#telemetry.unobserveQueues()

    // offWork stops every worker on a queue. Iterate queue names rather than workers, because a
    // localConcurrency of N would otherwise re-stop all N workers N times and register N pending cleanups.
    const names = new Set([...this.workers.values()].map(worker => worker.name))

    await Promise.allSettled([...names].map(name => this.offWork(name, { wait: false })))

    // Clean up local group config on full stop; active counts drop as their handlers settle
    this.#localGroupConfig.clear()
    this.#localGroupMaxLimit.clear()
    this.#groupHopCursors.clear()
    this.#groupFullScanAt.clear()

    await this.#flushOverruns()
  }

  // Last step of a shutdown: closing the pool, marking the instance stopped, and emitting
  // `stopped` all wait on this, so every worker has to be reached even when one of them cannot be
  // failed.
  async failWip () {
    // Every worker is marked before any fail below is awaited, so a claim landing on a later worker
    // while an earlier one's fail is in flight is refused too.
    for (const worker of this.workers.values()) {
      worker.graceExpired = true
    }

    for (const worker of this.workers.values()) {
      const jobIds = worker.jobs.map(j => j.id)

      if (jobIds.length) {
        // The fail goes in before the abort, so it lands while the handler is still holding the
        // jobs active and its completion finds nothing to settle. Its own failure is reported
        // rather than thrown: the remaining workers still have to be aborted.
        try {
          await this.fail(worker.name, worker.jobs, 'pg-boss shut down while active')
        } catch (err: any) {
          try {
            this.emit(events.error, { ...err, message: err.message, stack: err.stack, queue: worker.name, worker: worker.id })
          } catch {
            // An `error` event nobody listens for throws ERR_UNHANDLED_ERROR straight back out of
            // emit(). Counting listeners here would not see it: the PgBoss instance re-emits this
            // event, so the throw comes from an application with no `error` handler, one frame
            // further out than this emitter can measure. Reporting the failure matters less than
            // reaching the workers after this one, the pool close, and the `stopped` event.
          }
        }
      }

      worker.abort()
    }
  }

  work<ReqData>(name: string, handler: types.WorkHandler<ReqData>): Promise<string>
  work<ReqData, const O extends types.WorkOptions = types.WorkOptions>(name: string, options: O, handler: types.WorkHandlerFor<O, ReqData>): Promise<string>
  async work<ReqData> (name: string, ...args: unknown[]): Promise<string> {
    const { options, callback } = Attorney.checkWorkArgs(name, args)

    if (this.stopped) {
      throw new Error('Workers are disabled. pg-boss is stopped')
    }

    const {
      pollingInterval: interval,
      notifyPollingInterval: notifyInterval,
      burstWhenReadyExceeds,
      burstWhenBatchFull = false,
      batchSize = 1,
      includeMetadata = false,
      priority = true,
      localConcurrency = 1,
      localGroupConcurrency,
      groupConcurrency,
      orderByCreatedOn = true,
      heartbeatRefreshSeconds,
      minPriority,
      maxPriority,
      perJobResults = false,
      transactional = false,
      transactionTimeoutSeconds,
    } = options

    // Capability check rather than a check for the built-in pool, so a db adapter that implements
    // beginTransaction can serve transactional workers too. Asserted at work() time so the mistake
    // surfaces on the call rather than on the first fetch.
    if (transactional) {
      assert(typeof this.db.beginTransaction === 'function',
        'transactional workers require a database connection pg-boss can open a transaction on: the built-in pool, or a db adapter implementing beginTransaction')

      // Track this call during the queue checks so stop() sees a pending worker even before
      // start(). stop() clears pending registrations. Checking this.stopped alone would let
      // this worker through if start() ran again before the lookup returned.
      const registration = Symbol(name)
      this.#pendingRegistrations.add(registration)
      try {
        await this.#assertTransactionalHeartbeatSupported(name)

        if (transactionTimeoutSeconds === undefined) {
          if (!this.#pendingRegistrations.has(registration)) {
            throw new Error('Workers are disabled. pg-boss is stopped')
          }

          // The queue's expiration is the common source of a multi-day job, and checked here it fails
          // the call rather than each job's attempts. A job's own expireInSeconds is checked per batch.
          const queue = await this.getQueue(name).catch(() => null)
          assert(!((queue?.expireInSeconds ?? 0) > 86400), TRANSACTIONAL_LONG_EXPIRATION)
        }

        if (!this.#pendingRegistrations.has(registration)) {
          throw new Error('Workers are disabled. pg-boss is stopped')
        }
      } finally {
        this.#pendingRegistrations.delete(registration)
      }

      this.#warnOnTransactionalPoolHeadroom(localConcurrency)
    }

    if (localGroupConcurrency != null) {
      this.#storeLocalGroupConfig(name, localGroupConcurrency)
    }

    const firstWorkerId = randomUUID({ disableEntropyCache: true })

    // NOTIFY is only doing the fast-path wakeups when the queue opted in (notify) AND the
    // instance listener is established.
    const isNotifyActive = () => !!(this.notifier?.available && this.queues?.[name]?.notify)

    // Runnable backlog from the cached queue stats, refreshed every queueCacheIntervalSeconds.
    const getReadyCount = () => this.queues?.[name]?.readyCount ?? 0

    // Resolve the delay before each fetch. Precedence: burst (fetch continuously) > NOTIFY
    // backstop > base poll. Evaluated per-iteration so it tracks live cache/notify state and
    // any updateQueue notify toggles.
    //
    // A burst trigger only engages while the last fetch came back full (>= batchSize). That is the
    // meaning of burstWhenBatchFull, and it keeps burstWhenReadyExceeds from looping on empty
    // fetches. The cached ready count lags, and a short fetch (an empty one at the default
    // batchSize) means the queue has likely caught up. The worker then falls back to normal polling.
    const resolveInterval = (lastFetchCount: number) => {
      const fullBatch = lastFetchCount >= batchSize
      const burst = fullBatch && (
        (burstWhenReadyExceeds !== undefined && getReadyCount() > burstWhenReadyExceeds) ||
        burstWhenBatchFull
      )

      if (burst) return 0
      return isNotifyActive() ? notifyInterval : interval
    }

    const getNextDeferredDelay = async (since: string | null, inclusive = false): Promise<{ delayMs: number | null, now: string | null } | null> => {
      if (!isNotifyActive()) return null

      const { table } = this.queues![name]
      const sql = plans.nextDeferredStartAfter(this.config.schema, table, name, since !== null, inclusive)
      const { rows } = await this.db.executeSql(sql, since !== null ? [since] : [])
      const raw = rows[0]?.delayMs
      const now = rows[0]?.now
      return {
        delayMs: raw == null ? null : Number(raw),
        now: typeof now === 'string' ? now : null
      }
    }

    const createWorker = (workerId: string, workId: string) => {
      const fetch = () => {
        const ignoreGroups = localGroupConcurrency != null
          ? this.#getGroupsAtLocalCapacity(name)
          : undefined
        const localGroups = localGroupConcurrency != null
          ? { config: this.#localGroupConfig.get(name)!, maxLimit: this.#localGroupMaxLimit.get(name)!, active: this.#localGroupActive.get(name) }
          : undefined
        return this.#fetch<ReqData>(name, { batchSize, includeMetadata, priority, orderByCreatedOn, groupConcurrency, ignoreGroups, minPriority, maxPriority }, localGroups)
      }

      // Counted here rather than on fetch: jobs past localGroupConcurrency are restored, not delivered.
      // A handler that outran its timeout holds the worker after the span ends (see #processJobs).
      // drain() counts the batch once it is settled, before that wait, so a drain that timed out does
      // not wait on a handler that ignores its signal.
      const processBatch = async (batch: types.Job<ReqData>[], worker?: Worker) => {
        this.#telemetry.consumed(name, batch.length)
        const outcome: BatchOutcome = {}
        const seq = this.#batchSeq++
        // A batch whose settle threw left its jobs to expire, so it counts as failed.
        let failed = batch.length

        const processing = this.#telemetry.process(name, batch, job => this.#traceContexts.get(job), () =>
          this.#processJobs(name, batch, callback, worker, heartbeatRefreshSeconds, perJobResults, transactional, transactionTimeoutSeconds, outcome))

        try {
          await processing
          failed = outcome.failed ?? 0
        } finally {
          this.#countDrained(name, seq, batch.length, failed)
          await outcome.wait?.()
        }
      }

      const onFetch = async (jobs: types.Job<ReqData>[]) => {
        if (!jobs.length) return
        if (this.config.__test__throw_worker) throw new Error('__test__throw_worker')

        this.emitWip(name)
        this.#trackJobsActive(name, jobs)

        // Get the worker instance for abort controller tracking
        const worker = this.workers.get(workerId)

        // Skip all in-memory group tracking when localGroupConcurrency is not enabled
        if (localGroupConcurrency == null) {
          await processBatch(jobs, worker)
        } else {
          const { allowed, excess, groupedJobs } = this.#trackLocalGroupStart(name, jobs)

          try {
            if (excess.length > 0) {
              const excessIds = excess.map(job => job.id)
              await this.restore(name, excessIds)

              // A restored job is claimable again at the same retryCount (restore clears started_on,
              // so the next claim does not increment it), and failWip() fails whatever is left in
              // worker.jobs: left there, a shutdown would fail another worker's claim on it.
              if (worker) worker.jobs = allowed
            }

            if (allowed.length > 0) {
              await processBatch(allowed, worker)
            }
          } finally {
            // A handler stop() abandoned still runs, so its group slots stay taken until it settles.
            const abandoned = worker?.abandonedHandler

            if (worker && abandoned) {
              worker.abandonedHandler = null
              const end = () => this.#trackLocalGroupEnd(name, groupedJobs)
              abandoned.then(end, end)
            } else {
              this.#trackLocalGroupEnd(name, groupedJobs)
            }
          }
        }

        this.emitWip(name)
      }

      const onError = (error: any) => {
        this.emit(events.error, { ...error, message: error.message, stack: error.stack, queue: name, worker: workerId })
      }

      // An empty fetch is how drain() learns the worker found nothing ready, and a batch handled means
      // every worker has to look again, since it may have sent jobs or freed a group slot.
      //
      // A fetch that returns jobs clears the worker's mark, whatever woke it: LISTEN/NOTIFY,
      // notifyWorker() and its own polling interval all fetch outside the epoch. Left in place, a
      // drain could close while that batch runs, before the jobs its handler sends are picked up.
      const fetchForDrain = async () => {
        const epoch = this.#drainEpoch
        const jobs = await fetch()
        if (jobs.length) this.#drainIdle.delete(workerId)
        else this.#markDrainIdle(workerId, epoch)
        return jobs
      }

      const onFetchForDrain = async (jobs: types.Job<ReqData>[]) => {
        try {
          await onFetch(jobs)
        } finally {
          if (jobs.length) this.#advanceDrain()
        }
      }

      return new Worker<ReqData>({ id: workerId, workId, name, options, resolveInterval, getNextDeferredDelay, fetch: fetchForDrain, onFetch: onFetchForDrain, onError, clock: this.config.clock })
    }

    // Spawn workers based on localConcurrency setting
    for (let i = 0; i < localConcurrency; i++) {
      const workerId = i === 0 ? firstWorkerId : randomUUID({ disableEntropyCache: true })
      const worker = createWorker(workerId, firstWorkerId)

      this.addWorker(worker)
      worker.start()
    }

    return firstWorkerId
  }

  /**
   * Refuses a transactional worker on a queue that configures heartbeats, where the backend cannot
   * carry both.
   *
   * `touch()` refreshes `heartbeat_on` on the claimed row from a pooled connection so the job stays
   * visibly `active` while the handler runs. Under CockroachDB's serializable isolation that write
   * lands above the handler transaction's timestamp and the completion pg-boss runs inside the
   * transaction then cannot write the same row: `40001` WriteTooOldError, every batch. The
   * transaction has already returned rows to the handler, so there is no read timestamp left to
   * refresh and no retry to make in place.
   *
   * Neither half survives being dropped quietly. Skipping the refresh would leave `heartbeat_on`
   * to go stale under a live handler, and `failJobsByHeartbeat` would reclaim exactly the
   * long-running jobs heartbeats exist for, so the batch would roll back and retry forever with
   * nothing in the output to say why. Rejecting at registration says it once, where the
   * configuration is.
   *
   * Only queried on a backend that sets the flag, so `work()` stays off the database everywhere
   * else. A per-job `heartbeatSeconds` can still override a queue that has none, which this call
   * cannot see; #processJobs catches that from the batch itself.
   */
  async #assertTransactionalHeartbeatSupported (name: string) {
    if (!this.config.noTransactionalHeartbeat) return

    // A queue that does not exist yet cannot be read, and work() has never required one. The batch
    // check is the backstop either way.
    const queue = await this.getQueue(name).catch(() => null)

    assert(!queue?.heartbeatSeconds, TRANSACTIONAL_HEARTBEAT_UNSUPPORTED)
  }

  // Each transactional handler in flight holds a pool connection for its own duration, so a pool
  // sized at or below the number of them has nothing left for the fetches, the failures, or
  // maintenance: those wait out connectionTimeoutMillis and then reject. Only measurable for the
  // built-in pool, and a warning rather than an assert, because the ceiling is the operator's call.
  //
  // Emitted only, never persisted. The `warning` table records episodes, and every type in it is
  // deduped, by a flag that clears when the condition does or, for handler_overrun, by an hourly
  // count. This one is an assertion about static
  // configuration with no episode behind it: `max` is fixed for the life of the process, so every
  // later transactional work() call trips it again with a larger `pinned`, and every restart writes
  // the same rows once more. Persisting it would bury the warnings someone actually needs.
  #warnOnTransactionalPoolHeadroom (localConcurrency: number) {
    if (!this.db._pgbdb) return

    const max = this.config.max ?? DEFAULT_POOL_MAX
    const running = [...this.workers.values()].filter(worker => worker.options.transactional).length
    const pinned = running + localConcurrency

    if (pinned < max) return

    emitWarning(this, WARNING_TYPES.transactional_pool_headroom,
      `transactional workers can hold ${pinned} of this pool's ${max} connections while their handlers run, leaving nothing for fetches, failures, or maintenance. Raise max above ${pinned}, or lower localConcurrency.`,
      { type: WARNING_TYPES.transactional_pool_headroom, max, transactionalWorkers: pinned }
    )
  }

  private addWorker (worker: Worker<any>) {
    this.workers.set(worker.id, worker)
  }

  private removeWorker (worker: Worker<any>) {
    this.workers.delete(worker.id)
    this.#drainIdle.delete(worker.id)
    this.#checkDrained()
  }

  private getWorkers () {
    return Array.from(this.workers.values())
  }

  private emitWip (name: string) {
    if (!INTERNAL_QUEUES[name]) {
      const now = this.config.clock.now()

      if (now - this.wipTs > 2000) {
        this.emit(events.wip, this.getWipData())
        this.wipTs = now
      }
    }
  }

  getWipData (options: { includeInternal?: boolean } = {}) {
    const { includeInternal = false } = options

    const data = this.getWorkers()
      .map(i => i.toWipData())
      .filter(i => i.state !== 'stopped' && (!INTERNAL_QUEUES[i.name] || includeInternal))

    return data
  }

  trackCleanup (cleanup: Promise<unknown>): void {
    this.pendingOffWorkCleanups.add(cleanup)
    const settled = () => { this.pendingOffWorkCleanups.delete(cleanup) }
    cleanup.then(settled, settled)
  }

  // Resolves once no cleanup is pending, including any a settling cleanup registers, so a graceful
  // stop() carries on the moment its last worker has stopped.
  async settleCleanups (): Promise<void> {
    while (this.pendingOffWorkCleanups.size > 0) {
      await Promise.allSettled([...this.pendingOffWorkCleanups])
    }
  }

  async offWork (name: string, options: types.OffWorkOptions = { wait: true }): Promise<void> {
    assert(name, 'queue name is required')
    assert(typeof name === 'string', 'queue name must be a string')

    // work() returns only the first spawned worker's id (shared as `workId` across every worker
    // it spawned under localConcurrency), so { id } must match on workId too, otherwise only
    // worker 0 of a localConcurrency > 1 call ever stops, and the rest poll forever with no other
    // way to reach them. i.id is still checked so a specific worker id from getWipData() still
    // targets just that one worker. name is always required so a stray/mismatched id can't stop
    // a worker on a different queue.
    const query = (i: Worker<any>) => i.name === name && (options?.id ? (i.id === options.id || i.workId === options.id) : true)

    // Every match is drained, including one an earlier offWork is already stopping: `wait` promises
    // the caller that current jobs have finished, and that is not weaker because someone else asked
    // first. Worker.stop() is idempotent and removeWorker() is a Map.delete, so overlapping calls
    // converge on the one run promise instead of racing.
    const workers = this.getWorkers().filter(query)

    if (workers.length === 0) {
      return
    }

    const cleanupPromise = Promise.allSettled(
      workers.map(async worker => {
        await worker.stop()
        this.removeWorker(worker)
      }))

    if (options.wait) {
      await cleanupPromise
      this.#cleanupLocalGroupTracking(name)
    } else {
      this.trackCleanup(cleanupPromise)
      cleanupPromise.finally(() => this.#cleanupLocalGroupTracking(name))
    }
  }

  notifyWorker (workerId: string): void {
    this.workers.get(workerId)?.notify()
  }

  /**
   * Runs the registered workers back to back until a pass over all of them finds nothing ready, then
   * resolves with how many jobs they handled. With a queue name, only that queue's workers.
   *
   * The workers do the fetching and settling exactly as they do under work(). drain() only skips
   * their polling delay and watches their fetches: a worker is idle once a fetch it began after the
   * last handled batch comes back empty, and the drain ends when every worker it covers is idle at
   * once. A batch handled by any of them sends the others back for another look, since its handler
   * may have sent jobs to their queues. Deferred jobs, including retries waiting out a backoff, are
   * not ready and are not waited for. A round that handled jobs ends with one flow pass, and the
   * drain runs another round when that pass resolved a parent, which picks up its released children.
   *
   * Overlapping calls each wait for their own idle point and each count what their workers handled
   * while they ran. With timeoutSeconds, the drain resolves at the deadline without waiting for the
   * batches still running, which stop() waits for. The workers keep polling afterwards as usual
   * until they are stopped.
   */
  async drain (nameOrOptions?: string | types.DrainOptions, maybeOptions?: types.DrainOptions): Promise<types.DrainResult> {
    const name = typeof nameOrOptions === 'string' ? nameOrOptions : null
    // drain(undefined, options) is the unnamed form with options, as from a caller passing an
    // optional name through.
    const options = (typeof nameOrOptions === 'string' || nameOrOptions === undefined ? maybeOptions : nameOrOptions) ?? {}
    const { timeoutSeconds } = options

    if (name !== null) Attorney.assertQueueName(name)

    assert(timeoutSeconds === undefined || (typeof timeoutSeconds === 'number' && timeoutSeconds > 0), 'timeoutSeconds must be a number > 0')

    const deadline = timeoutSeconds === undefined ? null : this.config.clock.now() + timeoutSeconds * 1000
    const result: types.DrainResult = { processed: 0, failed: 0, timedOut: false }

    // A parent completed during a round leaves its children blocked until a flow pass releases
    // them. A round that handled jobs ends with one pass, and another round follows when the pass
    // resolved a parent.
    while (true) {
      const remainingMs = deadline === null ? null : deadline - this.config.clock.now()

      if (remainingMs !== null && remainingMs <= 0) {
        result.timedOut = true
        return result
      }

      const round = await this.#drainRound(name, remainingMs)

      result.processed += round.processed
      result.failed += round.failed

      if (round.timedOut || round.processed === 0 || !this.navigator) {
        result.timedOut = round.timedOut
        return result
      }

      if (await this.navigator.resolveNow() === 0) return result
    }
  }

  async #drainRound (name: string | null, timeoutMs: number | null): Promise<types.DrainResult> {
    let closed!: () => void
    const done = new Promise<void>(resolve => { closed = resolve })

    const run: DrainRun = {
      name,
      processed: 0,
      failed: 0,
      timedOut: false,
      closedAt: null,
      close: (timedOut: boolean) => {
        if (run.closedAt !== null) return
        run.closedAt = this.#batchSeq
        run.timedOut = timedOut
        closed()
      }
    }

    this.#drains.add(run)

    const timer = timeoutMs !== null
      ? this.config.clock.setTimeout(() => run.close(true), timeoutMs)
      : null

    try {
      this.#advanceDrain()
      this.#checkDrained()

      await done
    } finally {
      if (timer) this.config.clock.clearTimeout(timer)
      this.#drains.delete(run)
    }

    return { processed: run.processed, failed: run.failed, timedOut: run.timedOut }
  }

  #isDraining (): boolean {
    for (const run of this.#drains) {
      if (run.closedAt === null) return true
    }

    return false
  }

  // Whether a run covers a queue: its own, or every queue but pg-boss's for a run with no name.
  #drainCovers (run: DrainRun, queue: string): boolean {
    return run.name === null ? !INTERNAL_QUEUES[queue] : run.name === queue
  }

  // The workers a run waits on: in its scope, and not stopping.
  #drainWorkers (run: DrainRun): Worker<any>[] {
    return this.getWorkers().filter(worker => this.#drainCovers(run, worker.name) && !worker.stopping && !worker.stopped)
  }

  // Invalidates every idle mark and sends the workers an open run covers to fetch now instead of
  // after their delay. The epoch is shared: a batch outside a run's scope costs that run one extra
  // empty fetch.
  #advanceDrain (): void {
    if (!this.#isDraining()) return

    this.#drainEpoch++

    const woken = new Set<Worker<any>>()

    for (const run of this.#drains) {
      if (run.closedAt !== null) continue

      for (const worker of this.#drainWorkers(run)) woken.add(worker)
    }

    for (const worker of woken) {
      worker.notify()
    }
  }

  #markDrainIdle (workerId: string, epoch: number): void {
    if (epoch !== this.#drainEpoch || !this.#isDraining()) return

    this.#drainIdle.set(workerId, epoch)
    this.#checkDrained()
  }

  // Closes each open run whose workers are all idle in the current epoch.
  #checkDrained (): void {
    for (const run of this.#drains) {
      if (run.closedAt !== null) continue

      const idle = this.#drainWorkers(run).every(worker => this.#drainIdle.get(worker.id) === this.#drainEpoch)

      if (idle) run.close(false)
    }
  }

  #countDrained (queue: string, seq: number, processed: number, failed: number): void {
    for (const run of this.#drains) {
      if ((run.closedAt === null || seq < run.closedAt) && this.#drainCovers(run, queue)) {
        run.processed += processed
        run.failed += failed
      }
    }
  }

  // Whether a queue's `notify` opt-in actually emits a transactional pg_notify. Backends that
  // don't implement LISTEN/NOTIFY (noListenNotify, e.g. CockroachDB) would error on the inlined
  // pg_notify, so the producer falls back to polling-only delivery on those.
  #notifyEnabled (queueNotify: boolean | undefined): boolean {
    return !!queueNotify && !this.config.noListenNotify
  }

  // Wake every worker on a queue so it fetches now instead of waiting out its poll delay, or
  // bring its deferred wake-up timer forward when the payload carries a relative delay (`name|ms`).
  notifyQueue (payload: string): void {
    const sep = payload.indexOf('|')
    const name = sep === -1 ? payload : payload.slice(0, sep)
    const delayMs = sep === -1 ? null : Number(payload.slice(sep + 1))

    for (const worker of this.workers.values()) {
      if (worker.name === name) {
        if (delayMs !== null) {
          worker.notifyDeferred(delayMs)
        } else {
          worker.notify()
        }
      }
    }
  }

  // Gap recovery: after the listener (re)connects, notifications emitted during the
  // outage were missed, so force every worker on a notify-enabled queue to fetch once.
  forceFetchLnWorkers (): void {
    for (const worker of this.workers.values()) {
      if (this.queues?.[worker.name]?.notify) {
        worker.notify()
      }
    }
  }

  async subscribe (event: string, name: string): Promise<void> {
    assert(event, 'Missing required argument')
    assert(name, 'Missing required argument')
    const sql = plans.subscribe(this.config.schema)
    await this.db.executeSql(sql, [event, name])
  }

  async unsubscribe (event: string, name: string): Promise<void> {
    assert(event, 'Missing required argument')
    assert(name, 'Missing required argument')
    const sql = plans.unsubscribe(this.config.schema)
    await this.db.executeSql(sql, [event, name])
  }

  async getSubscriptions (event?: string, limit?: number, after?: Pick<types.Subscription, 'event' | 'name'>): Promise<types.Subscription[]> {
    const limited = limit !== undefined
    const paging = [...(after ? [after.event, after.name] : []), ...(limited ? [limit] : [])]
    const sql = event
      ? plans.getSubscriptionsByEvent(this.config.schema, limited, !!after)
      : plans.getSubscriptions(this.config.schema, limited, !!after)
    const { rows } = await this.db.executeSql(sql, event ? [event, ...paging] : paging)
    return rows
  }

  publish (event: string, data?: object, options?: types.SendOptions): Promise<void>
  async publish (event: string, data?: object, options?: types.SendOptions): Promise<void> {
    assert(event, 'Missing required argument')

    // Counts no jobs of its own: each send() below records the job it creates.
    await this.#telemetry.send('publish', event, 0, () => this.#publish(event, data, options))
  }

  async #publish (event: string, data?: object, options?: types.SendOptions): Promise<void> {
    const sql = plans.getQueuesForEvent(this.config.schema)
    const { rows } = await this.assertDb(options ?? {}).executeSql(sql, [event])

    const results = await Promise.allSettled(rows.map(({ name }) => this.send(name, data, options)))

    const failures = results
      .map((result, index) => ({ result, name: rows[index].name }))
      // A deleted subscriber can still be in the selection, just as a cached send can insert no job.
      .filter((entry): entry is { result: PromiseRejectedResult, name: string } =>
        entry.result.status === 'rejected' && entry.result.reason?.code !== QUEUE_NOT_FOUND)

    if (failures.length > 0) {
      // Each entry names its own queue, so attribution doesn't depend on lining errors[] up with
      // the queue order positionally, and survives two subscribers failing with identical text.
      throw new AggregateError(
        failures.map(({ name, result }) => `${name}: ${result.reason?.message ?? result.reason}`),
        `publish('${event}') failed for ${failures.length} of ${results.length} subscribed queue(s)`
      )
    }
  }

  send (request: types.Request): Promise<string | null>
  send (name: string, data?: object | null, options?: types.SendOptions | null): Promise<string | null>
  async send (...args: any[]): Promise<string | null> {
    const result = Attorney.checkSendArgs(args)

    return await this.createJob(result)
  }

  async sendAfter (name: string, data: object | null, options: types.SendOptions | null, after: Date | string | number): Promise<string | null> {
    options = options ? { ...options } : {}
    options.startAfter = after

    const result = Attorney.checkSendArgs([name, data, options])

    return await this.createJob(result)
  }

  async sendThrottled (name: string, data: object | null, options: types.SendOptions | null, seconds: number, key?: string): Promise<string | null> {
    options = options ? { ...options } : {}
    options.singletonSeconds = seconds
    options.singletonNextSlot = false
    options.singletonKey = key

    const result = Attorney.checkSendArgs([name, data, options])

    return await this.createJob(result)
  }

  async sendDebounced (name: string, data: object | null, options: types.SendOptions | null, seconds: number, key?: string): Promise<string | null> {
    options = options ? { ...options } : {}
    options.singletonSeconds = seconds
    options.singletonNextSlot = true
    options.singletonKey = key

    const result = Attorney.checkSendArgs([name, data, options])

    return await this.createJob(result)
  }

  // Shapes a validated request into the JSON job payload consumed by plans.insertJobs and
  // plans.updateJob. Shared by createJob (send) and update/upsert so all three derive
  // start_after/keep_until/singleton the same way.
  #toJobPayload (name: string, data: object | null, options: types.SendOptions) {
    const {
      id = null,
      priority,
      startAfter,
      singletonKey = null,
      singletonSeconds,
      expireInSeconds,
      deleteAfterSeconds,
      retentionSeconds,
      retryLimit,
      retryDelay,
      retryBackoff,
      retryDelayMax,
      heartbeatSeconds,
      group,
      deadLetter = null
    } = options

    return {
      id,
      name,
      data,
      priority,
      startAfter,
      singletonKey,
      singletonSeconds,
      singletonOffset: 0 as number | undefined,
      groupId: group?.id ?? null,
      groupTier: group?.tier ?? null,
      expireInSeconds,
      deleteAfterSeconds,
      retentionSeconds,
      retryLimit,
      retryDelay,
      retryBackoff,
      retryDelayMax,
      heartbeatSeconds,
      deadLetter
    }
  }

  /**
   * The job fields a schedule's jobs are inserted with, resolved from its data and options as
   * send() resolves them. The cron statement inserts them for every occurrence it sends.
   */
  scheduledJobFields (name: string, data: unknown, options: types.SendOptions = {}) {
    const request = Attorney.checkSendArgs([name, data ?? null, options])

    return this.#toJobPayload(request.name, request.data ?? null, request.options ?? {})
  }

  /**
   * Runs the cron statement that sends schedules' jobs, under the same telemetry as send(), and
   * hands the jobs it inserted to the spies. `build` receives the trace context to store on each job.
   */
  async sendScheduled (count: number, build: (traceContext: TraceCarrier | null) => { text: string, values: unknown[], data: Map<string, unknown> }): Promise<any[]> {
    return this.#telemetry.send('send', null, count, async carrier => {
      const { text, values, data } = build(carrier)
      const { rows } = await this.db.executeSql(text, values)

      if (this.config.__test__enableSpies) {
        for (const row of rows) {
          const spy = row.id ? this.#spies.get(row.name) : undefined
          spy?.addJob(row.id, row.name, (data.get(row.id) ?? {}) as object, 'created')
        }
      }

      return rows
    }, rows => rows.filter(row => row.id).map(row => row.id))
  }

  async createJob (request: types.Request): Promise<string | null> {
    return this.#telemetry.send('send', request.name, 1, carrier => this.#createJob(request, carrier), id => id ? [id] : null)
  }

  async #createJob (request: types.Request, traceContext: TraceCarrier | null): Promise<string | null> {
    const { name, data = null, options = {} } = request
    const { db: wrapper, singletonSeconds, singletonNextSlot } = options

    const job = { ...this.#toJobPayload(name, data, options), __traceContext: traceContext }

    const db = wrapper || this.db

    const { table, policy, notify } = await this.getQueueCache(name)

    if (policy === plans.QUEUE_POLICIES.key_strict_fifo && !job.singletonKey) {
      throw new Error(`${plans.QUEUE_POLICIES.key_strict_fifo} queues require a singletonKey`)
    }

    const insert = (minDelay?: number) => {
      const sql = plans.insertJobs(this.config.schema, { table, name, returnId: true, notify: this.#notifyEnabled(notify), minDelay: minDelay !== undefined })
      const values = [JSON.stringify([job]), ...(minDelay === undefined ? [] : [minDelay])]
      return db.executeSql(sql, values).catch(err => this.#rethrowInsertError(err, [name], !wrapper))
    }

    const { rows: try1 } = await insert()

    if (try1.length === 1) {
      const jobId = try1[0].id
      if (this.config.__test__enableSpies) {
        const spy = this.#spies.get(name)
        if (spy) {
          spy.addJob(jobId, name, data || {}, 'created')
        }
      }
      return jobId
    }

    if (singletonNextSlot) {
      job.singletonOffset = singletonSeconds

      // delay starting by the offset to honor throttling config
      const { rows: try2 } = await insert(this.getDebounceStartAfter(singletonSeconds!, this.timekeeper!.clockSkew))

      if (try2.length === 1) {
        const jobId = try2[0].id
        if (this.config.__test__enableSpies) {
          const spy = this.#spies.get(name)
          if (spy) {
            spy.addJob(jobId, name, data || {}, 'created')
          }
        }
        return jobId
      }
    }

    return null
  }

  // Builds the partial-edit payload for update()/upsert(): ONLY the fields the caller actually
  // supplied end up as keys (undefined is dropped by JSON.stringify), so plans.updateJob leaves
  // every other column untouched. A group counts as one field, so a group without a tier sends null
  // and clears the tier the job had. Compatible with both plans.updateJob ($1 = this object) and
  // plans.insertJobs ($1 = [this object]), whose json_to_recordset treats absent keys as null.
  #toUpdatePayload (data: object | null | undefined, options: types.UpdateOptions) {
    return {
      data,
      priority: options.priority,
      startAfter: options.startAfter,
      retentionSeconds: options.retentionSeconds,
      expireInSeconds: options.expireInSeconds,
      deleteAfterSeconds: options.deleteAfterSeconds,
      retryLimit: options.retryLimit,
      retryDelay: options.retryDelay,
      retryBackoff: options.retryBackoff,
      retryDelayMax: options.retryDelayMax,
      deadLetter: options.deadLetter,
      heartbeatSeconds: options.heartbeatSeconds,
      groupId: options.group?.id,
      groupTier: options.group ? options.group.tier ?? null : undefined,
      id: options.id,
      singletonKey: options.singletonKey
    }
  }

  // Edits the mutable fields of not-yet-active (created/retry) jobs in place, preserving their
  // id/state/singleton identity. Only the fields present in `options` (plus `data` when supplied)
  // are changed; everything else is left as-is. Targets by id or singletonKey; never inserts.
  // Returns the ids that were updated ([] when nothing matched, missing or already active).
  update (request: types.UpdateRequest): Promise<types.UpdateResponse>
  update (name: string, data: object | null | undefined, options?: types.UpdateOptions): Promise<types.UpdateResponse>
  async update (...args: any[]): Promise<types.UpdateResponse> {
    const request = Attorney.checkUpdateArgs(args)
    const { name, data } = request
    const opts = (request.options ?? {}) as types.UpdateOptions

    Attorney.assertQueueName(name)
    const db = this.assertDb(opts)
    const { table, notify } = await this.getQueueCache(name)

    const by = opts.id ? 'id' : 'singletonKey'
    const match = opts.match ?? 'newest'
    const payload = JSON.stringify(this.#toUpdatePayload(data, opts))

    const sql = plans.updateJob(this.config.schema, table, name, by, match, this.#notifyEnabled(notify))
    const { rows } = await db.executeSql(sql, [payload])

    const jobs = rows.map(row => row.id)
    return { jobs, updated: jobs.length }
  }

  // update-or-insert by id or singletonKey: edit the matching pre-active job(s) in place,
  // otherwise insert a fresh job. Runs update-first (policy-independent match), inserting only
  // when nothing matched; a deduped insert (lost the race to a concurrent writer, or an id that
  // collides with an existing non-pre-active job) falls back to one more update. See docs for
  // the ordering rationale.
  upsert (request: types.UpdateRequest): Promise<types.UpsertResponse>
  upsert (name: string, data: object | null | undefined, options?: types.UpdateOptions): Promise<types.UpsertResponse>
  async upsert (...args: any[]): Promise<types.UpsertResponse> {
    const request = Attorney.checkUpdateArgs(args, { upsert: true })
    Attorney.assertQueueName(request.name)

    // Only an insert counts as a send, and only an inserted job stores the trace context: an
    // updated job keeps the trace of the send that created it.
    return this.#telemetry.send('upsert', request.name, result => result.inserted, carrier => this.#upsert(request, carrier), result => result.jobs)
  }

  async #upsert (request: types.Request, traceContext: TraceCarrier | null): Promise<types.UpsertResponse> {
    const { name, data } = request
    const opts = (request.options ?? {}) as types.UpdateOptions

    const db = this.assertDb(opts)
    const { table, policy, notify } = await this.getQueueCache(name)

    const by = opts.id ? 'id' : 'singletonKey'
    const match = opts.match ?? 'newest'

    // The insert-on-miss path needs a singletonKey on key_strict_fifo queues (a keyless job would
    // violate the queue's check constraint), so reject upfront, including the id-target case.
    if (policy === plans.QUEUE_POLICIES.key_strict_fifo && !opts.singletonKey) {
      throw new Error(`${plans.QUEUE_POLICIES.key_strict_fifo} queues require a singletonKey`)
    }

    const notifyEnabled = this.#notifyEnabled(notify)
    const updateSql = plans.updateJob(this.config.schema, table, name, by, match, notifyEnabled)
    const insertSql = plans.insertJobs(this.config.schema, { table, name, returnId: true, notify: notifyEnabled, upsertByKey: by === 'singletonKey' })

    const job = this.#toUpdatePayload(data, opts)
    const updatePayload = JSON.stringify(job)
    const insertPayload = JSON.stringify([{ ...job, __traceContext: traceContext }])

    // The catch is outside the transaction: a deferred q_fkey reports at its COMMIT.
    const attempt = () => this.ensureTransaction(db, async (tx) => {
      const { rows: updated } = await tx.executeSql(updateSql, [updatePayload])
      if (updated.length) {
        const jobs = updated.map(row => row.id)
        return { jobs, updated: jobs.length, inserted: 0 }
      }

      const { rows: inserted } = await tx.executeSql(insertSql, [insertPayload])
      if (inserted.length) {
        const jobs = inserted.map(row => row.id)
        return { jobs, updated: 0, inserted: jobs.length }
      }

      // The insert was skipped by ON CONFLICT (a concurrent send/upsert won the race); the
      // conflicting row is now visible, so edit it.
      const { rows: retry } = await tx.executeSql(updateSql, [updatePayload])
      const jobs = retry.map(row => row.id)
      return { jobs, updated: jobs.length, inserted: 0 }
    }).catch(err => this.#rethrowInsertError(err, [name], !opts.db))

    // Where every transaction is serializable (CockroachDB), two upserts of one key that both miss
    // conflict and one fails with 40001, rather than waiting on job_i13 as under READ COMMITTED. The
    // transaction is pg-boss's own unless the caller passed a db, so the upsert runs again and finds
    // the other's job. A caller's transaction is theirs to retry.
    let result: types.UpsertResponse
    for (let attempts = 1; ; attempts++) {
      try {
        result = await attempt()
        break
      } catch (err: any) {
        if (opts.db || err?.code !== SERIALIZATION_FAILURE || attempts === UPSERT_ATTEMPTS) throw err
      }
    }

    // Track inserted (newly created) jobs for spies, matching createJob/insert. Runs after the
    // transaction commits so a rolled-back insert never leaves a phantom spy entry.
    if (result.inserted && this.config.__test__enableSpies) {
      const spy = this.#spies.get(name)
      if (spy) {
        for (const id of result.jobs) {
          spy.addJob(id, name, data || {}, 'created')
        }
      }
    }

    return result
  }

  async insert (
    name: string,
    jobs: types.JobInsert[],
    // __singletonSlots is the cron pass's own opt-in, not a documented insert option: it lets a job
    // name the throttle slot it is filed in, which is how a scheduled occurrence pins its slot to
    // the occurrence rather than to insert time. Without it the column is neither declared in the
    // statement nor kept on the objects below, so this stays the raw path it has always been.
    options: types.InsertOptions & { __singletonSlots?: boolean } = {}
  ) {
    assert(Array.isArray(jobs), 'jobs argument should be an array')

    return this.#telemetry.send('insert', name, jobs.length, carrier => this.#insert(name, jobs, options, carrier))
  }

  async #insert (
    name: string,
    jobs: types.JobInsert[],
    options: types.InsertOptions & { __singletonSlots?: boolean },
    traceContext: TraceCarrier | null
  ) {
    const slots = options.__singletonSlots === true

    const seenIds = new Set<string>()
    for (const job of jobs) {
      if (job.id != null) {
        if (seenIds.has(job.id)) {
          throw new Error(`duplicate job id in insert batch: ${job.id}`)
        }
        seenIds.add(job.id)
      }

      // insert() otherwise skips Attorney on purpose (it is the raw, high-volume path), but an
      // invalid group is worth rejecting here: send() already throws on it, and an empty-string
      // group.id would silently become a real concurrency group named '' once persisted.
      Attorney.validateGroupConfig(job)
    }

    const { table, policy, notify } = await this.getQueueCache(name)

    if (policy === plans.QUEUE_POLICIES.key_strict_fifo) {
      for (const job of jobs) {
        if (!job.singletonKey) {
          throw new Error(`${plans.QUEUE_POLICIES.key_strict_fifo} queues require a singletonKey`)
        }
      }
    }

    const spy = this.config.__test__enableSpies ? this.#spies.get(name) : undefined

    // insertJobs ends in ON CONFLICT DO NOTHING, so skipped rows shift the returned rows out of
    // alignment with the input jobs. A positional rows[i] <-> jobs[i] pairing attributes the wrong
    // data to the wrong id. When a spy is watching, assign every job an explicit id up front (the
    // insert COALESCEs id, so this is equivalent to letting the DB generate one) and index data by
    // id, so returned rows can be matched back to their job regardless of any conflicts.
    const dataById = spy ? new Map<string, unknown>() : undefined

    const insertPayload = jobs.map(j => {
      const {
        blocked,
        blocking,
        pendingDependencies,
        group,
        __singletonSlot,
        ...rest
      } = j as types.JobInsert & { blocked?: unknown, blocking?: unknown, pendingDependencies?: unknown, __singletonSlot?: string }

      // Overwrites any __traceContext the caller passed.
      Object.assign(rest, { __traceContext: traceContext })

      // Reattached only for the caller that asked for the column, so a public insert() drops the
      // field rather than handing an unvalidated value to a timestamp cast.
      if (slots && __singletonSlot !== undefined) {
        Object.assign(rest, { __singletonSlot })
      }

      // Flatten group to the column names insertJobs' json_to_recordset declares, matching
      // send()/upsert()/flow(). Assigned only when a group is present: those same raw column
      // names are accepted by the recordset directly, and unconditional keys would overwrite
      // them with undefined, silently breaking anyone who passed groupId/groupTier as a
      // workaround while insert() was dropping `group` entirely.
      if (group) {
        Object.assign(rest, { groupId: group.id, groupTier: group.tier })
      }

      // insert() otherwise skips Attorney, but a zone-less date time string still has to be pinned
      // to UTC: without it the same string resolves in the database session's TimeZone here while
      // resolving as UTC through send(), so one API would schedule a different instant than the other.
      if (typeof rest.startAfter === 'string') {
        rest.startAfter = Attorney.pinZonelessDateTime(rest.startAfter)
      }

      if (dataById) {
        // Best-effort spy bookkeeping, only reached when __test__enableSpies is set (a test-intended
        // opt-in, off by default). The id we assign here is exactly what the DB would otherwise
        // COALESCE in, so generating it client-side is harmless, and if randomUUID ever fell short,
        // only spy attribution would degrade, never the insert itself.
        rest.id ??= randomUUID()
        dataById.set(rest.id, j.data ?? {})
      }

      return rest
    })

    const db = this.assertDb(options)

    // Return IDs if spy is active for this queue (needed for job tracking)
    const returnId = !!spy || !!options.returnId

    const sql = plans.insertJobs(this.config.schema, { table, name, returnId, notify: this.#notifyEnabled(notify), slots })

    const { rows } = await db.executeSql(sql, [JSON.stringify(insertPayload)]).catch(err => this.#rethrowInsertError(err, [name], !options.db))

    if (rows.length) {
      if (spy) {
        // dataById is populated for every job when a spy is active
        for (const row of rows) {
          spy.addJob(row.id, name, dataById!.get(row.id) as object, 'created')
        }
      }
      return rows.map((i): string => i.id)
    }

    return null
  }

  async flow (jobs: types.FlowJob[], options: types.ConnectionOptions = {}): Promise<Record<string, string>> {
    Attorney.validateFlowJobs(jobs)

    const queues = new Set(jobs.map(job => job.name))
    const destination = queues.size === 1 ? jobs[0].name : null

    return this.#telemetry.send('flow', destination, jobs.length, carrier => this.#flow(jobs, options, carrier), refToId => Object.values(refToId))
  }

  async #flow (jobs: types.FlowJob[], options: types.ConnectionOptions, traceContext: TraceCarrier | null): Promise<Record<string, string>> {
    // validate and normalize each job's options the same way send()/insert() do
    const flowJobs = jobs.map(job => ({
      ...job,
      options: Attorney.checkSendArgs([{ name: job.name, data: job.data, options: job.options }]).options
    }))

    const refToId: Record<string, string> = {}
    for (const job of flowJobs) {
      refToId[job.ref] = job.options?.id ?? randomUUID()
    }

    const refToJob = new Map(flowJobs.map(job => [job.ref, job]))
    const dependencyCountByRef = new Map<string, number>()
    const parentRefs = new Set<string>()
    const depRows: { child_name: string, child_id: string, parent_name: string, parent_id: string }[] = []

    for (const job of flowJobs) {
      const dependsOn = [...new Set(job.dependsOn ?? [])]
      dependencyCountByRef.set(job.ref, dependsOn.length)

      for (const depRef of dependsOn) {
        const parentJob = refToJob.get(depRef)!
        parentRefs.add(depRef)
        depRows.push({
          child_name: job.name,
          child_id: refToId[job.ref],
          parent_name: parentJob.name,
          parent_id: refToId[depRef]
        })
      }
    }

    const byQueue = new Map<string, typeof flowJobs>()
    for (const job of flowJobs) {
      const group = byQueue.get(job.name) || []
      group.push(job)
      byQueue.set(job.name, group)
    }

    // Build one self-contained, parameter-less statement list so the whole flow
    // commits atomically in a single executeSql call, regardless of db adapter.
    // Each insert is guarded so a skipped row (ON CONFLICT) aborts the transaction.
    const statements: string[] = []

    for (const [queueName, queueJobs] of byQueue) {
      const { table, notify } = await this.getQueueCache(queueName)

      const insertPayload = queueJobs.map(j => {
        const dependencyCount = dependencyCountByRef.get(j.ref) ?? 0
        return {
          id: refToId[j.ref],
          name: queueName,
          data: j.data ?? null,
          priority: j.options?.priority,
          startAfter: j.options?.startAfter,
          singletonKey: j.options?.singletonKey ?? undefined,
          singletonSeconds: j.options?.singletonSeconds,
          groupId: j.options?.group?.id ?? undefined,
          groupTier: j.options?.group?.tier ?? undefined,
          expireInSeconds: j.options?.expireInSeconds,
          deleteAfterSeconds: j.options?.deleteAfterSeconds,
          retentionSeconds: j.options?.retentionSeconds,
          retryLimit: j.options?.retryLimit,
          retryDelay: j.options?.retryDelay,
          retryBackoff: j.options?.retryBackoff,
          retryDelayMax: j.options?.retryDelayMax,
          heartbeatSeconds: j.options?.heartbeatSeconds,
          deadLetter: j.options?.deadLetter ?? undefined,
          blocked: dependencyCount > 0 || undefined,
          blocking: parentRefs.has(j.ref) || undefined,
          pendingDependencies: dependencyCount || undefined,
          __traceContext: traceContext
        }
      })

      statements.push(plans.insertFlowJobs(this.config.schema, { table, name: queueName }, insertPayload))

      // Wake workers for notify-enabled queues. Runs in the same transaction as the
      // inserts above, so it commits atomically. Blocked children and future-dated roots
      // are harmless: the fetch query filters them out, so a wake just triggers one fetch
      // that picks up whatever roots are immediately runnable.
      if (this.#notifyEnabled(notify)) {
        statements.push(plans.notifyQueue(this.config.schema, queueName))
      }
    }

    if (depRows.length > 0) {
      statements.push(plans.insertDependencies(this.config.schema, depRows))
    }

    // When the caller provides a db they own the transaction; otherwise wrap the
    // statements so they run atomically as a single round-trip on any adapter.
    const db = options.db ?? this.db
    const sql = options.db ? statements.join(';\n') : plans.transaction(statements)

    try {
      await db.executeSql(sql)
    } catch (err) {
      await this.#rethrowInsertError(err, [...byQueue.keys()], !options.db)
    }

    // Recorded after the insert because a rejected flow creates no jobs.
    if (this.config.__test__enableSpies) {
      for (const job of flowJobs) {
        this.#spies.get(job.name)?.addJob(refToId[job.ref], job.name, (job.data ?? {}) as object, 'created')
      }
    }

    return refToId
  }

  getDebounceStartAfter (singletonSeconds: number, clockOffset: number) {
    const debounceInterval = singletonSeconds * 1000

    const now = this.config.clock.now() + clockOffset

    const slot = Math.floor(now / debounceInterval) * debounceInterval

    // prevent startAfter=0 during debouncing
    let startAfter = (singletonSeconds - Math.floor((now - slot) / 1000)) || 1

    if (singletonSeconds > 1) {
      startAfter++
    }

    return startAfter
  }

  // A DeprecationWarning rather than a pg-boss `warning` event, because the two answer different
  // questions. Every `warning` type is a database or queue health condition an operator watches and
  // acts on; this is a code change a developer has to make, and what they need is the call site.
  // process.emitWarning gives them that: --trace-deprecation prints the stack to the offending
  // fetch()/work(), --throw-deprecation fails a build on it, --no-deprecation silences it.
  //
  // Only fires when the option is explicitly disabled: work() forwards both keys with their
  // defaults on every poll, so testing for presence would warn on every fetch in the process.
  #warnDeprecatedFetchOptions (options: types.FetchOptions) {
    for (const option of DEPRECATED_FETCH_OPTIONS) {
      if (options[option] === false && !this.#warnedFetchOptions.has(option)) {
        this.#warnedFetchOptions.add(option)
        process.emitWarning(
          `${option}: false is deprecated and now ignored. Jobs are always fetched in priority and creation order. Remove it; it will be rejected in the next major.`,
          'DeprecationWarning',
          DEPRECATED_FETCH_OPTIONS_CODE
        )
      }
    }
  }

  fetch<T>(name: string): Promise<types.Job<T>[]>
  fetch<T>(name: string, options: types.FetchOptions & { includeMetadata: true }): Promise<types.JobWithMetadata<T>[]>
  fetch<T>(name: string, options: types.FetchOptions): Promise<types.Job<T>[]>
  async fetch<T = object> (name: string, options: types.FetchOptions = {}): Promise<types.Job<T>[]> {
    options = Attorney.checkFetchArgs(name, options)

    return this.#telemetry.receive(name, () => this.#fetch<T>(name, options), job => this.#traceContexts.get(job))
  }

  // `localGroups` comes from a worker with localGroupConcurrency. It carries the worker's local
  // limits and the jobs the worker holds per group. The fetch needs both, and the database cannot count them.
  async #fetch<T> (name: string, options: types.FetchOptions, localGroups?: LocalGroups, attempt = 1): Promise<types.Job<T>[]> {
    this.#warnDeprecatedFetchOptions(options)

    const db = this.assertDb(options)

    const { table, policy, notify } = await this.getQueueCache(name)

    const fetchOptions = {
      ...options,
      schema: this.config.schema,
      table,
      name,
      policy,
      limit: options.batchSize || 1,
      includeTraceContext: this.#telemetry.enabled,
      localGroupTiers: localGroupTiers(localGroups?.config, localGroups?.active)
    }

    // key_strict_fifo reads its key heads from job_i10 before any group filter. A skipped group's
    // backlog never slows that read. Inside a caller's db the fetch stays one statement. That keeps a
    // caller's db from holding a committed claim after a failed second statement.
    const grouped = policy !== plans.QUEUE_POLICIES.key_strict_fifo && !options.db &&
      (options.groupConcurrency != null || (options.ignoreGroups?.length ?? 0) > 0 || fetchOptions.localGroupTiers != null)

    let rows = grouped
      ? await this.#fetchGrouped(db, fetchOptions, localGroups)
      : await this.#runFetch(db, plans.fetchNextJob(fetchOptions, this.config.noSkipLocked))

    // The fetch statement cannot see a concurrent claim until it commits. This count runs after
    // ours committed, so of two racing fetches at least the later count sees both and gives back,
    // before any handler runs.
    if (options.groupConcurrency != null && rows.some(row => row.groupId)) {
      const config: types.GroupConcurrencyConfig = typeof options.groupConcurrency === 'number' ? { default: options.groupConcurrency } : options.groupConcurrency
      const { rows: counts } = await db.executeSql(plans.getActiveGroupCounts(this.config.schema, table), [name, rows.map(row => row.groupId).filter(Boolean)])
      const active = new Map(counts.map(row => [row.group_id, Number(row.count)]))
      const excessIds: string[] = []

      // From the end of the batch, so where rows come back in claim order the first-ranked are kept.
      for (const row of [...rows].reverse()) {
        const count = active.get(row.groupId) ?? 0
        if (count > (config.tiers?.[row.groupTier] ?? config.default)) {
          excessIds.push(row.id)
          active.set(row.groupId, count - 1)
        }
      }

      if (excessIds.length > 0) {
        const givenBack = await this.#giveBack(name, excessIds, db)
        rows = rows.filter(row => !givenBack.has(row.id))

        // Fetches that raced can all give back. A random pause before trying again lets one win.
        // Not inside the caller's db: the jobs just given back are its own, so it would claim them again.
        if (rows.length === 0 && attempt < 3 && !options.db) {
          await delay(Math.random() * 50)
          return this.#fetch(name, options, localGroups, attempt + 1)
        }

        // Every racing fetch may have given its jobs back. Restoring them sends no NOTIFY.
        // Ask for another round before the free slot waits out the polling interval. A batch
        // that kept other jobs asks too, because its given-back jobs wait the same way.
        if (givenBack.size > 0) {
          if (this.#notifyEnabled(notify)) {
            await db.executeSql(plans.notifyQueue(this.config.schema, name))
          }

          // A caller's transaction has not committed the restore. Skip the local wake.
          // resumeQueue() notifies after its own statement has committed.
          if (!options.db) {
            this.notifyQueue(name)
          }
        }
      }
    }

    for (const row of rows) {
      // A db adapter may hand jsonb back unparsed.
      const carrier = typeof row.__traceContext === 'string' ? JSON.parse(row.__traceContext) : row.__traceContext
      delete row.__traceContext
      if (carrier) this.#traceContexts.set(row, carrier)
    }

    // Even a minimal fetch (JOB_COLUMNS_MIN) returns numeric fields like expireInSeconds and
    // heartbeatSeconds, so normalize regardless of includeMetadata.
    return this.#numericJobFields(rows) as types.Job<T>[]
  }

  async #runFetch (db: types.IDatabase, query: plans.SqlQuery): Promise<any[]> {
    try {
      const result = await db.executeSql(query.text, query.values)
      return result?.rows || []
    } catch (err: any) {
      // A unique-constraint violation (SQLSTATE 23505) from a policy or singleton index means a
      // concurrent fetch won the same slot. Such a violation counts as an empty fetch.
      //
      // A deadlock (40P01) is the same race over two or more keys. A batch claim on a singleton or
      // stately queue writes each key's active slot in the order its plan visits the rows. On a
      // small queue the plan can visit them in id order. Two batches can then take the same keys in
      // opposite orders and wait on each other. Postgres rolls one back, and that fetch claimed
      // nothing. On pg-boss's own pool it counts as an empty fetch too. A caller's db gets the error,
      // because the deadlock aborted the caller's transaction.
      //
      // Any other error (a DB outage, a malformed query) is rethrown. Swallowing it turned every
      // failed fetch into a silent [] with no error event, indistinguishable from an empty queue.
      // Rethrowing routes it to the worker's onError (emits `error`) or to a direct caller.
      if (isUniqueViolation(err)) return []
      if (isDeadlock(err) && db === this.db) return []
      throw err
    }
  }

  /**
   * A fetch with a group option, on pg-boss's own pool. Step one claims from a bounded window of the
   * waiting jobs. When the group filters left that window short, the group hop fetches the rest of the
   * batch. The hop passes over a skipped group's backlog in one index seek. Once per
   * GROUP_FETCH_FULL_SCAN_MS per queue and priority range (see fullScanKey), today's full scan runs in place of the hop. That claims an
   * ungrouped job that sits past the window. A full scan that claims an ungrouped job runs again on
   * the next short fetch. It also runs whenever the window fell short for another reason, or
   * job_i18 is not valid yet on this table.
   */
  async #fetchGrouped (db: types.IDatabase, options: plans.FetchJobOptions, localGroups?: LocalGroups): Promise<any[]> {
    const { limit } = options
    const noSkipLocked = this.config.noSkipLocked === true
    const windowSize = Math.max(GROUP_FETCH_MIN_WINDOW, 4 * limit)

    const first = await this.#runFetch(db, plans.fetchGroupWindow(options, noSkipLocked, windowSize))
    const status = first[0] && { ...first[0] }
    const jobs = withoutStatusColumns(first, ['__locked', '__read', '__filtered', '__index_ready'])

    // A full lock step means the batch filled or the group cap trimmed it, as in fetchNextJob. A
    // window with fewer rows than its size held every waiting job.
    if (!status || status.__locked >= limit || status.__read < windowSize) return jobs

    const rest: plans.FetchJobOptions = { ...options, limit: limit - jobs.length }
    let local: Pick<plans.GroupHopOptions, 'localMaxLimit' | 'localActive'> = {}

    // Step one's claims are not in the worker's counts yet. Without them, the second step would
    // claim jobs past a group's local limit that the worker then restores.
    if (localGroups) {
      // Read again here. The map captured before step one is replaced when its last group drops to
      // zero, and a claim or completion during step one lands in the new map.
      const active = new Map(this.#localGroupActive.get(options.name))

      for (const job of jobs) {
        if (job.groupId) active.set(job.groupId, (active.get(job.groupId) ?? 0) + 1)
      }

      rest.ignoreGroups = [...active].filter(([, count]) => count >= localGroups.maxLimit).map(([groupId]) => groupId)
      rest.localGroupTiers = localGroupTiers(localGroups.config, active)
      local = { localMaxLimit: localGroups.maxLimit, localActive: Object.fromEntries(active) }
    }

    try {
      return jobs.concat(await this.#fetchGroupedRest(db, rest, status, local))
    } catch (err) {
      if (!jobs.length) throw err

      // Step one's claims have committed. Throwing here would leave them active with no worker until
      // they expire. They are handed out instead, and the error is reported. Node throws an `error`
      // event nobody listens for, which would strand them the same way.
      try {
        this.emit(events.error, { ...(err as Error), message: (err as Error).message, stack: (err as Error).stack, queue: options.name })
      } catch {}

      return jobs
    }
  }

  // Runs the second statement of a group fetch. That is the group hop, or today's full scan.
  async #fetchGroupedRest (db: types.IDatabase, rest: plans.FetchJobOptions, status: any, local: Pick<plans.GroupHopOptions, 'localMaxLimit' | 'localActive'>): Promise<any[]> {
    const { name } = rest
    const noSkipLocked = this.config.noSkipLocked === true
    const now = this.config.clock.now()
    const hop = status.__filtered > 0 && status.__index_ready === true
    const scanKey = fullScanKey(rest)
    const fullScanDue = now - (this.#groupFullScanAt.get(scanKey) ?? -Infinity) >= GROUP_FETCH_FULL_SCAN_MS

    if (!hop || fullScanDue) {
      // Set before the scan runs. Concurrent fetches in this process then take the hop, and a scan
      // that keeps failing runs at most once a minute.
      this.#groupFullScanAt.set(scanKey, now)
      const rows = await this.#runFetch(db, plans.fetchNextJob(rest, noSkipLocked))

      // More ungrouped jobs can wait behind the one claimed. The hop never reads them.
      if (rows.some(row => row.groupId == null)) this.#groupFullScanAt.delete(scanKey)

      return rows
    }

    const cursor = this.#groupHopCursors.get(name) ?? null
    const rows = await this.#runFetch(db, plans.fetchGroupHop(rest, noSkipLocked, { cursor, maxGroups: GROUP_FETCH_MAX_GROUPS, maxVisits: GROUP_FETCH_MAX_VISITS, ...local }))
    const nextCursor = rows[0]?.__cursor

    if (nextCursor != null) this.#groupHopCursors.set(name, nextCursor)

    return withoutStatusColumns(rows, ['__cursor'])
  }

  // Returns the ids that went back to created. A policy index can refuse a job its way back (a
  // stately key whose created slot filled after the claim), and one refusal fails the whole
  // statement, so on 23505 each id is tried alone and only the refused ones stay active and run.
  // Inside a caller's transaction the first 23505 aborts it (25P02), and everything left runs.
  async #giveBack (name: string, ids: string[], db: types.IDatabase): Promise<Set<string>> {
    try {
      await this.restore(name, ids, { db })
      return new Set(ids)
    } catch (err: any) {
      if (!isUniqueViolation(err)) throw err
    }

    const givenBack = new Set<string>()

    if (ids.length === 1) return givenBack

    for (const id of ids) {
      try {
        await this.restore(name, id, { db })
        givenBack.add(id)
      } catch (err: any) {
        if (err?.code === '25P02') break
        if (!isUniqueViolation(err)) throw err
      }
    }

    return givenBack
  }

  // The id argument of the calls that settle or refresh a claim. Jobs passed as { id, retryCount }
  // (what fetch() and work() hand out) come back with their attempts, which fence the call to the
  // attempt that was fetched (plans.attemptFence). Plain ids come back without, and are not fenced.
  private mapAttemptArg (id: string | string[] | types.JobAttempt | types.JobAttempt[], funcName: string): { ids: string[], attempts?: number[] } {
    assert(id, `${funcName}() requires an id`)

    const items: (string | types.JobAttempt)[] = Array.isArray(id) ? id : [id]

    assert(items.length, `${funcName}() requires an id`)

    if (items.every(item => typeof item === 'string')) {
      return { ids: (Array.isArray(id) ? items.slice() : items) as string[] }
    }

    const jobs = items as types.JobAttempt[]

    assert(jobs.every(job => job && typeof job === 'object' && typeof job.id === 'string' && Number.isInteger(job.retryCount) && job.retryCount >= 0),
      `${funcName}() requires either ids or jobs with an id and an integer retryCount, not a mix`)

    return { ids: jobs.map(job => job.id), attempts: jobs.map(job => job.retryCount) }
  }

  private mapCompletionIdArg (id: string | string[], funcName: string) {
    const errorMessage = `${funcName}() requires an id`

    assert(id, errorMessage)

    const ids = Array.isArray(id) ? id : [id]

    assert(ids.length, errorMessage)

    return ids
  }

  private mapCompletionDataArg (data?: unknown) {
    if (data === null || typeof data === 'undefined' || typeof data === 'function') { return null }

    const result = stringify((typeof data === 'object' && !Array.isArray(data))
      ? data
      : { value: data })

    // An object's toJSON() can return something else. A Date or a URL becomes a string here.
    // jsonb refuses a NUL and half of a surrogate pair. An error message can hold either, and a
    // refused fail() would leave the job active until it expires.
    return toStorableJson((typeof result === 'object' && !Array.isArray(result))
      ? result
      : { value: result })
  }

  private mapCommandResponse (ids: string[], result: { rows: any[] } | null): types.CommandResponse {
    return {
      jobs: ids,
      requested: ids.length,
      affected: result && result.rows ? parseInt(result.rows[0].count) : 0,
      // The settle statements and touch() aggregate the ids they touched beside the count; the
      // mutators that share this mapper without doing so (resume, restore, retry) leave it unset, so
      // it stays optional and #trackHandlerSettle falls back to the count when it is absent.
      settled: result?.rows?.[0]?.ids
    }
  }

  // Fenced to the fetched attempt (plans.attemptFence) when `id` carries jobs, as the worker's own
  // settles do, or when a transactional handler settles its own batch through its transaction.
  async complete (name: string, id: string | string[] | types.JobAttempt | types.JobAttempt[], data?: object | null, options: types.CompleteOptions = {}) {
    Attorney.assertQueueName(name)
    const db = this.assertDb(options)
    const { ids, attempts: fetched } = this.mapAttemptArg(id, 'complete')
    const attempts = this.#handlerAttempts(name, options, ids, fetched)

    return this.#telemetry.settle('complete', name, ids, async () => {
      const { table } = await this.getQueueCache(name)
      const outputData = this.mapCompletionDataArg(data)

      let response: types.CommandResponse

      // noMultiMutationCte: split the dependency-unblocking into a separate statement to
      // avoid CockroachDB's multi-mutation CTE limitation (completeJobs updates two tables).
      if (this.config.noMultiMutationCte) {
        response = await this.completeDistributed(name, ids, outputData, table, db, options.includeQueued, attempts)
      } else {
        const sql = plans.completeJobs(this.config.schema, table, options.includeQueued, attempts)
        const result = await db.executeSql(sql, attempts ? [name, ids, outputData, plans.attemptPairs(ids, attempts)] : [name, ids, outputData])
        response = this.mapCommandResponse(ids, result)
      }

      await this.#trackHandlerSettle(name, options, response)

      return response
    })
  }

  // Distributed complete/fail need several statements run atomically. When we own the pooled
  // connection we pin a single client via withTransaction(); when the caller supplied their own
  // db (options.db) we run the statements inline so they compose inside the caller's transaction
  // rather than issuing a BEGIN/COMMIT that would commit or roll back their outer work.
  private async ensureTransaction<T> (db: types.IDatabase, fn: (tx: types.IDatabase) => Promise<T>): Promise<T> {
    if (db === this.db && this.db._pgbdb) {
      return this.db.withTransaction(fn)
    }

    return fn(db)
  }

  private async completeDistributed (name: string, ids: string[], outputData: any, table: string, db: types.IDatabase, includeQueued?: boolean, attempts?: plans.Attempts): Promise<types.CommandResponse> {
    // Dependency unblocking is handled out of band by the background resolver (Navigator), so
    // completion is a single statement on every backend.
    const sql = plans.completeJobsDistributed(this.config.schema, table, includeQueued, attempts)
    const { rows } = await db.executeSql(sql, attempts ? [name, ids, outputData, plans.attemptPairs(ids, attempts)] : [name, ids, outputData])
    return { jobs: ids, requested: ids.length, affected: rows.length, settled: rows.map(row => row.id) }
  }

  // Fenced to the fetched attempt as in complete().
  async fail (name: string, id: string | string[] | types.JobAttempt | types.JobAttempt[], data?: any, options: types.ConnectionOptions = {}) {
    Attorney.assertQueueName(name)
    const db = this.assertDb(options)
    const { ids, attempts: fetched } = this.mapAttemptArg(id, 'fail')
    const attempts = this.#handlerAttempts(name, options, ids, fetched)

    return this.#telemetry.settle('fail', name, ids, async () => {
      const { table, policy } = await this.getQueueCache(name)
      const fifo = policy === plans.QUEUE_POLICIES.key_strict_fifo
      const outputData = this.mapCompletionDataArg(data)

      let response: types.CommandResponse

      // noMultiMutationCte: use separate queries to avoid CockroachDB's multi-mutation CTE limitation.
      // The delete and re-insert run in a single transaction (see ensureTransaction) so the
      // job cannot be lost between the two statements.
      if (this.config.noMultiMutationCte) {
        response = await this.failDistributed(name, ids, outputData, table, db, attempts, fifo)
      } else {
        const sql = plans.failJobsById(this.config.schema, table, attempts, fifo)
        const result = await db.executeSql(sql, attempts ? [name, ids, outputData, plans.attemptPairs(ids, attempts)] : [name, ids, outputData])
        response = this.mapCommandResponse(ids, result)
      }

      await this.#trackHandlerSettle(name, options, response)

      return response
    })
  }

  private async failDistributed (name: string, ids: string[], outputData: any, table: string, db: types.IDatabase, attempts?: plans.Attempts, fifo?: boolean): Promise<types.CommandResponse> {
    // CockroachDB doesn't support multi-mutation CTEs, but does support transactions, so the
    // delete + re-insert is split into separate statements run atomically.
    return this.ensureTransaction(db, async (tx) => {
      // Step 1: Select jobs to fail
      const selectQuery = plans.selectJobsToFailById(this.config.schema, table, attempts, fifo)
      const { rows: jobs } = await tx.executeSql(selectQuery.text, attempts ? [name, ids, plans.attemptPairs(ids, attempts)] : [name, ids])

      if (jobs.length === 0) {
        return { jobs: ids, requested: ids.length, affected: 0, settled: [] }
      }

      // Step 2: Delete the jobs the select matched, not every id asked about. The re-insert below
      // only restores the selected rows, so deleting by the requested ids would drop any of them
      // the select skipped (an already completed or cancelled job) for good.
      const deleteQuery = plans.deleteJobsToFail(this.config.schema, table)
      await tx.executeSql(deleteQuery.text, [name, jobs.map(job => job.id)])

      // Step 3: Re-insert jobs with updated state
      const count = await this.reinsertFailedJobs(tx, table, jobs, outputData)

      return { jobs: ids, requested: ids.length, affected: count, settled: jobs.map(job => job.id) }
    })
  }

  // Distributed equivalents of the supervisor's failJobsByTimeout/failJobsByHeartbeat maintenance.
  // Those use the multi-mutation failJobs() CTE, which CockroachDB rejects, so on a distributed
  // database we select the expired/timed-out jobs, delete them, and re-insert as retry/failed in a
  // single transaction (the same split as failDistributed), a batch of at most `limit` jobs per call.
  // Always run on the pooled connection.
  async failJobsByTimeoutDistributed (table: string, queues: string[], limit?: number): Promise<number> {
    const select = plans.selectJobsToFailByTimeout(this.config.schema, table, queues, limit)
    return this.expireJobsDistributed(table, select, { value: { message: 'job timed out' } })
  }

  async failJobsByHeartbeatDistributed (table: string, queues: string[], limit?: number): Promise<number> {
    const select = plans.selectJobsToFailByHeartbeat(this.config.schema, table, queues, limit)
    return this.expireJobsDistributed(table, select, { value: { message: 'job heartbeat timeout' } })
  }

  // Distributed flow audit for one partition table (CockroachDB / noMultiMutationCte): lock a
  // batch of completed blocking parents, then decrement their children and clear blocking per
  // parent queue (decrementDependents and clearBlocking are each keyed by a single name). Returns
  // the number of parents resolved so the resolver can loop until a batch drains.
  async resolveFlowJobsDistributed (table: string, names: string[], childNames: string[], db: types.IDatabase = this.db, ids?: string[]): Promise<number> {
    const select = plans.selectBlockingParents(this.config.schema, table, names, childNames, this.config.noSkipLocked, ids)

    return this.ensureTransaction(db, async (tx) => {
      const { rows } = await tx.executeSql(select.text, select.values)

      if (rows.length === 0) {
        return 0
      }

      const idsByName = new Map<string, string[]>()
      for (const row of rows) {
        const list = idsByName.get(row.name) || []
        list.push(row.id)
        idsByName.set(row.name, list)
      }

      const decrementSql = plans.decrementDependents(this.config.schema)
      const clearSql = plans.clearBlocking(this.config.schema)

      for (const [name, ids] of idsByName) {
        await tx.executeSql(decrementSql, [name, ids, childNames])
        await tx.executeSql(clearSql, [name, ids])
      }

      return rows.length
    })
  }

  // Runs before a delete that can remove completed flow parents, and releases their children as the
  // flow resolver would. It clears `blocking` in the statement that releases them. A delete that then
  // fails leaves nothing to release twice, on any `db`. A parent that completes after this counts as
  // deleted while it was active. One read of job_i9 when no parent waits.
  async #releaseChildren (db: types.IDatabase, name: string, table: string, ids?: string[]): Promise<void> {
    const { schema, noMultiMutationCte } = this.config
    const probe = plans.getQueuesToResolve(schema, [{ table, names: [name] }], ids)

    for (;;) {
      const { rows } = await db.executeSql(probe.text, probe.values)
      if (!rows.length) return

      const childNames = rows.map((row: { childName: string }) => row.childName)
      const audit = plans.resolveFlowJobs(schema, table, [name], childNames, ids)
      const resolved = noMultiMutationCte
        ? await this.resolveFlowJobsDistributed(table, [name], childNames, db, ids)
        : Number((await db.executeSql(audit.text, audit.values)).rows[0].resolved)

      // Fewer than a batch: the rest are locked by a resolver pass that is releasing them.
      if (resolved < plans.FLOW_BATCH_SIZE) return
    }
  }

  private async expireJobsDistributed (table: string, select: plans.SqlQuery, outputData: any): Promise<number> {
    return this.ensureTransaction(this.db, async (tx) => {
      const { rows: jobs } = await tx.executeSql(select.text, [])

      if (jobs.length === 0) {
        return 0
      }

      const deleteSql = plans.deleteJobsByIds(this.config.schema, table)
      await tx.executeSql(deleteSql.text, [jobs.map(job => job.name), jobs.map(job => job.id)])

      return this.reinsertFailedJobs(tx, table, jobs, outputData)
    })
  }

  // Re-insert a set of just-deleted jobs as retry (when retries remain) or failed (+ dead letter),
  // preserving the flow/heartbeat columns. Shared by failDistributed and the distributed
  // maintenance expiry above. Returns the number of jobs re-inserted.
  private async reinsertFailedJobs (tx: types.IDatabase, table: string, jobs: any[], outputData: any, outputById?: Map<string, any>, forceTerminal = false): Promise<number> {
    const insertSql = plans.insertRetryJob(this.config.schema, table)
    const dlqSql = plans.insertDeadLetterJob(this.config.schema)
    let count = 0

    for (const job of jobs) {
      // Per-job output when supplied (perJobResults), otherwise the single shared output.
      const jobOutput = outputById ? (outputById.get(job.id) ?? null) : outputData

      // CockroachDB returns INT8 columns as strings. These rows come straight from a SELECT *, so
      // unlike fetch/getJobById they are never normalized. Coerce the fields used in arithmetic and
      // comparison below, otherwise `retry_count < retry_limit` is a lexicographic string compare
      // ("9" < "10" === false, wrongly failing a retriable job) and `retry_count + 1` concatenates.
      const retryCount = Number(job.retry_count)
      const retryLimit = Number(job.retry_limit)
      const retryDelay = Number(job.retry_delay)
      const retryDelayMax = job.retry_delay_max != null ? Number(job.retry_delay_max) : null

      // Every timestamp this loop binds back into an insert is read from the text the select carries
      // alongside it, never from the parsed column. See REBOUND_TIMESTAMPS_AS_TEXT: pg-boss shares
      // the application's pool, and a pg-types parser returning anything but a Date leaves an object
      // pg encodes as JSON, which Postgres rejects. The fallbacks keep a row selected some other way
      // working.
      const startedOn = job.started_on_text ?? job.started_on
      const singletonOn = job.singleton_on_text ?? job.singleton_on
      const createdOn = job.created_on_text ?? job.created_on
      const keepUntil = job.keep_until_text ?? job.keep_until
      const startAfterColumn = job.start_after_text ?? job.start_after
      // Dead-letter provenance, carried through so a job in a dead letter queue that fails here
      // still knows where to be redriven. See failJobsBody for the single-statement path.
      const sourceCreatedOn = job.source_created_on_text ?? job.source_created_on

      // The json columns go back as text. Bound as read, a job whose data is an array reaches pg as
      // a Postgres array literal and a string as bare text, and neither parses as json.
      const data = toJsonText(job.data)
      const output = toJsonText(jobOutput)
      const sourceOutput = toJsonText(job.source_output)
      const traceContext = toJsonText(job.trace_context)

      // forceTerminal (perJobResults `deadletter`) skips retries so the job fails terminally and
      // routes straight to the dead letter queue below.
      const canRetry = !forceTerminal && retryCount < retryLimit
      let retried = false

      if (canRetry) {
        // Calculate start_after for retry
        let startAfter = startAfterColumn
        if (!job.retry_backoff) {
          startAfter = new Date(this.config.clock.now() + retryDelay * 1000)
        } else {
          const exp = Math.min(16, retryCount + 1)
          const delay = Math.max(retryDelay, 1) * (Math.pow(2, exp) / 2 + Math.pow(2, exp) / 2 * Math.random())
          // Match the canonical failJobs() SQL: LEAST(retry_delay_max, delay) caps the backoff,
          // treating NULL as "no cap" and 0 as a real cap. (`?:` would wrongly treat 0 as no cap.)
          const cappedDelay = retryDelayMax != null ? Math.min(retryDelayMax, delay) : delay
          startAfter = new Date(this.config.clock.now() + cappedDelay * 1000)
        }

        // heartbeat_on resets to NULL on re-insert; heartbeat_seconds/blocked/blocking/
        // pending_dependencies are preserved so flows and heartbeat detection survive a retry
        // (matches the non-distributed failJobs() CTE).
        const { rows } = await tx.executeSql(insertSql, [
          job.id, job.name, job.priority, data, 'retry', job.retry_limit, job.retry_count,
          job.retry_delay, job.retry_backoff, job.retry_delay_max, startAfter, startedOn,
          job.singleton_key, singletonOn, job.group_id, job.group_tier, job.expire_seconds,
          job.deletion_seconds, createdOn, null, keepUntil, job.policy,
          output, job.dead_letter,
          null, job.heartbeat_seconds, job.blocked, job.blocking, job.pending_dependencies,
          job.source_name, job.source_id, sourceCreatedOn, job.source_retry_count, sourceOutput, job.source_root_id, traceContext,
          startAfterColumn
        ])

        // The retry insert can be dropped by ON CONFLICT when the queue policy (e.g. stately,
        // singleton, key_strict_fifo) already has a non-terminal job. Mirror the failed_jobs
        // fallback of the non-distributed failJobs() CTE in that case.
        retried = rows.length > 0
      }

      if (!retried) {
        const { rows } = await tx.executeSql(insertSql, [
          job.id, job.name, job.priority, data, 'failed', job.retry_limit, job.retry_count,
          job.retry_delay, job.retry_backoff, job.retry_delay_max, startAfterColumn, startedOn,
          job.singleton_key, singletonOn, job.group_id, job.group_tier, job.expire_seconds,
          job.deletion_seconds, createdOn, new Date(this.config.clock.now()), keepUntil, job.policy,
          output, job.dead_letter,
          null, job.heartbeat_seconds, job.blocked, job.blocking, job.pending_dependencies,
          job.source_name, job.source_id, sourceCreatedOn, job.source_retry_count, sourceOutput, job.source_root_id, traceContext,
          startAfterColumn
        ])

        // Insert to dead letter queue if failed and has dead_letter configured
        if (job.dead_letter) {
          await tx.executeSql(dlqSql, [job.dead_letter, data, output, job.name, job.id, createdOn, job.retry_count, job.singleton_key, job.priority, job.group_id, job.group_tier, job.source_root_id, traceContext])
        }

        // The failed insert has ON CONFLICT DO NOTHING too. A job it drops is not counted.
        if (rows.length === 0) {
          continue
        }
      }

      count++
    }

    return count
  }

  // Fenced to the fetched attempt as in complete().
  async deleteJob (name: string, id: string | string[] | types.JobAttempt | types.JobAttempt[], options: types.ConnectionOptions = {}) {
    Attorney.assertQueueName(name)
    const db = this.assertDb(options)
    const { ids, attempts: fetched } = this.mapAttemptArg(id, 'deleteJob')
    const attempts = this.#handlerAttempts(name, options, ids, fetched)

    return this.#telemetry.settle('delete', name, ids, async () => {
      const { table } = await this.getQueueCache(name)

      // A fenced id only matches an active job, which has no children to release.
      if (!attempts || attempts.includes(undefined)) await this.#releaseChildren(db, name, table, ids)

      const sql = plans.deleteJobsById(this.config.schema, table, attempts)
      const result = await db.executeSql(sql, attempts ? [name, ids, plans.attemptPairs(ids, attempts)] : [name, ids])
      await this.#reduceRetained(options, name, result, true)
      const response = this.mapCommandResponse(ids, result)

      await this.#trackHandlerSettle(name, options, response)

      return response
    })
  }

  // The filter half of redrive and previewRedrive, validated once and in the parameter order
  // plans.redriveWhere expects ($2 through $6).
  #redriveFilterValues (options: types.RedriveFilter): unknown[] {
    const { destination, sourceName, data, createdBefore, ids } = options

    if (destination !== undefined) {
      Attorney.assertQueueName(destination)
    }

    if (sourceName !== undefined) {
      Attorney.assertQueueName(sourceName)
    }

    if (data !== undefined) {
      assert(data !== null && typeof data === 'object' && !Array.isArray(data), 'data must be an object')
    }

    if (createdBefore !== undefined) {
      assert(createdBefore instanceof Date && !Number.isNaN(createdBefore.getTime()), 'createdBefore must be a valid Date')
    }

    if (ids !== undefined) {
      // An empty list would match nothing, which is never what a caller who passed one meant.
      assert(Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string'), 'ids must be a non-empty array of strings')
    }

    return [
      destination ?? null,
      sourceName ?? null,
      data !== undefined ? JSON.stringify(data) : null,
      createdBefore ?? null,
      ids ?? null
    ]
  }

  async redrive (name: string, options: types.RedriveOptions = {}): Promise<number> {
    Attorney.assertQueueName(name)

    const { limit = 1000 } = options
    const filter = this.#redriveFilterValues(options)

    assert(Number.isInteger(limit) && limit >= 1, 'limit must be an integer >= 1')

    const db = this.assertDb(options)
    const { table } = await this.getQueueCache(name)
    // Which destination queues have `notify` on is read in the statement.
    const notify = !this.config.noListenNotify

    // CockroachDB rejects the single-statement version, which has a DELETE and an INSERT on one
    // table. The same move runs as statements in one transaction. See plans.selectRedriveCandidates.
    if (this.config.noMultiMutationCte) {
      return this.ensureTransaction(db, async (tx) => {
        const { rows } = await tx.executeSql(plans.selectRedriveCandidates(this.config.schema, table), [name, ...filter, limit])

        if (rows.length === 0) return 0

        const ids: string[] = rows.map((row: { id: string }) => row.id)
        const newIds: string[] = rows.map((row: { new_id: string }) => row.new_id)
        const { rows: inserted } = await tx.executeSql(plans.insertRedrivenJobs(this.config.schema, table, notify), [ids, filter[0], newIds, name])

        const created = new Set(inserted.map((row: { id: string }) => row.id))
        const moved = ids.filter((_, i) => created.has(newIds[i]))
        const conflicted = ids.filter((_, i) => !created.has(newIds[i]))

        if (moved.length) {
          const movedNewIds = newIds.filter(id => created.has(id))
          await tx.executeSql(plans.repointRedrivenDependencies(this.config.schema, table), [moved, filter[0], movedNewIds, name])
          await tx.executeSql(plans.deleteJobsByIds(this.config.schema, table).text, [moved.map(() => name), moved])
        }
        if (conflicted.length) await tx.executeSql(plans.failRedriveConflicts(this.config.schema, table), [conflicted, filter[0], name])

        return moved.length
      })
    }

    const sql = plans.redriveJobs(this.config.schema, table, notify)
    const result = await db.executeSql(sql, [name, ...filter, limit])
    return Number(result.rows[0].moved)
  }

  async previewRedrive (name: string, options: types.RedrivePreviewOptions = {}): Promise<types.RedrivePreview> {
    Attorney.assertQueueName(name)

    const limit = Attorney.assertListLimit('previewRedrive', options.limit)
    const filter = this.#redriveFilterValues(options)

    const db = this.assertDb(options)
    const { table } = await this.getQueueCache(name)
    const sql = plans.previewRedrive(this.config.schema, table)
    const { rows } = await db.executeSql(sql, [name, ...filter, limit])

    const counts = new Map<string, number>()
    let unroutable = 0

    for (const row of rows) {
      if (row.destination === null) unroutable++
      else counts.set(row.destination, (counts.get(row.destination) ?? 0) + 1)
    }

    const destinations = [...counts].map(([name, count]) => ({ name, count }))
    destinations.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))

    return {
      total: rows.length,
      destinations,
      unroutable
    }
  }

  // Fenced to the fetched attempt as in complete().
  async cancel (name: string, id: string | string[] | types.JobAttempt | types.JobAttempt[], options: types.ConnectionOptions = {}) {
    Attorney.assertQueueName(name)
    const db = this.assertDb(options)
    const { ids, attempts: fetched } = this.mapAttemptArg(id, 'cancel')
    const attempts = this.#handlerAttempts(name, options, ids, fetched)

    return this.#telemetry.settle('cancel', name, ids, async () => {
      const { table } = await this.getQueueCache(name)

      const sql = plans.cancelJobs(this.config.schema, table, attempts)
      const result = await db.executeSql(sql, attempts ? [name, ids, plans.attemptPairs(ids, attempts)] : [name, ids])
      const response = this.mapCommandResponse(ids, result)

      await this.#trackHandlerSettle(name, options, response)

      return response
    })
  }

  async resume (name: string, id: string | string[], options: types.ConnectionOptions = {}) {
    Attorney.assertQueueName(name)
    const db = this.assertDb(options)
    const ids = this.mapCompletionIdArg(id, 'resume')
    const { table, notify } = await this.getQueueCache(name)
    const sql = plans.resumeJobs(this.config.schema, table, this.#notifyEnabled(notify))
    const result = await db.executeSql(sql, [name, ids])
    await this.#reduceRetained(options, name, result, false)
    return this.mapCommandResponse(ids, result)
  }

  // deleteJob() and resume() take the completed and cancelled jobs they moved out of the queue's
  // retained_count off it, so totalCount does not wait for the next maintenance pass. A deleted job
  // leaves totalCount too, and a resumed one stays in it as a live job. Only when one was counted, so
  // settling a live job never touches the queue row. Not on a caller's db: the UPDATE would hold the
  // queue row until the caller commits, against the monitor and the caller's other queues, so the
  // next maintenance pass corrects the count instead. CockroachDB returns the count as a string. The
  // delete or resume has committed by then, so a failure here is reported rather than thrown: the
  // change happened, and the next maintenance pass corrects the count.
  async #reduceRetained (options: types.ConnectionOptions, name: string, result: { rows: any[] } | null, deleted: boolean) {
    const retained = Number(result?.rows?.[0]?.retained ?? 0)

    if (retained > 0 && !options.db) {
      try {
        await this.db.executeSql(plans.reduceRetainedCount(this.config.schema), [name, retained, deleted ? retained : 0])
      } catch (err) {
        this.emit(events.error, err)
      }
    }
  }

  async restore (name: string, id: string | string[], options: types.ConnectionOptions = {}) {
    Attorney.assertQueueName(name)
    const db = this.assertDb(options)
    const ids = this.mapCompletionIdArg(id, 'restore')
    const { table } = await this.getQueueCache(name)
    const sql = plans.restoreJobs(this.config.schema, table)
    await db.executeSql(sql, [name, ids])
  }

  async retry (name: string, id: string | string[], options: types.ConnectionOptions = {}) {
    Attorney.assertQueueName(name)
    const db = options.db || this.db
    const ids = this.mapCompletionIdArg(id, 'retry')
    const { table, notify } = await this.getQueueCache(name)
    const sql = plans.retryJobs(this.config.schema, table, this.#notifyEnabled(notify))
    const result = await db.executeSql(sql, [name, ids])
    return this.mapCommandResponse(ids, result)
  }

  // Fenced to the fetched attempt as in complete(), so a worker that lost its claim cannot keep a
  // newer attempt's heartbeat fresh.
  async touch (name: string, id: string | string[] | types.JobAttempt | types.JobAttempt[], options: types.ConnectionOptions = {}): Promise<types.CommandResponse> {
    Attorney.assertQueueName(name)
    const db = this.assertDb(options)
    const { ids, attempts: fetched } = this.mapAttemptArg(id, 'touch')
    const attempts = this.#handlerAttempts(name, options, ids, fetched)
    const { table } = await this.getQueueCache(name)
    const sql = plans.touchJobs(this.config.schema, table, attempts)
    const result = await db.executeSql(sql, attempts ? [name, ids, plans.attemptPairs(ids, attempts)] : [name, ids])
    return this.mapCommandResponse(ids, result)
  }

  async createQueue (name: string, options: Omit<types.Queue, 'name'> & { name?: string } = {}) {
    options = Attorney.withoutUndefined(options)
    name = name || options.name!

    Attorney.assertQueueName(name)

    const policy = options.policy || plans.QUEUE_POLICIES.standard

    assert(policy in plans.QUEUE_POLICIES, `${policy} is not a valid queue policy`)

    Attorney.validateQueueArgs(options)

    if (options.deadLetter) {
      Attorney.assertQueueName(options.deadLetter)
      notStrictEqual(name, options.deadLetter, 'deadLetter cannot be itself')
      await this.getQueueCache(options.deadLetter)
    }

    const sql = plans.createQueue(this.config.schema, name, { ...options, policy }, this.config.noAdvisoryLocks)
    await this.db.executeSql(sql)
    await this.#reloadQueueCache(name)
  }

  async getBlockedKeys (name: string, options: types.ListOptions = {}): Promise<string[]> {
    Attorney.assertQueueName(name)
    const limit = Attorney.assertListLimit('getBlockedKeys', options.limit)
    const { after } = options
    Attorney.assertListAfter('getBlockedKeys', after)

    const { table, policy } = await this.getQueueCache(name)

    if (policy !== plans.QUEUE_POLICIES.key_strict_fifo) {
      throw new Error(`getBlockedKeys is only available for ${plans.QUEUE_POLICIES.key_strict_fifo} queues`)
    }

    const sql = plans.getBlockedKeys(this.config.schema, table, after !== undefined)
    const { rows } = await this.db.executeSql(sql, after !== undefined ? [name, after, limit] : [name, limit])

    return rows.map(row => row.singletonKey)
  }

  // Every queue unless `limit` is passed: the public getQueues() passes its limit and `after`, and
  // supervision and the queue cache read them all.
  async getQueues (names?: string | string[], limit?: number, after?: string): Promise<types.QueueResult[]> {
    names = Array.isArray(names) ? names : typeof names === 'string' ? [names] : undefined
    if (names) {
      for (const name of names) {
        Attorney.assertQueueName(name)
      }
    }

    const query = plans.getQueues(this.config.schema, names, limit, after)
    const { rows } = await this.db.executeSql(query.text, query.values)

    // CockroachDB returns integer columns as strings; normalize the numeric queue fields.
    if (this.config.backend === 'cockroachdb') {
      for (const row of rows) {
        for (const field of NUMERIC_QUEUE_FIELDS) {
          if (row[field] !== undefined && row[field] !== null) row[field] = Number(row[field])
        }
      }
    }

    // Every backend: the histograms' empty slots are stored as null and handed out as 0.
    for (const row of rows) {
      row.waitBins = toBins(row.waitBins)
      row.runBins = toBins(row.runBins)
    }

    return rows
  }

  async updateQueue (name: string, options: types.UpdateQueueOptions = {}) {
    Attorney.assertQueueName(name)

    options = Attorney.withoutUndefined(options)

    assert(Object.keys(options).length > 0, 'no properties found to update')

    if ('policy' in options) {
      throw new Error('queue policy cannot be changed after creation')
    }

    if ('partition' in options) {
      throw new Error('queue partitioning cannot be changed after creation')
    }

    Attorney.validateQueueArgs(options)

    const { deadLetter } = options

    // null is the documented way to clear the dead letter queue, so it has to reach the update as a
    // present-but-null key. Only a non-null value is a queue name worth validating.
    if (deadLetter !== null && deadLetter !== undefined) {
      Attorney.assertQueueName(deadLetter)
      notStrictEqual(name, deadLetter, 'deadLetter cannot be itself')
    }

    const sql = plans.updateQueue(this.config.schema)
    await this.db.executeSql(sql, [name, options])
    await this.#reloadQueueCache(name)
  }

  // No queue cache reload: fetchNextJob() reads paused_on live.
  async pauseQueue (name: string) {
    Attorney.assertQueueName(name)

    const { rows } = await this.db.executeSql(plans.pauseQueue(this.config.schema), [name])

    if (!rows.length) {
      throw Object.assign(new Error(`Queue ${name} does not exist`), { code: QUEUE_NOT_FOUND })
    }
  }

  // Wakes this instance's workers on the queue, and with notify on, every other instance's too. They
  // fetch the backlog without waiting for their next poll.
  async resumeQueue (name: string) {
    Attorney.assertQueueName(name)

    const { rows } = await this.db.executeSql(plans.resumeQueue(this.config.schema), [name])

    if (!rows.length) {
      throw Object.assign(new Error(`Queue ${name} does not exist`), { code: QUEUE_NOT_FOUND })
    }

    if (this.#notifyEnabled(rows[0].notify)) {
      await this.db.executeSql(plans.notifyQueue(this.config.schema, name))
    }

    this.notifyQueue(name)
  }

  async getQueue (name: string) {
    const rows = await this.getQueues([name])

    return rows[0] || null
  }

  async deleteQueue (name: string) {
    Attorney.assertQueueName(name)

    // Scope the catch to the cache lookup only: a queue that doesn't exist is a no-op. The DELETE
    // and cache eviction must NOT be swallowed. A transient connection error there previously
    // resolved as success while the queue (and its stale cache entry) survived.
    let queue: types.QueueResult

    try {
      queue = await this.getQueueCache(name)
    } catch {
      return
    }

    // A queue in the shared table is emptied in batches first, so delete_queue() only removes the
    // jobs sent since. A queue with its own table is dropped whole. A dead letter queue still in use
    // would fail delete_queue() only after its jobs were gone, so it is refused before any are.
    if (!queue.partition) {
      const { rows: [referrer] } = await this.db.executeSql(plans.getDeadLetterReferrer(this.config.schema), [name])

      if (referrer) {
        throw new Error(referrer.kind === 'queue'
          ? `Queue ${name} was not deleted: queue ${referrer.name} uses it as its dead letter queue`
          : `Queue ${name} was not deleted: jobs in queue ${referrer.name} name it as their dead letter queue`)
      }
    }

    try {
      await this.#releaseChildren(this.db, name, queue.table)
    } catch (err: any) {
      // Another instance already deleted the queue and dropped its table.
      if (err?.code !== plans.PG_ERROR.undefinedTable) throw err
    }

    if (!queue.partition) {
      await this.#deleteInBatches(name, (options) => plans.deleteAllJobs(this.config.schema, queue.table, name, options))
    }

    const sql = plans.deleteQueue(this.config.schema, name, this.config.noAdvisoryLocks, !this.config.noTablePartitioning)

    // Only a queue with its own table takes locks that can be busy, and only those are tried again.
    for (let attempt = 1; ; attempt++) {
      try {
        await this.db.executeSql(sql)
        break
      } catch (err: any) {
        if (err?.code !== plans.PG_ERROR.lockNotAvailable) throw err
        if (attempt === DELETE_QUEUE_ATTEMPTS) throw new Error(`Queue ${name} was not deleted: its tables stayed locked through ${attempt} tries`, { cause: err })
        await delay(Math.min(25 * 2 ** (attempt - 1), DELETE_QUEUE_MAX_DELAY_MS) * (0.5 + Math.random() / 2))
      }
    }

    this.#evictQueueCache(name)
  }

  // Deletes one queue's jobs a batch of keys at a time (see plans.deleteJobsBatch), each batch its
  // own statement, and returns how many it deleted. A failure partway leaves the batches before it
  // deleted. Every job it deleted comes off the queue's total_count at once, and the completed and
  // cancelled ones it held off its retained_count. CockroachDB returns the counts as strings.
  async #deleteInBatches (name: string, batch: (options: { after?: string, batchSize?: number, backend?: string }) => string): Promise<number> {
    const batchSize = this.config.__test__walk_batch_size
    let after: string | undefined
    let deleted = 0
    let retained = 0

    try {
      for (;;) {
        const { rows } = await this.db.executeSql(batch({ after, batchSize, backend: this.config.backend }))
        deleted += Number(rows[0].deleted)
        retained += Number(rows[0].deletedRetained)

        if (!rows[0].walkCursor) return deleted

        after = rows[0].walkCursor
      }
    } finally {
      // The batches have committed, so a failed count update is reported rather than thrown, and does
      // not hide a batch's own error. The next maintenance pass corrects the count.
      if (deleted) {
        try {
          await this.db.executeSql(plans.reduceRetainedCount(this.config.schema), [name, retained, deleted])
        } catch (err) {
          this.emit(events.error, err)
        }
      }
    }
  }

  async deleteQueuedJobs (name: string): Promise<number> {
    Attorney.assertQueueName(name)
    const { table } = await this.getQueueCache(name)
    return this.#deleteInBatches(name, (options) => plans.deleteQueuedJobs(this.config.schema, table, name, options))
  }

  async deleteStoredJobs (name: string): Promise<number> {
    Attorney.assertQueueName(name)
    const { table } = await this.getQueueCache(name)
    await this.#releaseChildren(this.db, name, table)
    return this.#deleteInBatches(name, (options) => plans.deleteStoredJobs(this.config.schema, table, name, options))
  }

  // A truncate leaves nothing to count, so it zeroes the cached counts after itself and returns
  // null. A monitor pass that read the table first holds it until done, so the truncate and then
  // the zeroes land after that pass's write.
  async deleteAllJobs (name?: string): Promise<number | null> {
    if (!name) {
      const sql = plans.truncateTable(this.config.schema, plans.BASE_JOB_TABLE)
      await this.db.executeSql(sql)
      await this.db.executeSql(plans.zeroQueueStats(this.config.schema))
      return null
    }

    Attorney.assertQueueName(name)
    const { table, partition } = await this.getQueueCache(name)
    await this.#releaseChildren(this.db, name, table)

    if (partition) {
      const sql = plans.truncateTable(this.config.schema, table)
      await this.db.executeSql(sql)
      await this.db.executeSql(plans.zeroQueueStats(this.config.schema, true), [name])
      return null
    }

    return this.#deleteInBatches(name, (options) => plans.deleteAllJobs(this.config.schema, table, name, options))
  }

  // Queue stats are a time series, always returned as an array (newest first).
  //
  // With persistQueueStats enabled this returns the recorded history, optionally bounded by
  // from/to/limit. With it disabled there's no series, so it returns a single datapoint built from
  // the cached counts the monitor maintains on the queue table, cheap, and avoids re-running the
  // job-table aggregate on every call. The aggregate runs only when { force: true } is passed or the
  // cache is missing/stale; either way the fresh counts are written back to the cache so later reads
  // stay cheap. Throws if the queue doesn't exist. For the cached counts as a single value, use
  // getQueue(name).
  async getQueueStats (name: string, options: types.QueueStatsOptions = {}): Promise<types.QueueStats[]> {
    Attorney.assertQueueName(name)

    assert(options.percentiles === undefined || (Array.isArray(options.percentiles) && options.percentiles.length > 0 &&
      options.percentiles.every(p => typeof p === 'number' && p >= 1 && p <= 100)),
    'getQueueStats: percentiles must be a non-empty array of percents from 1 to 100, such as [50, 95]')
    // Each value once, in the order first asked for.
    const percentiles = options.percentiles && [...new Set(options.percentiles)]

    const isCockroach = this.config.backend === 'cockroachdb'

    // `counted` is true for recorded snapshots. The cache path serves only gauges: the queue table's
    // counters describe the last pass that counted, not this reading.
    const toSnapshot = (row: any, counted = false): types.QueueStats => {
      const snapshot: types.QueueStats = {
        name,
        deferredCount: 0,
        queuedCount: 0,
        readyCount: 0,
        activeCount: 0,
        failedCount: 0,
        totalCount: 0,
        // Null, not zero, until something counted them: with persistQueueStats off
        // nobody does, and a snapshot captured before 12.35 predates the columns.
        // Zero would claim the queue was idle.
        completedDelta: null,
        failedDelta: null,
        createdDelta: null,
        deltaSeconds: null,
        deltaOn: null,
        waitBins: null,
        runBins: null,
        readyOldestSeconds: null,
        capturedOn: row?.capturedOn ?? new Date(this.config.clock.now())
      }

      for (const field of counted ? [...STATS_COUNT_FIELDS, ...STATS_DELTA_FIELDS] : STATS_COUNT_FIELDS) {
        const value = row?.[field]
        // CockroachDB returns integer columns as strings; normalize the counts.
        if (value !== undefined && value !== null) snapshot[field] = isCockroach ? Number(value) : value
      }

      // The end of the interval the counters cover, handed on as the row holds it, like capturedOn.
      if (counted && row?.deltaOn != null) snapshot.deltaOn = row.deltaOn

      if (counted) {
        snapshot.waitBins = toBins(row?.waitBins)
        snapshot.runBins = toBins(row?.runBins)
        if (row?.readyOldestSeconds != null) snapshot.readyOldestSeconds = Number(row.readyOldestSeconds)
      }

      // Read from this snapshot's (or bucket's) own histograms, so they are null wherever those are.
      if (percentiles) {
        snapshot.percentiles = percentiles.map(p => ({
          p,
          waitSeconds: percentile(snapshot.waitBins, p),
          runSeconds: percentile(snapshot.runBins, p)
        }))
      }

      return snapshot
    }

    if (this.config.persistQueueStats) {
      // Validate the queue exists (consistent with the persistence-off path below); the history
      // query itself would just return an empty series for an unknown name.
      await this.getQueueCache(name)

      const { from = null, to = null, limit = 1000, bucketSeconds, maxDataPoints, aggregate = 'max' } = options

      assert(Number.isInteger(limit) && limit >= 1 && limit <= 100_000,
        'getQueueStats: limit must be an integer between 1 and 100000')

      // Downsample into time buckets when requested. bucketSeconds sets an explicit resolution;
      // maxDataPoints derives the width in-SQL so the series fits in ~N points. Explicit wins.
      if (bucketSeconds !== undefined || maxDataPoints !== undefined) {
        assert(aggregate === 'max' || aggregate === 'min' || aggregate === 'avg',
          "getQueueStats: aggregate must be 'max', 'min', or 'avg'")

        const mode = bucketSeconds !== undefined ? 'bucket' : 'auto'
        const width = bucketSeconds ?? maxDataPoints

        assert(Number.isInteger(width) && width! >= 1,
          `getQueueStats: ${mode === 'bucket' ? 'bucketSeconds' : 'maxDataPoints'} must be a positive integer`)

        const sql = plans.getQueueStatsHistoryBucketed(this.config.schema, aggregate, mode)
        const { rows } = await this.db.executeSql(sql, [name, from, to, limit, width])

        return rows.map(row => toSnapshot(row, true))
      }

      const sql = plans.getQueueStatsHistory(this.config.schema)
      const { rows } = await this.db.executeSql(sql, [name, from, to, limit])

      return rows.map(row => toSnapshot(row, true))
    }

    // persistQueueStats disabled: serve the cached counts the monitor keeps on the queue table.
    // capturedOn is monitor_on, NULL if never monitored, or old if monitoring has since been turned
    // off. Serve the cache while it's within budget; otherwise recompute and re-cache. { force: true }
    // applies a much tighter budget (a fresh reading), but still reuses a value computed in the last
    // minute so repeated forced calls don't each re-run the aggregate.
    const cacheSql = plans.getQueueStatsCache(this.config.schema)
    const { rows: cacheRows } = await this.db.executeSql(cacheSql, [name])
    const cached = cacheRows.at(0)

    if (!cached) {
      throw new Error(`Queue ${name} does not exist`)
    }

    const maxCacheAgeMs = (options.force
      ? QUEUE_STATS_FORCE_TTL_SECONDS
      : Math.max(
        QUEUE_STATS_CACHE_TTL_SECONDS,
        this.config.monitorIntervalSeconds ?? 0,
        this.config.superviseIntervalSeconds ?? 0
      )
    ) * 1000

    const cacheAgeMs = cached.cacheAgeMs == null ? Infinity : Number(cached.cacheAgeMs)

    // The vacuum-safety backoff outranks staleness, including a caller's { force: true }. Refreshing
    // here runs the same whole-job-table aggregate the supervisor just backed away from, and a
    // dashboard polling forced reads is exactly the "continuously running analytical query" shape
    // that pins the horizon. Serve the cache; capturedOn already tells the caller how old it is.
    //
    // Only when there is a cache to serve. A queue that has never been monitored carries a NULL
    // capturedOn and default-zero counts, and returning those would not be stale data - it would be
    // a fabricated answer of zero for a queue that may hold thousands of jobs. One first aggregate
    // per never-monitored queue is worth paying even under backoff.
    if (cached.monitorBackoff === true && cached.capturedOn != null) {
      return [toSnapshot(cached)]
    }

    if (cacheAgeMs <= maxCacheAgeMs) {
      return [toSnapshot(cached)]
    }

    // A queue with no capture yet has no cache to fall back on, so its first scan is exempt from the
    // try-lock. See refreshQueueStats. Every later read has real counts to serve and can lose.
    const refreshSql = plans.refreshQueueStats(this.config.schema, cached.table, name, {
      noAdvisoryLocks: this.config.noAdvisoryLocks,
      firstCapture: cached.capturedOn == null
    })
    const { rows: refreshed } = await this.db.executeSql(refreshSql)

    // No row means another instance is running this exact aggregate right now and won the try-lock.
    // Fall back to the cache rather than queueing behind it: waiting would hold the horizon for the
    // duration of someone else's scan to arrive at the counts that scan is about to write anyway.
    return [toSnapshot(refreshed.at(0) ?? cached)]
  }

  async getJobById<T>(name: string, id: string, options: types.ConnectionOptions = {}): Promise<types.JobWithMetadata<T> | null> {
    Attorney.assertQueueName(name)

    const db = this.assertDb(options)

    const { table } = await this.getQueueCache(name)

    const sql = plans.getJobById(this.config.schema, table)

    const result1 = await db.executeSql(sql, [name, id])

    if (result1?.rows?.length === 1) {
      return this.#numericJobFields(result1.rows)[0]
    } else {
      return null
    }
  }

  async findJobs<T>(name: string, options: types.FindJobsOptions = {}): Promise<types.JobWithMetadata<T>[]> {
    Attorney.assertQueueName(name)

    const { where, after, orderBy } = options
    assert(where === undefined || (where !== null && typeof where === 'object' && !Array.isArray(where)), 'findJobs: where must be an object')
    if (where !== undefined) {
      for (const field of Object.keys(where)) {
        assert(FIND_JOBS_WHERE_FIELDS.includes(field), `findJobs: unknown where key ${field} (accepted: ${FIND_JOBS_WHERE_FIELDS.join(', ')})`)
      }
      const mixed = FIND_JOBS_TOP_LEVEL_FILTERS.filter(option => options[option] !== undefined)
      assert(mixed.length === 0, `findJobs: where can't be combined with the top-level ${mixed.join(', ')}`)
    }
    const id = where ? where.id : options.id
    const key = where ? where.singletonKey : options.key
    const data = where ? where.data : options.data
    const queued = where ? false : options.queued ?? false
    const state = where?.state
    const limit = Attorney.assertListLimit('findJobs', options.limit)
    Attorney.assertListAfter('findJobs', after, true)
    assert(state === undefined || Object.hasOwn(plans.JOB_STATES, state), `findJobs: invalid job state (accepted: ${Object.keys(plans.JOB_STATES).join(', ')})`)

    let orderField: types.FindJobsSortField | undefined
    let orderDirection: types.FindJobsSortDirection | undefined
    if (orderBy !== undefined) {
      const entries = orderBy && typeof orderBy === 'object' ? Object.entries(orderBy) : []
      const [field, direction] = entries[0] ?? []
      assert(entries.length === 1 && (field === 'createdOn' || field === 'startedOn' || field === 'completedOn') &&
        (direction === 'asc' || direction === 'desc'),
      'findJobs: orderBy must specify one field (createdOn, startedOn or completedOn) with direction asc or desc')
      orderField = field
      orderDirection = direction
    }

    const db = this.assertDb(options)

    const { table } = await this.getQueueCache(name)

    const values: unknown[] = [name]
    if (id !== undefined) values.push(id)
    if (key !== undefined) values.push(key)
    if (data !== undefined) values.push(JSON.stringify(data))
    if (state !== undefined) values.push(state)

    let cursor: 'timed' | 'unstarted' | undefined
    if (after !== undefined) {
      // A job deleted since the previous page would otherwise end the list early without saying so.
      const { rows: [anchor] } = await db.executeSql(plans.findJobsAnchor(this.config.schema, table, orderField), [name, after])
      assert(anchor, 'findJobs: after names a row that no longer exists')
      // Completion-time order lists finished jobs only. A job retried or resumed since the previous page isn't in it.
      assert(orderField !== 'completedOn' || anchor.orderedAt !== null, 'findJobs: after names a job that has no completion time')
      cursor = anchor.orderedAt === null ? 'unstarted' : 'timed'
      if (cursor === 'timed') values.push(anchor.orderedAt)
      values.push(after)
    }

    const sql = plans.findJobs(this.config.schema, table, {
      byId: id !== undefined,
      byKey: key !== undefined,
      byData: data !== undefined,
      byState: state !== undefined,
      queued,
      orderField,
      orderDirection,
      cursor
    })

    values.push(limit)

    const result = await db.executeSql(sql, values)

    return this.#numericJobFields(result?.rows || [])
  }

  // CockroachDB returns integer columns (INT8) as strings. Every read that hands job rows to a
  // caller comes through here, so a caller gets numbers whatever the backend. The columns are
  // aliased to camelCase, so these are the aliased keys.
  #numericJobFields<R extends Record<string, any>> (rows: R[]): R[] {
    if (this.config.backend !== 'cockroachdb') return rows

    for (const row of rows) {
      for (const field of NUMERIC_METADATA_FIELDS) {
        if (row[field] !== undefined && row[field] !== null) (row as Record<string, unknown>)[field] = Number(row[field])
      }
    }

    return rows
  }

  async getDependencies (name: string, id: string, options: types.ConnectionOptions & types.ListOptions<types.DependencyRef> = {}): Promise<types.DependencyRef[]> {
    Attorney.assertQueueName(name)
    const limit = Attorney.assertListLimit('getDependencies', options.limit)
    const { after } = options
    Attorney.assertListAfterRow('getDependencies', after, ['name', 'id'], 'id')
    const db = this.assertDb(options)
    const sql = plans.getDependencies(this.config.schema, after !== undefined)
    const { rows } = await db.executeSql(sql, after ? [name, id, after.name, after.id, limit] : [name, id, limit])
    return rows.map((r: any) => ({ name: r.parentName, id: r.parentId }))
  }

  async getDependents (name: string, id: string, options: types.ConnectionOptions & types.ListOptions<types.DependencyRef> = {}): Promise<types.DependencyRef[]> {
    Attorney.assertQueueName(name)
    const limit = Attorney.assertListLimit('getDependents', options.limit)
    const { after } = options
    Attorney.assertListAfterRow('getDependents', after, ['name', 'id'], 'id')
    const db = this.assertDb(options)
    const sql = plans.getDependents(this.config.schema, after !== undefined)
    const { rows } = await db.executeSql(sql, after ? [name, id, after.name, after.id, limit] : [name, id, limit])
    return rows.map((r: any) => ({ name: r.childName, id: r.childId }))
  }

  private assertDb (options: types.ConnectionOptions) {
    if (options.db) {
      return options.db
    }

    if (this.db._pgbdb) {
      assert(this.db.opened, 'Database not opened. Call start() before using pg-boss, or again after stop().')
    }

    return this.db
  }
}

export default Manager
