import { query, queryOne } from './db.server'
import {
  cursorSelect,
  keysetCondition,
  keysetOrderBy,
  keysetPage,
  type Cursor,
  type Key,
  type KeyType,
  type KeysetPage,
} from './keyset.server'
import { LATENCY_SLOTS } from './stats'
import { isFinishedStateFilter, type JobStateFilter } from './utils'
import {
  isBuiltinJobColumnPath,
  jobColumnDbColumn,
  type JobColumn,
} from './job-columns'
import type {
  QueueResult,
  JobResult,
  WarningResult,
  QueueStats,
  QueueStatsPoint,
  QueueStatsAggregate,
  QueueThroughputPoint,
  QueueThroughputSeries,
  ScheduleResult,
  SubscriptionResult,
  BamEntryResult,
  BamStatusSummary,
  Instance,
  JobWithMetadata,
} from './types'

export interface SortOptions {
  sort?: string | null;
  dir?: string | null;
}

interface SortColumn {
  expr: string;
  type: KeyType;
}

// Map a UI sort key + direction into the keys a list orders and pages by. The key is resolved to a
// real column through an allowlist (so it can never inject), the direction is constrained to
// ASC/DESC, and the tiebreak keys make the ordering unique, which keyset paging needs. Unknown keys
// fall back to the list's default ordering.
function sortKeys (
  { sort, dir }: SortOptions,
  columns: Record<string, SortColumn>,
  defaults: Key[],
  tiebreak: Key[]
): Key[] {
  const column = sort ? columns[sort] : undefined
  if (!column) return defaults
  return [
    { ...column, desc: dir === 'desc' },
    ...tiebreak.filter(k => k.expr !== column.expr),
  ]
}

// Per-list allowlists mapping sort keys (used in the URL + column headers) to real columns. A
// nullable column is coalesced, since a keyset comparison against null matches nothing; the
// fallbacks keep the order Postgres gives nulls (last ascending, first descending).
const QUEUE_SORT_COLUMNS: Record<string, SortColumn> = {
  name: { expr: 'name', type: 'text' },
  policy: { expr: 'policy', type: 'text' },
  storage: { expr: 'partition', type: 'bool' },
  queued: { expr: 'queued_count', type: 'int' },
  deferred: { expr: 'deferred_count', type: 'int' },
  ready: { expr: 'ready_count', type: 'int' },
  active: { expr: 'active_count', type: 'int' },
  failed: { expr: 'failed_count', type: 'int' },
  total: { expr: 'total_count', type: 'int' },
}

// A null timezone is UTC to the core's scheduler, so it sorts as UTC.
const SCHEDULE_SORT_COLUMNS: Record<string, SortColumn> = {
  name: { expr: 'name', type: 'text' },
  key: { expr: 'key', type: 'text' },
  cron: { expr: 'cron', type: 'text' },
  timezone: { expr: "COALESCE(timezone, 'UTC')", type: 'text' },
}

const SUBSCRIPTION_SORT_COLUMNS: Record<string, SortColumn> = {
  event: { expr: 'event', type: 'text' },
  queues: { expr: 'cardinality(queues)', type: 'int' },
  updated: { expr: '"updatedOn"', type: 'timestamptz' },
}

const WARNING_SORT_COLUMNS: Record<string, SortColumn> = {
  type: { expr: 'type', type: 'text' },
  created: { expr: 'created_on', type: 'timestamptz' },
}

const BAM_SORT_COLUMNS: Record<string, SortColumn> = {
  name: { expr: 'name', type: 'text' },
  version: { expr: 'version', type: 'int' },
  status: { expr: 'status', type: 'text' },
  table: { expr: 'table_name', type: 'text' },
  created: { expr: 'created_on', type: 'timestamptz' },
  started: { expr: "COALESCE(started_on, 'infinity'::timestamptz)", type: 'timestamptz' },
  completed: { expr: "COALESCE(completed_on, 'infinity'::timestamptz)", type: 'timestamptz' },
}

const QUEUE_KEYS: Key[] = [{ expr: 'name', type: 'text', desc: false }]
const SUBSCRIPTION_KEYS: Key[] = [{ expr: 'event', type: 'text', desc: false }]
const SCHEDULE_KEYS: Key[] = [{ expr: 'name', type: 'text', desc: false }, { expr: 'key', type: 'text', desc: false }]
const WARNING_KEYS: Key[] = [{ expr: 'created_on', type: 'timestamptz', desc: true }, { expr: 'id', type: 'uuid', desc: true }]
const BAM_TIEBREAK: Key[] = [{ expr: 'created_on', type: 'timestamptz', desc: true }, { expr: 'id', type: 'uuid', desc: true }]
const BAM_KEYS: Key[] = [{ expr: 'version', type: 'int', desc: true }, ...BAM_TIEBREAK]

// Newest first. Jobs written in one transaction share created_on, so id breaks the tie.
const QUEUE_JOB_KEYS: Key[] = [{ expr: 'created_on', type: 'timestamptz', desc: true }, { expr: 'id', type: 'uuid', desc: true }]
const QUEUE_FINISHED_JOB_KEYS: Key[] = [{ expr: 'completed_on', type: 'timestamptz', desc: true }, { expr: 'id', type: 'uuid', desc: true }]

// A finished state lists newest finished first through job_i16 (name, completed_on). Ordered by
// created_on, a queue whose newest jobs are a backlog would read the whole backlog to find them.
// Every path that finishes a job sets completed_on; the condition lets the planner use the index.
const FINISHED_CONDITION = 'completed_on IS NOT NULL'

// A list page: the rows plus its paging, as a loader hands it to the page.
export type ListPage<T> = KeysetPage<T>

const EMPTY_PAGE = { rows: [], hasNextPage: false, hasPrevPage: false, nextCursor: null, prevCursor: null, atStart: true }

export interface PageOptions {
  limit: number;
  cursor?: Cursor;
}

// Validate schema name to prevent SQL injection
// Schema names must be valid PostgreSQL identifiers
function validateIdentifier (name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid identifier: ${name}`)
  }
  return name
}

// Shared column definitions to avoid duplication
const QUEUE_COLUMNS = `
  name,
  policy,
  partition,
  dead_letter as "deadLetter",
  retry_limit as "retryLimit",
  retry_delay as "retryDelay",
  retry_backoff as "retryBackoff",
  retry_delay_max as "retryDelayMax",
  expire_seconds as "expireInSeconds",
  retention_seconds as "retentionSeconds",
  deletion_seconds as "deleteAfterSeconds",
  deferred_count as "deferredCount",
  queued_count as "queuedCount",
  ready_count as "readyCount",
  active_count as "activeCount",
  failed_count as "failedCount",
  total_count as "totalCount",
  warning_queued as "warningQueueSize",
  table_name as "table",
  monitor_on as "monitorOn",
  maintain_on as "maintainOn",
  created_on as "createdOn",
  updated_on as "updatedOn"
`

// Lightweight columns for job list (excludes data and output to save memory)
const JOB_LIST_COLUMNS = `
  id,
  name,
  state,
  priority,
  retry_count as "retryCount",
  retry_limit as "retryLimit",
  start_after as "startAfter",
  started_on as "startedOn",
  completed_on as "completedOn",
  created_on as "createdOn",
  singleton_key as "singletonKey"
`

export function jobColumnPathToSql (path: string): string {
  if (path === 'data' || path === 'output') return path

  if (path.startsWith('data.') || path.startsWith('output.')) {
    const [column, ...segments] = path.split('.')
    return `${column} #>> ARRAY[${segments.map(quoteSqlString).join(',')}]`
  }

  const sql = jobColumnDbColumn(path)
  if (!sql) throw new Error(`Invalid column path: ${path}`)
  return sql
}

export function buildJobColumnProjections (columns: JobColumn[]): string[] {
  const seen = new Set<string>()
  const projections: string[] = []

  for (const col of columns) {
    if (isBuiltinJobColumnPath(col.path)) continue
    const prop = col.path
    if (seen.has(prop)) continue
    seen.add(prop)

    const expr = jobColumnPathToSql(col.path)
    projections.push(`${expr} as ${quoteSqlIdentifier(prop)}`)
  }

  return projections
}

