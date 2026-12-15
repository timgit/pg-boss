import type { QueueStatsPoint } from './types'

/** Each point's queued count split by why the jobs wait, one array per series, in point order. */
export interface WaitingBreakdown {
  ready: number[]
  blocked: number[]
  deferred: number[]
  queued: number[]
}

/**
 * Splits each point's Queued into Ready, Blocked by a flow parent and Deferred. Blocked is what
 * Queued leaves after Ready and Deferred, never below zero.
 */
export function waitingBreakdown (points: QueueStatsPoint[]): WaitingBreakdown {
  const out: WaitingBreakdown = { ready: [], blocked: [], deferred: [], queued: [] }
  for (const p of points) {
    out.ready.push(p.readyCount)
    out.deferred.push(p.deferredCount)
    out.queued.push(p.queuedCount)
    // Each count is aggregated over its bucket on its own, so with max or min the three need not
    // come from the same pass and can add up to more than Queued.
    out.blocked.push(Math.max(0, p.queuedCount - p.readyCount - p.deferredCount))
  }
  return out
}

/** The span of the queue page's backlog chart, in seconds. */
export const PREVIEW_SECONDS = 3600

/** The metrics page's ranges. `custom` switches its controls to explicit from and to inputs. */
export const METRICS_RANGES = [
  { value: '1h', label: 'Last 1 hour', seconds: 3600 },
  { value: '6h', label: 'Last 6 hours', seconds: 6 * 3600 },
  { value: '24h', label: 'Last 24 hours', seconds: 24 * 3600 },
  { value: '7d', label: 'Last 7 days', seconds: 7 * 86400 },
  { value: '30d', label: 'Last 30 days', seconds: 30 * 86400 },
  { value: 'custom', label: 'Custom range', seconds: 0 },
] as const

export type MetricsRange = (typeof METRICS_RANGES)[number]['value']

export const DEFAULT_METRICS_RANGE: MetricsRange = '24h'
