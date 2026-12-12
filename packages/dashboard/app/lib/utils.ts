// Shared utility functions for the dashboard

import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn (...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * Parse and validate a page number from URL search params
 * Returns 1 for invalid/missing values
 */
export function parsePageNumber (value: string | null): number {
  if (!value) return 1
  const parsed = parseInt(value, 10)
  if (isNaN(parsed) || parsed < 1) return 1
  return parsed
}

// The lists page with a keyset cursor (`after` or `before` in the URL), not an offset. `page` is
// only the counter shown beside Previous and Next, so without a cursor the page is the first one.
export function parsePaging (searchParams: URLSearchParams): { page: number; cursor: { after: string | null; before: string | null } } {
  const after = searchParams.get('after')
  const before = searchParams.get('before')
  const page = after || before ? parsePageNumber(searchParams.get('page')) : 1
  return { page, cursor: { after, before } }
}

// What a loader reports about a page's position, as pagingSearchParams needs it.
export interface PagePosition {
  page: number;
  nextCursor: string | null;
  prevCursor: string | null;
}

// Drop the paging params, so a changed filter or sort starts again from the first page.
export function resetPaging (params: URLSearchParams): URLSearchParams {
  params.delete('page')
  params.delete('after')
  params.delete('before')
  return params
}

// The URL params for moving from the current page to `newPage`, one step either way. Page 1 drops
// the cursor, so it is always the true start of the list.
export function pagingSearchParams (current: URLSearchParams, newPage: number, position: PagePosition): URLSearchParams {
  const params = resetPaging(new URLSearchParams(current))
  if (newPage <= 1) return params
  const forward = newPage > position.page
  const cursor = forward ? position.nextCursor : position.prevCursor
  if (!cursor) return params
  params.set(forward ? 'after' : 'before', cursor)
  params.set('page', String(newPage))
  return params
}

/**
 * Format a date as a relative time string (e.g., "5m ago", "2h ago")
 */
export function formatTimeAgo (date: Date): string {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000)

  if (seconds < 60) return 'just now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}

/**
 * Format a future date as a relative time string (e.g., "in 5m", "in 2h", "in 3d").
 */
export function formatTimeUntil (date: Date): string {
  const seconds = Math.floor((date.getTime() - Date.now()) / 1000)

  if (seconds <= 0) return 'now'
  if (seconds < 60) return 'in <1m'
  if (seconds < 3600) return `in ${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `in ${Math.floor(seconds / 3600)}h`
  return `in ${Math.floor(seconds / 86400)}d`
}

/**
 * Format a date for display in tables/lists
 */
export function formatDate (date: Date): string {
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

/**
 * Format a date with seconds for warnings/logs
 */
export function formatDateWithSeconds (date: Date): string {
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  })
}

// Valid job states
export const JOB_STATES = [
  'created',
  'retry',
  'active',
  'completed',
  'cancelled',
  'failed',
] as const

export type JobStateValue = (typeof JOB_STATES)[number]

// Special filters
export const PENDING_FILTER = 'pending' as const // Non-final states (created, retry, active)
export const ALL_STATES_FILTER = 'all' as const // All states (no filter)
export const DEFAULT_STATE_FILTER = PENDING_FILTER // Default filter when none specified

export type JobStateFilter = JobStateValue | typeof PENDING_FILTER | typeof ALL_STATES_FILTER

const FINISHED_STATE_FILTERS: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed'])

export function isFinishedStateFilter (state: string | null | undefined): boolean {
  return state != null && FINISHED_STATE_FILTERS.has(state)
}

// The job column a list with this state filter is ordered by, newest first: when a job finished for
// a finished state, when it was created otherwise.
export function jobListSortColumn (state: string | null | undefined): 'createdOn' | 'completedOn' {
  return isFinishedStateFilter(state) ? 'completedOn' : 'createdOn'
}

/**
 * Validate a job state filter value
 * Accepts individual states, 'pending' for non-final states, or 'all' for all states
 */
export function isValidJobState (value: string | null): value is JobStateFilter | null {
  if (value === null) return true
  if (value === PENDING_FILTER) return true
  if (value === ALL_STATES_FILTER) return true
  return JOB_STATES.includes(value as JobStateValue)
}

// Badge variant mappings for job states
export type BadgeVariant = 'gray' | 'primary' | 'success' | 'warning' | 'error'

export const JOB_STATE_VARIANTS: Record<JobStateValue, BadgeVariant> = {
  created: 'gray',
  retry: 'warning',
  active: 'primary',
  completed: 'success',
  cancelled: 'gray',
  failed: 'error',
}

// Filter options for job states (for dropdowns)
export const JOB_STATE_OPTIONS: { value: JobStateFilter; label: string }[] = [
  { value: ALL_STATES_FILTER, label: 'All States' },
  { value: PENDING_FILTER, label: 'Unfinished' },
  ...JOB_STATES.map((state) => ({
    value: state,
    label: state.charAt(0).toUpperCase() + state.slice(1),
  })),
]

// Maximum number of key=value rows accepted per JSON filter (data / output).
// Bounded to keep the resulting JSONB payload and URL length reasonable.
export const MAX_JSON_FILTER_PAIRS = 10

export interface JsonFilterPair {
  key: string;
  value: string;
}

export interface SearchParamPair {
  key: string;
  value: string;
}

export function parseSearchParamPairs (
  searchParams: URLSearchParams,
  paramName: string,
  separator = '|'
): SearchParamPair[] {
  return searchParams.getAll(paramName).map(rawValue => {
    const separatorIndex = rawValue.indexOf(separator)
    return {
      key: (separatorIndex >= 0 ? rawValue.slice(0, separatorIndex) : rawValue).trim(),
      value: separatorIndex >= 0 ? rawValue.slice(separatorIndex + separator.length).trim() : '',
    }
  })
}

export function appendSearchParamPairs (
  searchParams: URLSearchParams,
  paramName: string,
  pairs: SearchParamPair[],
  separator = '|'
): void {
  for (const pair of pairs) {
    searchParams.append(paramName, `${pair.key}${separator}${pair.value}`)
  }
}

/**
 * Parse JSONB filter rows from URL search params for a given prefix
 * (e.g. 'data' → reads every `data.<key>` param). Order is stable based on
 * URLSearchParams insertion order so the UI can re-render the same pair list.
 * Duplicate keys collapse to the last value — jsonFilterPairsToObject is
 * last-wins, so anything else would render rows/chips the @> query ignores.
 */
export function parseJsonFilterPairs (
  searchParams: URLSearchParams,
  prefix: 'data' | 'output'
): JsonFilterPair[] {
  const byKey = new Map<string, string>()
  const dotPrefix = `${prefix}.`
  for (const [paramKey, paramValue] of searchParams.entries()) {
    if (!paramKey.startsWith(dotPrefix)) continue
    const key = paramKey.slice(dotPrefix.length)
    if (!key) continue
    if (!byKey.has(key) && byKey.size >= MAX_JSON_FILTER_PAIRS) continue
    byKey.set(key, paramValue)
  }
  return [...byKey.entries()].map(([key, value]) => ({ key, value }))
}

/**
 * Convert key=value rows to the object passed to the server's @> filter.
 * Numeric and boolean strings are coerced so `value=1234` matches the wrapped
 * `{"value": 1234}` payload pg-boss stores for primitive job data.
 */
export function jsonFilterPairsToObject (pairs: JsonFilterPair[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const { key, value } of pairs) {
    if (!key) continue
    out[key] = coerceJsonScalar(value)
  }
  return out
}

function coerceJsonScalar (value: string): string | number | boolean {
  if (value === 'true') return true
  if (value === 'false') return false
  if (value !== '' && !isNaN(Number(value)) && /^-?\d+(\.\d+)?$/.test(value)) {
    return Number(value)
  }
  return value
}

// Valid warning types: those the pg-boss core writes to the warning table (WarningType in
// src/types.ts, less the startup warnings it only emits). The core does not publish the union as
// an exported type, so it is duplicated here.
export const WARNING_TYPES = [
  'slow_query',
  'queue_backlog',
  'queue_paused',
  'clock_skew',
  'listen_notify_unavailable',
  'invalid_schedule',
  'index_bloat',
  'xmin_horizon',
  'autovacuum_disabled',
  'monitor_backoff',
  'handler_overrun',
] as const

export type WarningTypeValue = (typeof WARNING_TYPES)[number]

/**
 * Validate a warning type filter value
 */
export function isValidWarningType (value: string | null): value is WarningTypeValue | null {
  if (value === null) return true
  return WARNING_TYPES.includes(value as WarningTypeValue)
}

// Badge variant mappings for warning types
export const WARNING_TYPE_VARIANTS: Record<WarningTypeValue, BadgeVariant> = {
  slow_query: 'warning',
  queue_backlog: 'error',
  queue_paused: 'warning',
  clock_skew: 'gray',
  listen_notify_unavailable: 'warning',
  invalid_schedule: 'error',
  index_bloat: 'warning',
  xmin_horizon: 'error',
  autovacuum_disabled: 'error',
  monitor_backoff: 'gray',
  handler_overrun: 'warning',
}

// Human-readable labels for warning types
export const WARNING_TYPE_LABELS: Record<WarningTypeValue, string> = {
  slow_query: 'Slow Query',
  queue_backlog: 'Queue Backlog',
  queue_paused: 'Queue Paused',
  clock_skew: 'Clock Skew',
  listen_notify_unavailable: 'Listen/Notify Unavailable',
  invalid_schedule: 'Invalid Schedule',
  index_bloat: 'Index Bloat',
  xmin_horizon: 'Xmin Horizon',
  autovacuum_disabled: 'Autovacuum Disabled',
  monitor_backoff: 'Monitor Backoff',
  handler_overrun: 'Handler Overrun',
}

// A warning type written by a newer pg-boss core than this dashboard knows about still has to
// render, so fall back to the raw type instead of an empty badge with an undefined variant.
export function warningTypeVariant (type: string): BadgeVariant {
  return WARNING_TYPE_VARIANTS[type as WarningTypeValue] ?? 'gray'
}

export function warningTypeLabel (type: string): string {
  return WARNING_TYPE_LABELS[type as WarningTypeValue] ?? type
}

// Filter options for warning types (for dropdowns)
export const WARNING_TYPE_OPTIONS: { value: WarningTypeValue | null; label: string }[] = [
  { value: null, label: 'All Types' },
  ...WARNING_TYPES.map((type) => ({
    value: type,
    label: WARNING_TYPE_LABELS[type],
  })),
]

// Valid background async migration (BAM) statuses. Mirrors the status values
// the pg-boss core writes to the bam table.
export const BAM_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'failed',
  'rejected',
] as const

export type BamStatusValue = (typeof BAM_STATUSES)[number]

/**
 * Validate a BAM status filter value
 */
export function isValidBamStatus (value: string | null): value is BamStatusValue | null {
  if (value === null) return true
  return BAM_STATUSES.includes(value as BamStatusValue)
}

// Badge variant mappings for BAM statuses
export const BAM_STATUS_VARIANTS: Record<BamStatusValue, BadgeVariant> = {
  pending: 'gray',
  in_progress: 'primary',
  completed: 'success',
  failed: 'error',
  rejected: 'error',
}

// Human-readable labels for BAM statuses
export const BAM_STATUS_LABELS: Record<BamStatusValue, string> = {
  pending: 'Pending',
  in_progress: 'In Progress',
  completed: 'Completed',
  failed: 'Failed',
  rejected: 'Rejected',
}

// Filter options for BAM statuses (for dropdowns)
export const BAM_STATUS_OPTIONS: { value: BamStatusValue | null; label: string }[] = [
  { value: null, label: 'All Statuses' },
  ...BAM_STATUSES.map((status) => ({
    value: status,
    label: BAM_STATUS_LABELS[status],
  })),
]

/**
 * Format warning data for display
 */
export function formatWarningData (data: unknown): string {
  if (!data) return '-'
  if (typeof data === 'string') return data
  try {
    const obj = data as Record<string, unknown>
    const parts: string[] = []

    if (obj.elapsed) parts.push(`${(obj.elapsed as number).toFixed(2)}s`)
    if (obj.name) parts.push(`queue: ${obj.name}`)
    if (obj.queuedCount) parts.push(`queued: ${obj.queuedCount}`)
    if (obj.seconds) parts.push(`skew: ${(obj.seconds as number).toFixed(1)}s`)
    if (obj.direction) parts.push(`(${obj.direction})`)

    return parts.length > 0 ? parts.join(', ') : JSON.stringify(data)
  } catch {
    return String(data)
  }
}