function buildJobListSelect (jobColumns: JobColumn[] = []): string {
  const extra = buildJobColumnProjections(jobColumns)
  if (extra.length === 0) return JOB_LIST_COLUMNS
  return `${JOB_LIST_COLUMNS},\n  ${extra.join(',\n  ')}`
}

function quoteSqlIdentifier (identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`
}

/**
 * A string literal for a value a viewer typed, safe whatever `standard_conforming_strings` says.
 * With it off, a backslash in a plain literal escapes the closing quote, so a value holding one is
 * written as an escape string, where a backslash means the same thing in every setting.
 */
function quoteSqlString (value: string): string {
  return value.includes('\\')
    ? `E'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
    : `'${value.replace(/'/g, "''")}'`
}

// Whether pg-boss is installed in (db, schema): its version table is there. Null when the database
// can't be asked, so a failed connection keeps its own message. Read at most every 30 seconds per
// (db, schema), because the application's pg-boss installs the schema when it first starts.
const installedCache = new Map<string, { at: number, installed: Promise<boolean | null> }>()
const INSTALLED_RECHECK_MS = 30_000

export function isPgBossInstalled (dbUrl: string, schema: string, now = Date.now()): Promise<boolean | null> {
  const key = `${dbUrl}::${schema}`
  const hit = installedCache.get(key)
  if (hit && now - hit.at < INSTALLED_RECHECK_MS) return hit.installed

  // An unquoted name in the configuration is folded to lower case by Postgres.
  const installed = queryOne<{ installed: boolean }>(dbUrl, `
    SELECT EXISTS (
      SELECT 1 FROM pg_tables WHERE schemaname IN ($1::text, lower($1::text)) AND tablename = 'version'
    ) as "installed"
  `, [schema]).then((row) => row?.installed ?? null, () => null)
  installedCache.set(key, { at: now, installed })
  return installed
}

// Whether queue_stats has the wait and run time columns (schema v44, pg-boss 12.36), cached per
// (db, schema). Unlike the probes below, a missing answer is only kept for five minutes: a database
// is upgraded under a running dashboard when its application deploys, and the stats pages should
// pick the new columns up without a restart. Present stays present.
const latencyColumnsCache = new Map<string, { exists: boolean, checkedAt: number }>()
const LATENCY_RECHECK_MS = 5 * 60_000

// Reset the latency column capability cache (used by tests).
export function clearLatencyColumnsCache (): void {
  latencyColumnsCache.clear()
}

export async function hasLatencyColumns (dbUrl: string, schema: string): Promise<boolean> {
  const key = `${dbUrl}::${schema}`
  const cached = latencyColumnsCache.get(key)
  if (cached && (cached.exists || Date.now() - cached.checkedAt < LATENCY_RECHECK_MS)) return cached.exists

  validateIdentifier(schema)
  const row = await queryOne<{ exists: boolean }>(dbUrl, `
    SELECT COUNT(*)::int = 3 as "exists"
    FROM information_schema.columns
    WHERE table_schema = $1 AND table_name = 'queue_stats'
      AND column_name IN ('wait_bins', 'run_bins', 'ready_oldest_seconds')
  `, [schema])
  const exists = row?.exists ?? false
  latencyColumnsCache.set(key, { exists, checkedAt: Date.now() })
  return exists
}

// Get queues with cached stats, with optional pagination, filtering, and search
// Whether queue.ready_history (schema v35+) exists, cached per (db, schema) for the process lifetime.
// Lets the queues list/detail read the always-on sparkline column when present and degrade silently
// on older databases — without a per-row or per-load schema probe.
const readyHistoryColumnCache = new Map<string, boolean>()

// Reset the ready_history capability cache (used by tests).
export function clearReadyHistoryColumnCache (): void {
  readyHistoryColumnCache.clear()
}

async function hasReadyHistoryColumn (dbUrl: string, schema: string): Promise<boolean> {
  const key = `${dbUrl}::${schema}`
  const cached = readyHistoryColumnCache.get(key)
  if (cached !== undefined) return cached

  validateIdentifier(schema)
  const sql = `
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'queue' AND column_name = 'ready_history'
    ) as "exists"
  `
  const row = await queryOne<{ exists: boolean }>(dbUrl, sql, [schema])
  const exists = row?.exists ?? false
  readyHistoryColumnCache.set(key, exists)
  return exists
}

// Build the `, ready_history as "readyHistory"` SELECT fragment when the column exists, else ''.
async function readyHistoryColumn (dbUrl: string, schema: string): Promise<string> {
  return (await hasReadyHistoryColumn(dbUrl, schema)) ? ', ready_history as "readyHistory"' : ''
}

// The `blockedCount` SELECT fragment: queue.blocked_count arrived in v44 with the latency columns, so
// their probe covers it. Before v44 nothing counted blocked jobs apart, which reads as 0.
async function blockedCountColumn (dbUrl: string, schema: string): Promise<string> {
  return (await hasLatencyColumns(dbUrl, schema)) ? ', blocked_count as "blockedCount"' : ', 0 as "blockedCount"'
}

// Whether queue.paused_on (schema v48, pg-boss 12.40) exists, cached per (db, schema). A missing
// answer is kept for five minutes, as the latency probe's is, which picks the column up after an
// upgrade without a restart.
const pausedColumnCache = new Map<string, { exists: boolean, checkedAt: number }>()

// Reset the paused_on capability cache (used by tests).
export function clearPausedColumnCache (): void {
  pausedColumnCache.clear()
}

async function hasPausedColumn (dbUrl: string, schema: string): Promise<boolean> {
  const key = `${dbUrl}::${schema}`
  const cached = pausedColumnCache.get(key)
  if (cached && (cached.exists || Date.now() - cached.checkedAt < LATENCY_RECHECK_MS)) return cached.exists

  validateIdentifier(schema)
  const row = await queryOne<{ exists: boolean }>(dbUrl, `
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'queue' AND column_name = 'paused_on'
    ) as "exists"
  `, [schema])
  const exists = row?.exists ?? false
  pausedColumnCache.set(key, { exists, checkedAt: Date.now() })
  return exists
}

// The `paused` and `pausedOn` SELECT fragment. Before v48 no queue could be paused.
async function pausedColumns (dbUrl: string, schema: string): Promise<string> {
  return (await hasPausedColumn(dbUrl, schema))
    ? ', paused_on IS NOT NULL as paused, paused_on as "pausedOn"'
    : ', false as paused, null::timestamptz as "pausedOn"'
}

// Every paused queue and when it was paused. Empty before v48. For Pro's health verdicts, which
// read every queue with stats and not one page of the list.
export async function getPausedQueues (dbUrl: string, schema: string): Promise<Map<string, Date>> {
  const s = validateIdentifier(schema)
  if (!(await hasPausedColumn(dbUrl, schema))) return new Map()
  const rows = await query<{ name: string, pausedOn: Date }>(
    dbUrl,
    `SELECT name, paused_on as "pausedOn" FROM ${s}.queue WHERE paused_on IS NOT NULL`
  )
  return new Map(rows.map((row) => [row.name, row.pausedOn]))
}

// Whether schedule.kind and schedule.last_job_id (both schema v41+) exist, cached per (db, schema)
// like the ready_history probe above. One entry covers both columns because one migration added
// them; a database without them reads as a table of cron schedules that have never recorded a job,
// which is what it was before v41.
const scheduleColumnsCache = new Map<string, boolean>()

// Reset the schedule column capability cache (used by tests).
export function clearScheduleColumnsCache (): void {
  scheduleColumnsCache.clear()
}

async function hasScheduleKindColumns (dbUrl: string, schema: string): Promise<boolean> {
  const key = `${dbUrl}::${schema}`
  const cached = scheduleColumnsCache.get(key)
  if (cached !== undefined) return cached

  validateIdentifier(schema)
  const sql = `
    SELECT COUNT(*)::int = 2 as "exists"
    FROM information_schema.columns
    WHERE table_schema = $1 AND table_name = 'schedule' AND column_name IN ('kind', 'last_job_id')
  `
  const row = await queryOne<{ exists: boolean }>(dbUrl, sql, [schema])
  const exists = row?.exists ?? false
  scheduleColumnsCache.set(key, exists)
  return exists
}

// Build the `, kind, last_job_id as "lastJobId"` SELECT fragment when the columns exist, else ''.
async function scheduleKindColumns (dbUrl: string, schema: string): Promise<string> {
  return (await hasScheduleKindColumns(dbUrl, schema)) ? ', kind, last_job_id as "lastJobId"' : ''
}

// Build the WHERE conditions the queues list and its count share.
function queueListConditions (
  filter: 'all' | 'attention' | 'partitioned',
  search: string | undefined
): { conditions: string[]; params: unknown[] } {
  // pg-boss's own queues (the cron pass's `__pgboss__send-it`) are not the reader's.
  const conditions: string[] = ["NOT starts_with(name, '__pgboss__')"]
  const params: unknown[] = []

  if (filter === 'attention') {
    conditions.push('warning_queued > 0 AND queued_count > warning_queued')
  } else if (filter === 'partitioned') {
    conditions.push('partition = true')
  }

  if (search && search.trim()) {
    params.push(`%${search.trim().replace(/[\\%_]/g, '\\$&')}%`)
    conditions.push(`name ILIKE $${params.length}`)
  }

  return { conditions, params }
}

// One page of the queues list, filtered, searched and sorted.
export async function getQueuePage (
  dbUrl: string,
  schema: string,
  options: PageOptions & {
    filter?: 'all' | 'attention' | 'partitioned';
    search?: string;
  } & SortOptions
): Promise<ListPage<QueueResult>> {
  const s = validateIdentifier(schema)
  const readyHistoryCol = await readyHistoryColumn(dbUrl, schema)
  const blockedCol = await blockedCountColumn(dbUrl, schema)
  const pausedCol = await pausedColumns(dbUrl, schema)
  const { limit, cursor = {}, filter = 'all', search, sort, dir } = options
  const keys = sortKeys({ sort, dir }, QUEUE_SORT_COLUMNS, QUEUE_KEYS, QUEUE_KEYS)

  return keysetPage<QueueResult>(keys, cursor, limit, (plan) => {
    const { conditions, params } = queueListConditions(filter, search)
    if (plan.values) {
      conditions.push(keysetCondition(keys, params.length + 1, plan.backward))
      params.push(...plan.values)
    }
    params.push(limit + 1)
    const sql = `
      SELECT ${QUEUE_COLUMNS}${readyHistoryCol}${blockedCol}${pausedCol}, ${cursorSelect(keys)}
      FROM ${s}.queue
      ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
      ${keysetOrderBy(keys, plan.backward)}
      LIMIT $${params.length}
    `
    return query(dbUrl, sql, params)
  })
}

// Get total count of queues with optional filtering and search
export async function getQueueCount (
  dbUrl: string,
  schema: string,
  options: {
    filter?: 'all' | 'attention' | 'partitioned';
    search?: string;
  } = {}
): Promise<number> {
  const s = validateIdentifier(schema)
  const { filter = 'all', search } = options
  const { conditions, params } = queueListConditions(filter, search)

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  const sql = `SELECT COUNT(*)::int as count FROM ${s}.queue ${whereClause}`
  const result = await queryOne<{ count: number }>(dbUrl, sql, params)
  return result?.count ?? 0
}

// Get count of queues needing attention (backlog exceeding warning threshold)
export async function getProblemQueuesCount (
  dbUrl: string,
  schema: string
): Promise<number> {
  const s = validateIdentifier(schema)
  const sql = `
    SELECT COUNT(*)::int as count
    FROM ${s}.queue
    WHERE warning_queued > 0 AND queued_count > warning_queued
  `
  const result = await queryOne<{ count: number }>(dbUrl, sql)
  return result?.count ?? 0
}

// Get queues that have a backlog exceeding their warning threshold
// This is more efficient than fetching all queues and filtering client-side
export async function getProblemQueues (
  dbUrl: string,
  schema: string,
  limit: number = 10
): Promise<QueueResult[]> {
  const s = validateIdentifier(schema)
  const blockedCol = await blockedCountColumn(dbUrl, schema)
  const pausedCol = await pausedColumns(dbUrl, schema)
  const sql = `
    SELECT ${QUEUE_COLUMNS}${blockedCol}${pausedCol}
    FROM ${s}.queue
    WHERE warning_queued > 0 AND queued_count > warning_queued
    ORDER BY (queued_count - warning_queued) DESC
    LIMIT $1
  `
  return query<QueueResult>(dbUrl, sql, [limit])
}

// Get top queues by total job count
export async function getTopQueues (
  dbUrl: string,
  schema: string,
  limit: number = 5
): Promise<QueueResult[]> {
  const s = validateIdentifier(schema)
  const readyHistoryCol = await readyHistoryColumn(dbUrl, schema)
  const blockedCol = await blockedCountColumn(dbUrl, schema)
  const pausedCol = await pausedColumns(dbUrl, schema)
  const sql = `
    SELECT ${QUEUE_COLUMNS}${readyHistoryCol}${blockedCol}${pausedCol}
    FROM ${s}.queue
    ORDER BY total_count DESC
    LIMIT $1
  `
  return query<QueueResult>(dbUrl, sql, [limit])
}

// Get a single queue by name
export async function getQueue (
  dbUrl: string,
  schema: string,
  name: string
): Promise<QueueResult | null> {
  const s = validateIdentifier(schema)
  const readyHistoryCol = await readyHistoryColumn(dbUrl, schema)
  const blockedCol = await blockedCountColumn(dbUrl, schema)
  const pausedCol = await pausedColumns(dbUrl, schema)
  const sql = `
    SELECT ${QUEUE_COLUMNS}${readyHistoryCol}${blockedCol}${pausedCol}
    FROM ${s}.queue
    WHERE name = $1
  `
  return queryOne<QueueResult>(dbUrl, sql, [name])
}

// UUID v1-v8 / nil — used to short-circuit the id filter on garbage input rather
// than letting Postgres throw 22P02. Mirrors the strictness of the existing
// validateIdentifier helper above.
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface JobPageContext {
  now: Date;
  isDeadLetterQueue: boolean;
}

// What the job page needs beyond the row itself. `now` is the database's clock, because every job
// timestamp comes from it and a browser's clock can be off by more than a live counter can hide.
// A queue is a dead letter queue when at least one queue names it; which ones, and how many, the
// page does not need.
export async function getJobPageContext (
  dbUrl: string,
  schema: string,
  queueName: string
): Promise<JobPageContext> {
  const s = validateIdentifier(schema)
  const sql = `
    SELECT now() as now,
      EXISTS (SELECT 1 FROM ${s}.queue WHERE dead_letter = $1) as "isDeadLetterQueue"
  `
  const row = await queryOne<JobPageContext>(dbUrl, sql, [queueName])
  return row ?? { now: new Date(), isDeadLetterQueue: false }
}

// Whether at least one queue names this one as its dead letter queue, for the queue page's header.
export async function isDeadLetterQueue (
  dbUrl: string,
  schema: string,
  queueName: string
): Promise<boolean> {
  const s = validateIdentifier(schema)
  const row = await queryOne<{ exists: boolean }>(
    dbUrl,
    `SELECT EXISTS (SELECT 1 FROM ${s}.queue WHERE dead_letter = $1) as "exists"`,
    [queueName]
  )
  return row?.exists ?? false
}

export interface LinkedJob {
  id: string;
  name: string;
  state: 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed';
  createdOn: Date;
  startedOn: Date | null;
  completedOn: Date | null;
  retryCount: number;
  output: unknown;
}

// A job in another job's lineage, if it still exists. Looked up by (name, id), the primary key, so
// the caller has to know the queue; null covers both "deleted by retention" and "not in that queue".
export async function getLinkedJob (
  dbUrl: string,
  schema: string,
  queueName: string,
  id: string
): Promise<LinkedJob | null> {
  if (!UUID_REGEX.test(id)) return null
  const s = validateIdentifier(schema)
  const sql = `
    SELECT id, name, state,
      created_on as "createdOn",
      started_on as "startedOn",
      completed_on as "completedOn",
      retry_count as "retryCount",
      output
    FROM ${s}.job
    WHERE name = $1 AND id = $2
  `
  return queryOne<LinkedJob>(dbUrl, sql, [queueName, id])
}

export interface RecentJobsFilterOptions {
  state?: JobStateFilter | null;
  id?: string | null;
  queues?: string[] | null;
  minRetries?: number | null;
  data?: Record<string, unknown> | null;
  output?: Record<string, unknown> | null;
}

// The pending filter spelled as a list, not state < 'completed', so the planner can prove it implies
// job_i14's live-state predicate and read a queue's live jobs through it instead of its whole history.
const PENDING_CONDITION = "state IN ('created', 'retry', 'active')"

// Build the WHERE fragment getRecentJobs filters by.
// Returns the assembled clause (with leading WHERE if any conditions exist) plus
// the bound params. The caller appends its own LIMIT/OFFSET params after these.
function buildRecentJobsWhere (
  schema: string,
  options: RecentJobsFilterOptions
): { clause: string; conditions: string[]; params: unknown[]; impossible: boolean } {
  const conditions: string[] = []
  const params: unknown[] = []
  let paramIndex = 1

  const { state = null, id = null, queues = null, minRetries = null, data = null, output = null } = options

  if (state === 'pending') {
    conditions.push(PENDING_CONDITION)
  } else if (state && state !== 'all') {
    conditions.push(`state = $${paramIndex}::${schema}.job_state`)
    params.push(state)
    paramIndex++
  }

  if (id != null && id !== '') {
    if (!UUID_REGEX.test(id)) {
      // No row will ever match a malformed UUID — short-circuit so callers can
      // skip the query entirely.
      return { clause: '', conditions: [], params: [], impossible: true }
    }
    conditions.push(`id = $${paramIndex}::uuid`)
    params.push(id)
    paramIndex++
  }

  if (queues && queues.length > 0) {
    conditions.push(`name = ANY($${paramIndex}::text[])`)
    params.push(queues)
    paramIndex++
  }

  if (minRetries != null && minRetries > 0) {
    conditions.push(`retry_count >= $${paramIndex}::int`)
    params.push(minRetries)
    paramIndex++
  }

  if (data && Object.keys(data).length > 0) {
    conditions.push(`data @> $${paramIndex}::jsonb`)
    params.push(JSON.stringify(data))
    paramIndex++
  }

  if (output && Object.keys(output).length > 0) {
    conditions.push(`output @> $${paramIndex}::jsonb`)
    params.push(JSON.stringify(output))
    paramIndex++
  }

  const clause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  return { clause, conditions, params, impossible: false }
}

// Newest first across queues. The same id can sit in two queues (a redrive keeps it), so name ends
// the tie. The inner keys order each queue's own jobs; the outer ones are the same columns as the
// lateral subquery projects them.
const RECENT_JOB_KEYS: Key[] = [
  { expr: 'created_on', type: 'timestamptz', desc: true },
  { expr: 'id', type: 'uuid', desc: true },
  { expr: 'name', type: 'text', desc: true },
]
const RECENT_JOB_PAGE_KEYS: Key[] = [
  { expr: 'j."createdOn"', type: 'timestamptz', desc: true },
  { expr: 'j.id', type: 'uuid', desc: true },
  { expr: 'j.name', type: 'text', desc: true },
]
const FINISHED_JOB_KEYS: Key[] = [
  { expr: 'completed_on', type: 'timestamptz', desc: true },
  { expr: 'id', type: 'uuid', desc: true },
  { expr: 'name', type: 'text', desc: true },
]
const FINISHED_JOB_PAGE_KEYS: Key[] = [
  { expr: 'j."completedOn"', type: 'timestamptz', desc: true },
  { expr: 'j.id', type: 'uuid', desc: true },
  { expr: 'j.name', type: 'text', desc: true },
]

// The state filters job_i14's predicate covers.
const LIVE_STATE_FILTERS = new Set(['pending', 'created', 'retry', 'active', 'failed'])

// The most matching jobs a queue may hold and still be read whole through job_i14 and sorted.
const FEW_LIVE_JOBS = 500

// One page of recent jobs across queues. No index orders the job table by created_on alone, so each
// queue reads its own next page through job_i15 (name, created_on), or job_i16 for finished ones,
// and the pages are merged. That costs an index descent per queue, where a whole-table scan would
// cost a read of every job on every page view.
//
// A live state filter decides per queue. The planner knows only the whole table's mix of states, so
// left alone it walks job_i15 for a common state like created, and a queue with none reads its whole
// history to find that out. So a capped count through job_i14 comes first: a queue under the cap is
// read whole through job_i14 and sorted, and only a queue at it, where matches are dense, walks
// job_i15. That read is ordered by job_i14's own columns: with only a LIMIT, the planner can guess
// the cap is reached sooner by scanning the whole table, which costs a full read per queue.
export async function getRecentJobs (
  dbUrl: string,
  schema: string,
  options: RecentJobsFilterOptions & PageOptions & {
    jobColumns?: JobColumn[];
  }
): Promise<ListPage<JobResult>> {
  const s = validateIdentifier(schema)
  const { limit, cursor = {}, jobColumns = [], ...filters } = options
  const selectColumns = buildJobListSelect(jobColumns)

  const { conditions: jobConditions, params: filterParams, impossible } = buildRecentJobsWhere(s, filters)
  if (impossible) return EMPTY_PAGE

  const finished = isFinishedStateFilter(filters.state)
  const keys = finished ? FINISHED_JOB_KEYS : RECENT_JOB_KEYS
  const pageKeys = finished ? FINISHED_JOB_PAGE_KEYS : RECENT_JOB_PAGE_KEYS

  return keysetPage<JobResult>(pageKeys, cursor, limit, (plan) => {
    const params = [...filterParams]
    const conditions = ['name = q.name', ...jobConditions]
    if (finished) conditions.push(FINISHED_CONDITION)
    if (plan.values) {
      conditions.push(keysetCondition(keys, params.length + 1, plan.backward))
      params.push(...plan.values)
    }
    const queueFilter = filters.queues && filters.queues.length > 0
      ? `WHERE q.name = ANY($${params.push(filters.queues)}::text[])`
      : ''
    const limitParam = `$${params.push(limit + 1)}`
    const where = conditions.join(' AND ')

    const perQueue = LIVE_STATE_FILTERS.has(filters.state ?? '')
      ? `
      CROSS JOIN LATERAL (
        SELECT count(*) AS matching FROM (SELECT 1 FROM ${s}.job WHERE ${where} LIMIT ${FEW_LIVE_JOBS}) probe
      ) c
      CROSS JOIN LATERAL (
        (SELECT * FROM (SELECT ${selectColumns} FROM ${s}.job WHERE ${where} ORDER BY state, blocked, start_after LIMIT ${FEW_LIVE_JOBS}) j
          WHERE c.matching < ${FEW_LIVE_JOBS}
          ${keysetOrderBy(pageKeys, plan.backward)}
          LIMIT ${limitParam})
        UNION ALL
        (SELECT ${selectColumns} FROM ${s}.job
          WHERE ${where} AND c.matching >= ${FEW_LIVE_JOBS}
          ${keysetOrderBy(keys, plan.backward)}
          LIMIT ${limitParam})
      ) j`
      : `
      CROSS JOIN LATERAL (
        SELECT ${selectColumns}
        FROM ${s}.job
        WHERE ${where}
        ${keysetOrderBy(keys, plan.backward)}
        LIMIT ${limitParam}
      ) j`

    const sql = `
      SELECT j.*, ${cursorSelect(pageKeys)}
      FROM ${s}.queue q
      ${perQueue}
      ${queueFilter}
      ${keysetOrderBy(pageKeys, plan.backward)}
      LIMIT ${limitParam}
    `
    return query(dbUrl, sql, params)
  })
}

// Every queue name, for Pro's Status page. A picker searches with searchQueueNames instead.
export async function getQueueNames (
  dbUrl: string,
  schema: string
): Promise<string[]> {
  const s = validateIdentifier(schema)
  const sql = `SELECT name FROM ${s}.queue ORDER BY name`
  const rows = await query<{ name: string }>(dbUrl, sql)
  return rows.map(r => r.name)
}

/** How many names a queue picker shows before it asks the reader to type more. */
export const QUEUE_SEARCH_LIMIT = 20

// The first names containing `search` in name order, for a picker that searches as the reader types.
// One row more than the limit says whether there are more. The leading wildcard scans the queue
// table, which holds one row per queue.
export async function searchQueueNames (
  dbUrl: string,
  schema: string,
  search: string,
  limit = QUEUE_SEARCH_LIMIT
): Promise<{ names: string[], more: boolean }> {
  const s = validateIdentifier(schema)
  const pattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`
  const sql = `SELECT name FROM ${s}.queue WHERE name ILIKE $1 ORDER BY name LIMIT $2`
  const rows = await query<{ name: string }>(dbUrl, sql, [pattern, limit + 1])
  return { names: rows.slice(0, limit).map(r => r.name), more: rows.length > limit }
}

// One page of a queue's jobs, newest first, through job_i15 (name, created_on), or newest finished
// first through job_i16 (name, completed_on) for a finished state.
// Uses lightweight columns to avoid loading large payloads
// For counts, we use cached stats from the queue table instead of COUNT(*).
// Supports 'pending' filter for non-final states (created, retry, active)
// Supports 'all' filter for all states (no filtering)
export async function getJobs (
  dbUrl: string,
  schema: string,
  queueName: string,
  options: PageOptions & {
    state?: string | null;
    jobColumns?: JobColumn[];
  }
): Promise<ListPage<JobResult>> {
  const s = validateIdentifier(schema)
  const { state = null, limit, cursor = {}, jobColumns = [] } = options
  const selectColumns = buildJobListSelect(jobColumns)

  const finished = isFinishedStateFilter(state)
  const keys = finished ? QUEUE_FINISHED_JOB_KEYS : QUEUE_JOB_KEYS

  return keysetPage<JobResult>(keys, cursor, limit, (plan) => {
    const params: unknown[] = [queueName]
    const conditions = ['name = $1']
    if (state === 'pending') {
      conditions.push(PENDING_CONDITION)
    } else if (state !== 'all' && state !== null) {
      conditions.push(`state = $${params.push(state)}::${s}.job_state`)
    }
    if (finished) conditions.push(FINISHED_CONDITION)
    if (plan.values) {
      conditions.push(keysetCondition(keys, params.length + 1, plan.backward))
      params.push(...plan.values)
    }
    params.push(limit + 1)

    const sql = `
      SELECT ${selectColumns}, ${cursorSelect(keys)}
      FROM ${s}.job
      WHERE ${conditions.join(' AND ')}
      ${keysetOrderBy(keys, plan.backward)}
      LIMIT $${params.length}
    `
    return query(dbUrl, sql, params)
  })
}

// Get job counts from cached queue stats
// Maps state filters to the appropriate cached count from the queue table
// This avoids expensive COUNT(*) queries against the job table
export function getJobCountFromQueue (
  queue: QueueResult,
  stateFilter: string | null
): number | null {
  // Map state filters to cached counts where available
  // Note: created and retry are combined in queuedCount
  switch (stateFilter) {
    case null:
    case 'all':
      return queue.totalCount
    case 'pending':
      // Pending = all non-final states (created + retry + active)
      // queuedCount includes created + retry, activeCount includes active
      return queue.queuedCount + queue.activeCount
    case 'created':
    case 'retry':
      // queuedCount includes both created and retry states
      // We can't distinguish between them without querying, so return null
      return null
    case 'active':
      return queue.activeCount
    default:
      // For completed, cancelled, failed - no cached count available
      return null
  }
}

function isMissingTable (err: unknown): boolean {
  return !!err && typeof err === 'object' && 'code' in err && err.code === '42P01'
}

// One page of warnings, filtered by type and sorted.
// Returns an empty page if the warning table doesn't exist (persistWarnings not enabled)
export async function getWarnings (
  dbUrl: string,
  schema: string,
  options: PageOptions & {
    type?: string | null;
  } & SortOptions
): Promise<ListPage<WarningResult>> {
  const s = validateIdentifier(schema)
  const { type = null, limit, cursor = {}, sort, dir } = options
  const keys = sortKeys({ sort, dir }, WARNING_SORT_COLUMNS, WARNING_KEYS, [WARNING_KEYS[1]])

  try {
    return await keysetPage<WarningResult>(keys, cursor, limit, (plan) => {
      const params: unknown[] = [type]
      const conditions = ['($1::text IS NULL OR type = $1)']
      if (plan.values) {
        conditions.push(keysetCondition(keys, params.length + 1, plan.backward))
        params.push(...plan.values)
      }
      params.push(limit + 1)
      const sql = `
        SELECT
          id,
          type,
          message,
          data,
          created_on as "createdOn",
          ${cursorSelect(keys)}
        FROM ${s}.warning
        WHERE ${conditions.join(' AND ')}
        ${keysetOrderBy(keys, plan.backward)}
        LIMIT $${params.length}
      `
      return query(dbUrl, sql, params)
    })
  } catch (err: unknown) {
    if (isMissingTable(err)) return EMPTY_PAGE
    throw err
  }
}

// One recorded warning by id, or null when there is none (or no warning table at all).
export async function getWarning (
  dbUrl: string,
  schema: string,
  id: string
): Promise<WarningResult | null> {
  const s = validateIdentifier(schema)
  const sql = `
    SELECT id, type, message, data, created_on as "createdOn"
    FROM ${s}.warning
    WHERE id = $1
  `
  try {
    return await queryOne<WarningResult>(dbUrl, sql, [id])
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && err.code === '42P01') {
      return null
    }
    throw err
  }
}

// Get background async migration (BAM) entries, newest schema version first.
// Mirrors plans.getBamEntries in the pg-boss core (same column aliases).
// Returns an empty page if the bam table doesn't exist (schema predates async migrations).
export async function getBamEntries (
  dbUrl: string,
  schema: string,
  options: PageOptions & {
    status?: string | null;
  } & SortOptions
): Promise<ListPage<BamEntryResult>> {
  const s = validateIdentifier(schema)
  const { status = null, limit, cursor = {}, sort, dir } = options
  const keys = sortKeys({ sort, dir }, BAM_SORT_COLUMNS, BAM_KEYS, BAM_TIEBREAK)

  try {
    return await keysetPage<BamEntryResult>(keys, cursor, limit, (plan) => {
      const params: unknown[] = [status]
      const conditions = ['($1::text IS NULL OR status = $1)']
      if (plan.values) {
        conditions.push(keysetCondition(keys, params.length + 1, plan.backward))
        params.push(...plan.values)
      }
      params.push(limit + 1)
      const sql = `
        SELECT
          id,
          name,
          version,
          status,
          queue,
          table_name as "table",
          command,
          error,
          created_on as "createdOn",
          started_on as "startedOn",
          completed_on as "completedOn",
          ${cursorSelect(keys)}
        FROM ${s}.bam
        WHERE ${conditions.join(' AND ')}
        ${keysetOrderBy(keys, plan.backward)}
        LIMIT $${params.length}
      `
      return query(dbUrl, sql, params)
    })
  } catch (err: unknown) {
    if (isMissingTable(err)) return EMPTY_PAGE
    throw err
  }
}

// One background async migration by id, or null when there is none (or no bam table at all).
export async function getBamEntry (
  dbUrl: string,
  schema: string,
  id: string
): Promise<BamEntryResult | null> {
  const s = validateIdentifier(schema)
  const sql = `
    SELECT
      id,
      name,
      version,
      status,
      queue,
      table_name as "table",
      command,
      error,
      created_on as "createdOn",
      started_on as "startedOn",
      completed_on as "completedOn"
    FROM ${s}.bam
    WHERE id = $1
  `
  try {
    return await queryOne<BamEntryResult>(dbUrl, sql, [id])
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && err.code === '42P01') {
      return null
    }
    throw err
  }
}

// Get BAM entry count (for pagination), optionally filtered by status.
// Returns 0 if the bam table doesn't exist.
export async function getBamCount (
  dbUrl: string,
  schema: string,
  status?: string | null
): Promise<number> {
  const s = validateIdentifier(schema)
  const sql = `
    SELECT COUNT(*)::int as count
    FROM ${s}.bam
    WHERE ($1::text IS NULL OR status = $1)
  `
  try {
    const result = await queryOne<{ count: number }>(dbUrl, sql, [status ?? null])
    return result?.count ?? 0
  } catch (err: unknown) {
    // Table doesn't exist - schema predates background async migrations
    if (err && typeof err === 'object' && 'code' in err && err.code === '42P01') {
      return 0
    }
    throw err
  }
}

// Get aggregated BAM counts grouped by status, for the summary cards and the
// Overview widget. Mirrors plans.getBamStatus in the pg-boss core.
// Returns [] if the bam table doesn't exist.
export async function getBamStatusSummary (
  dbUrl: string,
  schema: string
): Promise<BamStatusSummary[]> {
  const s = validateIdentifier(schema)
  const sql = `
    SELECT status, count(*)::int as count, max(created_on) as "lastCreatedOn"
    FROM ${s}.bam
    GROUP BY status
  `
  try {
    return await query<BamStatusSummary>(dbUrl, sql)
  } catch (err: unknown) {
    // Table doesn't exist - schema predates background async migrations
    if (err && typeof err === 'object' && 'code' in err && err.code === '42P01') {
      return []
    }
    throw err
  }
}

export async function getQueueStats (
  dbUrl: string,
  schema: string
): Promise<QueueStats> {
  const s = validateIdentifier(schema)
  const sql = `
    SELECT
      COALESCE(SUM(deferred_count), 0)::int as "totalDeferred",
      COALESCE(SUM(queued_count), 0)::int as "totalQueued",
      COALESCE(SUM(ready_count), 0)::int as "totalReady",
      COALESCE(SUM(active_count), 0)::int as "totalActive",
      COALESCE(SUM(failed_count), 0)::int as "totalFailed",
      COALESCE(SUM(total_count), 0)::int as "totalJobs",
      COUNT(*)::int as "queueCount"
    FROM ${s}.queue
  `
  const result = await queryOne<QueueStats>(dbUrl, sql)
  return (
    result ?? {
      totalDeferred: 0,
      totalQueued: 0,
      totalReady: 0,
      totalActive: 0,
      totalFailed: 0,
      totalJobs: 0,
      queueCount: 0,
    }
  )
}

// Per-bucket aggregate over a count column. Mirrors STATS_AGG in src/plans.ts. The function name
// can't be a bind parameter so it's interpolated — safe because callers run `aggregate` through
// resolveAggregate first. Cast back to int so node-postgres returns JS numbers, not numeric strings.
const STATS_AGG = {
  max: (c: string) => `max(${c})::int`,
  min: (c: string) => `min(${c})::int`,
  avg: (c: string) => `round(avg(${c}))::int`,
} as const

export function resolveAggregate (aggregate?: string | null): QueueStatsAggregate {
  return aggregate === 'min' || aggregate === 'avg' ? aggregate : 'max'
}

export interface QueueStatsHistoryOptions {
  from?: Date | null;
  to?: Date | null;
  aggregate?: QueueStatsAggregate | string | null;
  maxDataPoints?: number;
}

// Downsampled history for one queue: group the recorded series into ~maxDataPoints fixed-width
// time buckets and collapse each with `aggregate`. Mirrors plans.getQueueStatsHistoryBucketed
// (auto mode) in the pg-boss core — the epoch-floor bucket key avoids date_bin() (PG14+) so it runs
// on PostgreSQL 13+/CockroachDB/Yugabyte, and buckets align to the Unix epoch so boundaries are
// stable across calls. capturedOn is returned as epoch seconds (float8 → JS number) for charting.
// Returns points ascending by time. [] when queue_stats is absent (schema predates v35).
export async function getQueueStatsHistory (
  dbUrl: string,
  schema: string,
  name: string,
  options: QueueStatsHistoryOptions = {}
): Promise<QueueStatsPoint[]> {
  const s = validateIdentifier(schema)
  const { from = null, to = null } = options
  const agg = STATS_AGG[resolveAggregate(options.aggregate)]
  const maxDataPoints = Number.isInteger(options.maxDataPoints) && (options.maxDataPoints as number) > 0
    ? (options.maxDataPoints as number)
    : 100

  // Inner query keeps the newest maxDataPoints buckets (epoch-aligned bucketing can straddle a
  // boundary and emit one extra), then the outer flips to ascending order for plotting.
  const sql = `
    WITH extent AS (
      SELECT min(captured_on) AS lo, max(captured_on) AS hi
      FROM ${s}.queue_stats
      WHERE name = $1
    ),
    bounds AS (
      SELECT
        greatest(coalesce($2::timestamptz, lo), lo) AS lo,
        least(coalesce($3::timestamptz, hi), hi)    AS hi
      FROM extent
    ),
    w AS (
      SELECT greatest(1, ceil(extract(epoch from (hi - lo)) / greatest($4, 1))::bigint)::bigint AS secs
      FROM bounds
    )
    SELECT * FROM (
      SELECT
        (floor(extract(epoch from captured_on) / w.secs) * w.secs)::float8 as "capturedOn",
        ${agg('deferred_count')} as "deferredCount",
        ${agg('queued_count')}   as "queuedCount",
        ${agg('ready_count')}    as "readyCount",
        ${agg('active_count')}   as "activeCount",
        ${agg('failed_count')}   as "failedCount",
        ${agg('total_count')}    as "totalCount"
      FROM ${s}.queue_stats, w
      WHERE name = $1
        AND ($2::timestamptz IS NULL OR captured_on >= $2)
        AND ($3::timestamptz IS NULL OR captured_on <= $3)
      GROUP BY 1
      ORDER BY 1 DESC
      LIMIT $4
    ) t
    ORDER BY t."capturedOn" ASC
  `
  try {
    return await query<QueueStatsPoint>(dbUrl, sql, [name, from, to, maxDataPoints])
  } catch (err: unknown) {
    // Table doesn't exist - schema predates queue stats (v35)
    if (err && typeof err === 'object' && 'code' in err && err.code === '42P01') {
      return []
    }
    throw err
  }
}

export interface QueueThroughputOptions {
  from: Date;
  to: Date;
  bucketSeconds: number;
  /**
   * False leaves each bucket's wait and run histograms out, for a caller that only needs them
   * summed over a whole window: `getLatencyWindows` gives those for far less.
   */
  histograms?: boolean;
}

// Throughput over [from, to), in fixed epoch-aligned buckets of bucketSeconds, for one queue or,
// with no name, for every queue at once. The counters are bucketed on delta_on, the end of the
// window a pass counted, and the ready gauge on captured_on; core puts delta_on 10 seconds behind
// captured_on, so the two are aggregated apart and joined on queue and bucket. Passes are unevenly
// spaced, so a rate is sum(delta) / sum(delta_seconds), never delta / bucket width. The captured_on
// bound on the counters keeps the index and partition pruning; its 15-minute margin covers the lag
// with room to spare. Only buckets with data come back: the caller fills gaps.
//
// With the v44 columns, each bucket also carries the wait and run histograms of its passes, 48
// slots each with null where no job landed, summed slot by slot here with those nulls as 0, so a
// bucket comes back as one histogram however many passes it covers. A bucket whose passes counted
// no finished jobs comes back all zeros; one they did not measure at all comes back null. The sums
// are one aggregate per slot in the same pass as the counters, not an unnest: expanding every pass
// into its 48 slots and sorting them back cost a second for two hours of 70 queues.
function throughputSql (s: string, oneQueue: boolean, latency: boolean, histograms = true): string {
  const byName = oneQueue ? 'AND name = $4' : ''
  const counterBucket = '(floor(extract(epoch from delta_on) / $3) * $3)::float8'
  const counterWhere = `captured_on >= $1 AND captured_on < $2::timestamptz + interval '15 minutes'
        AND delta_on >= $1 AND delta_on < $2
        AND delta_seconds > 0
        ${byName}`
  const bins = latency && histograms
  const binAgg = bins
    ? `,
        ${slotSums('wait_bins')},
        ${slotSums('run_bins')}`
    : ''
  const binCols = bins
    ? `
      d.wait_bins                   AS "waitBins",
      d.run_bins                    AS "runBins",`
    : ''
  const latencyAgg = latency
    ? `,
        max(ready_oldest_seconds) AS ready_oldest_seconds${binAgg}`
    : ''
  const latencyCols = latency
    ? `,${binCols}
      d.ready_oldest_seconds        AS "readyOldestSeconds"`
    : ''
  return `
    WITH d AS (
      SELECT
        name,
        ${counterBucket} AS t,
        sum(created_delta)::float8   AS created,
        sum(completed_delta)::float8 AS completed,
        sum(failed_delta)::float8    AS failed,
        sum(delta_seconds)::float8   AS secs${latencyAgg}
      FROM ${s}.queue_stats
      WHERE ${counterWhere}
      GROUP BY 1, 2
    ),
    g AS (
      SELECT
        name,
        (floor(extract(epoch from captured_on) / $3) * $3)::float8 AS t,
        max(ready_count)::int AS ready
      FROM ${s}.queue_stats
      WHERE captured_on >= $1 AND captured_on < $2
        ${byName}
      GROUP BY 1, 2
    )
    SELECT
      coalesce(d.name, g.name)      AS name,
      coalesce(d.t, g.t)            AS "bucketStart",
      d.created / d.secs * 60       AS "arrivedPerMin",
      d.completed / d.secs * 60     AS "completedPerMin",
      d.failed / d.secs * 60        AS "failedPerMin",
      g.ready                       AS "readyCount"${latencyCols}
    FROM d FULL JOIN g ON g.name = d.name AND g.t = d.t
    ORDER BY 1, 2
  `
}

// One histogram column's 48 slots, each summed over the group with no job as 0, or null when no row
// in the group measured at all. One aggregate per slot, never an unnest: see throughputSql.
function slotSums (column: string): string {
  return `CASE WHEN count(${column}) > 0 THEN ARRAY[${Array.from({ length: LATENCY_SLOTS }, (_, i) => `coalesce(sum(${column}[${i + 1}]), 0)`).join(', ')}]::int[] END AS ${column}`
}

type ThroughputRow = QueueThroughputPoint & { name: string }

type LatencyRow = ThroughputRow & {
  waitBins?: unknown
  runBins?: unknown
}

// A bucket's summed counts, one per slot: zeros where its passes measured and no job finished, null
// where they did not measure. CockroachDB hands integers over as strings.
function toBins (bins: unknown): number[] | null {
  return Array.isArray(bins) && bins.length === LATENCY_SLOTS ? bins.map(n => (n == null ? 0 : Number(n))) : null
}

async function queryThroughput (
  dbUrl: string,
  schema: string,
  options: QueueThroughputOptions,
  name?: string
): Promise<ThroughputRow[]> {
  const s = validateIdentifier(schema)
  const bucketSeconds = Math.max(1, Math.floor(options.bucketSeconds))
  const params: unknown[] = [options.from, options.to, bucketSeconds]
  if (name !== undefined) params.push(name)
  try {
    const latency = await hasLatencyColumns(dbUrl, schema)
    const rows = await query<LatencyRow>(dbUrl, throughputSql(s, name !== undefined, latency, options.histograms ?? true), params)
    if (!latency) return rows
    return rows.map(({ waitBins, runBins, ...row }) => ({
      ...row,
      waitBins: toBins(waitBins),
      runBins: toBins(runBins),
      readyOldestSeconds: row.readyOldestSeconds == null ? null : Number(row.readyOldestSeconds),
    }))
  } catch (err: unknown) {
    // 42P01: no queue_stats (before v35). 42703: no delta columns (before v43).
    if (err && typeof err === 'object' && 'code' in err && (err.code === '42P01' || err.code === '42703')) {
      return []
    }
    throw err
  }
}

// One queue's throughput, buckets ascending. [] before v43 or before v35.
export async function getQueueThroughput (
  dbUrl: string,
  schema: string,
  name: string,
  options: QueueThroughputOptions
): Promise<QueueThroughputPoint[]> {
  const rows = await queryThroughput(dbUrl, schema, options, name)
  return rows.map(({ name: _name, ...point }) => point)
}

// Every queue's throughput in one query, for the /stats overview: one entry per queue that has
// stats in the window, by name, buckets ascending. A queue with no rows in the window is absent.
export async function getThroughputOverview (
  dbUrl: string,
  schema: string,
  options: QueueThroughputOptions
): Promise<QueueThroughputSeries[]> {
  const series: QueueThroughputSeries[] = []
  for (const { name, ...point } of await queryThroughput(dbUrl, schema, options)) {
    const last = series[series.length - 1]
    if (last?.name === name) last.points.push(point)
    else series.push({ name, points: [point] })
  }
  return series
}

export interface LatencyWindowRow {
  name: string;
  window: 'previous' | 'current';
  waitBins: number[] | null;
  runBins: number[] | null;
}

// Every queue's wait and run histograms summed over each of two windows, by when their passes
// counted, as a list's tiles show them: two histograms a queue rather than one a bucket. With
// `names`, only those queues, each read through queue_stats_i1. [] before the v44 columns.
export async function getLatencyWindows (
  dbUrl: string,
  schema: string,
  windows: { previous: { from: Date, to: Date }, current: { from: Date, to: Date } },
  names?: string[]
): Promise<LatencyWindowRow[]> {
  const s = validateIdentifier(schema)
  if (names?.length === 0) return []
  if (!(await hasLatencyColumns(dbUrl, schema))) return []
  const sql = `
    SELECT * FROM (
      SELECT
        name,
        CASE WHEN delta_on >= $3 AND delta_on < $4 THEN 'current'
             WHEN delta_on >= $1 AND delta_on < $2 THEN 'previous' END AS "window",
        ${slotSums('wait_bins')},
        ${slotSums('run_bins')}
      FROM ${s}.queue_stats
      WHERE captured_on >= least($1::timestamptz, $3::timestamptz)
        AND captured_on < greatest($2::timestamptz, $4::timestamptz) + interval '15 minutes'
        AND delta_on >= least($1::timestamptz, $3::timestamptz)
        AND delta_on < greatest($2::timestamptz, $4::timestamptz)
        AND delta_seconds > 0
        ${names ? 'AND name = ANY($5::text[])' : ''}
      GROUP BY 1, 2
    ) w
    WHERE "window" IS NOT NULL
  `
  const params: unknown[] = [windows.previous.from, windows.previous.to, windows.current.from, windows.current.to]
  if (names) params.push(names)
  try {
    const rows = await query<{ name: string, window: 'previous' | 'current', wait_bins: unknown, run_bins: unknown }>(
      dbUrl, sql, params
    )
    return rows.map((row) => ({ name: row.name, window: row.window, waitBins: toBins(row.wait_bins), runBins: toBins(row.run_bins) }))
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && (err.code === '42P01' || err.code === '42703')) {
      return []
    }
    throw err
  }
}

// Whether queue stats are being collected. Schema v35 creates the queue_stats table, and only its
// inserts wait on persistQueueStats. Collecting means the table exists and holds at least one row,
// which also reads an instance just switched on, with no snapshot yet, as not collecting. A 42P01
// means the schema predates v35. Without stats the queue and metrics pages draw gray charts.
export async function getQueueStatsCollectionStatus (
  dbUrl: string,
  schema: string
): Promise<{ available: boolean }> {
  const s = validateIdentifier(schema)
  const sql = `SELECT EXISTS (SELECT 1 FROM ${s}.queue_stats LIMIT 1) as available`
  try {
    const row = await queryOne<{ available: boolean }>(dbUrl, sql)
    return { available: row?.available ?? false }
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && err.code === '42P01') {
      return { available: false }
    }
    throw err
  }
}

// The instance registry (schema v44+) as core's getInstances() reads it, with the database's clock
// so the page judges ages against the same time the live column did. 42P01 is a schema that
// predates the registry.
export async function getInstanceRegistry (
  dbUrl: string,
  schema: string
): Promise<{ available: boolean, instances: Instance[], checkedOn: Date }> {
  const s = validateIdentifier(schema)
  const sql = `
    SELECT
      id,
      name,
      host,
      pid,
      version,
      node_version as "nodeVersion",
      application_name as "applicationName",
      heartbeat_seconds as "heartbeatSeconds",
      supervise,
      schedule,
      migrate,
      persist_queue_stats as "persistQueueStats",
      persist_warnings as "persistWarnings",
      pool_max as "poolMax",
      pool_total as "poolTotal",
      pool_idle as "poolIdle",
      pool_waiting as "poolWaiting",
      workers,
      metrics,
      config,
      crash_restarts as "crashRestarts",
      crash_restarts_since as "crashRestartsSince",
      started_on as "startedOn",
      heartbeat_on as "heartbeatOn",
      stopped_on as "stoppedOn",
      stopped_on IS NULL AND heartbeat_on >= ${s}.job_now() - heartbeat_seconds * 3 * interval '1 second' as live,
      ${s}.job_now() as "checkedOn"
    FROM ${s}.instance
    ORDER BY started_on, id
  `
  try {
    const rows = await query<Instance & { checkedOn: Date }>(dbUrl, sql)
    // CockroachDB returns its INT8 columns as strings, and its jsonb as text through some drivers.
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))
    const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v)
    const checkedOn = rows[0]?.checkedOn ?? (await queryOne<{ now: Date }>(dbUrl, `SELECT ${s}.job_now() as now`))!.now
    return {
      available: true,
      checkedOn: new Date(checkedOn),
      instances: rows.map(({ checkedOn: _c, ...row }) => ({
        ...row,
        pid: Number(row.pid),
        heartbeatSeconds: Number(row.heartbeatSeconds),
        poolMax: num(row.poolMax),
        poolTotal: num(row.poolTotal),
        poolIdle: num(row.poolIdle),
        poolWaiting: num(row.poolWaiting),
        workers: json(row.workers) ?? [],
        metrics: json(row.metrics),
        config: json(row.config) ?? {},
        crashRestarts: Number(row.crashRestarts),
      })),
    }
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && err.code === '42P01') {
      return { available: false, instances: [], checkedOn: new Date() }
    }
    throw err
  }
}

// One page of schedules, sorted.
export async function getSchedules (
  dbUrl: string,
  schema: string,
  options: PageOptions & SortOptions
): Promise<ListPage<ScheduleResult>> {
  const s = validateIdentifier(schema)
  const { limit, cursor = {}, sort, dir } = options
  const keys = sortKeys({ sort, dir }, SCHEDULE_SORT_COLUMNS, SCHEDULE_KEYS, SCHEDULE_KEYS)
  const kindColumns = await scheduleKindColumns(dbUrl, schema)

  return keysetPage<ScheduleResult>(keys, cursor, limit, (plan) => {
    const params: unknown[] = []
    const where = plan.values ? `WHERE ${keysetCondition(keys, 1, plan.backward)}` : ''
    if (plan.values) params.push(...plan.values)
    params.push(limit + 1)
    const sql = `
      SELECT
        name,
        key,
        cron,
        timezone,
        data,
        options,
        created_on as "createdOn",
        updated_on as "updatedOn"${kindColumns},
        ${cursorSelect(keys)}
      FROM ${s}.schedule
      ${where}
      ${keysetOrderBy(keys, plan.backward)}
      LIMIT $${params.length}
    `
    return query(dbUrl, sql, params)
  })
}

export async function getScheduleCount (dbUrl: string, schema: string): Promise<number> {
  const s = validateIdentifier(schema)
  const sql = `SELECT COUNT(*)::int as count FROM ${s}.schedule`

  const result = await queryOne<{ count: number }>(dbUrl, sql)
  return result?.count ?? 0
}

export async function getSchedule (
  dbUrl: string,
  schema: string,
  name: string,
  key: string
): Promise<ScheduleResult | null> {
  const s = validateIdentifier(schema)
  const kindColumns = await scheduleKindColumns(dbUrl, schema)
  const sql = `
    SELECT
      name,
      key,
      cron,
      timezone,
      data,
      options,
      created_on as "createdOn",
      updated_on as "updatedOn"${kindColumns}
    FROM ${s}.schedule
    WHERE name = $1 AND key = $2
  `

  return await queryOne<ScheduleResult>(dbUrl, sql, [name, key])
}

// One row per event. With `queue`, only the events that queue is subscribed to, each still listing
// every queue subscribed to it.
export async function getSubscriptions (
  dbUrl: string,
  schema: string,
  options: PageOptions & { queue?: string | null } & SortOptions
): Promise<ListPage<SubscriptionResult>> {
  const s = validateIdentifier(schema)
  const { queue, limit, cursor = {}, sort, dir } = options
  const keys = sortKeys({ sort, dir }, SUBSCRIPTION_SORT_COLUMNS, SUBSCRIPTION_KEYS, SUBSCRIPTION_KEYS)

  return keysetPage<SubscriptionResult>(keys, cursor, limit, (plan) => {
    const params: unknown[] = []
    const where = queue ? `WHERE event IN (SELECT event FROM ${s}.subscription WHERE name = $${params.push(queue)})` : ''
    const past = plan.values ? `WHERE ${keysetCondition(keys, params.length + 1, plan.backward)}` : ''
    if (plan.values) params.push(...plan.values)
    params.push(limit + 1)

    const sql = `
      SELECT *, ${cursorSelect(keys)} FROM (
        SELECT
          event,
          array_agg(name ORDER BY name) as queues,
          max(updated_on) as "updatedOn"
        FROM ${s}.subscription
        ${where}
        GROUP BY event
      ) events
      ${past}
      ${keysetOrderBy(keys, plan.backward)}
      LIMIT $${params.length}
    `
    return query(dbUrl, sql, params)
  })
}

// The queues subscribed to one event, by name, each with when it subscribed. Empty for an event
// nobody is subscribed to.
export async function getSubscription (
  dbUrl: string,
  schema: string,
  event: string
): Promise<Array<{ name: string, createdOn: Date, updatedOn: Date }>> {
  const s = validateIdentifier(schema)
  const sql = `
    SELECT name, created_on as "createdOn", updated_on as "updatedOn"
    FROM ${s}.subscription
    WHERE event = $1
    ORDER BY name
  `
  return await query<{ name: string, createdOn: Date, updatedOn: Date }>(dbUrl, sql, [event])
}

export async function getSubscriptionEventCount (
  dbUrl: string,
  schema: string,
  queue?: string | null
): Promise<number> {
  const s = validateIdentifier(schema)
  const sql = queue
    ? `SELECT COUNT(*)::int as count FROM ${s}.subscription WHERE name = $1`
    : `SELECT COUNT(DISTINCT event)::int as count FROM ${s}.subscription`

  const result = await queryOne<{ count: number }>(dbUrl, sql, queue ? [queue] : [])
  return result?.count ?? 0
}

// A job row's columns by the name findJobs() gives each one, so the page reads the same shape core
// returns. Columns a schema older than the dashboard's lacks are absent from the row and left out.
const JOB_FIELDS: Record<string, string> = {
  id: 'id',
  name: 'name',
  data: 'data',
  retry_count: 'retryCount',
  expire_seconds: 'expireInSeconds',
  heartbeat_seconds: 'heartbeatSeconds',
  group_id: 'groupId',
  group_tier: 'groupTier',
  policy: 'policy',
  state: 'state',
  priority: 'priority',
  retry_limit: 'retryLimit',
  retry_delay: 'retryDelay',
  retry_backoff: 'retryBackoff',
  retry_delay_max: 'retryDelayMax',
  start_after: 'startAfter',
  started_on: 'startedOn',
  singleton_key: 'singletonKey',
  singleton_on: 'singletonOn',
  deletion_seconds: 'deleteAfterSeconds',
  heartbeat_on: 'heartbeatOn',
  created_on: 'createdOn',
  completed_on: 'completedOn',
  keep_until: 'keepUntil',
  dead_letter: 'deadLetter',
  blocked: 'blocked',
  blocking: 'blocking',
  pending_dependencies: 'pendingDependencies',
  output: 'output',
  source_name: 'sourceName',
  source_id: 'sourceId',
  source_created_on: 'sourceCreatedOn',
  source_retry_count: 'sourceRetryCount',
  source_output: 'sourceOutput',
  source_root_id: 'sourceRootId',
}

// One job as findJobs() returns it, read with SQL like every other page rather than through a started
// PgBoss, whose start() refuses any schema version but its own.
export async function getJobById<T = object> (
  dbUrl: string,
  schema: string,
  name: string,
  id: string
): Promise<JobWithMetadata<T> | null> {
  if (!UUID_REGEX.test(id)) return null
  const s = validateIdentifier(schema)
  const row = await queryOne<Record<string, unknown>>(dbUrl, `SELECT * FROM ${s}.job WHERE name = $1 AND id = $2`, [name, id])
  if (!row) return null

  const job: Record<string, unknown> = {}
  for (const [column, field] of Object.entries(JOB_FIELDS)) {
    if (column in row) job[field] = row[column]
  }
  return job as unknown as JobWithMetadata<T>
}
