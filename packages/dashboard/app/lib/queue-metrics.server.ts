import { getQueue, getQueueStatsCollectionStatus, getQueueStatsHistory, resolveAggregate } from './queries.server'
import { DEFAULT_METRICS_RANGE, METRICS_RANGES, type MetricsRange } from './queue-metrics'

const MIN_DATA_POINTS = 2
const MAX_DATA_POINTS = 4000
const DEFAULT_WIDTH = 800

/**
 * What a queue's metrics page shows: its stats over the range in the URL, downsampled to about a
 * point a pixel of the `w` it was drawn at. Apart from the route so an overlay that replaces the
 * page can load it too.
 */
export async function loadQueueMetrics (dbUrl: string, schema: string, name: string, request: Request) {
  const sp = new URL(request.url).searchParams

  const rangeParam = sp.get('range')
  const range: MetricsRange = METRICS_RANGES.some((r) => r.value === rangeParam)
    ? (rangeParam as MetricsRange)
    : DEFAULT_METRICS_RANGE

  const aggregate = resolveAggregate(sp.get('agg'))

  const widthParam = Number(sp.get('w'))
  const width = Number.isFinite(widthParam) && widthParam > 0 ? Math.round(widthParam) : DEFAULT_WIDTH
  const maxDataPoints = Math.min(Math.max(width, MIN_DATA_POINTS), MAX_DATA_POINTS)

  const now = Date.now()
  let from: Date | null = null
  let to: Date | null = null
  if (range === 'custom') {
    const fromMs = Date.parse(sp.get('from') ?? '')
    const toMs = Date.parse(sp.get('to') ?? '')
    from = Number.isFinite(fromMs) ? new Date(fromMs) : null
    to = Number.isFinite(toMs) ? new Date(toMs) : null
  } else {
    const seconds = METRICS_RANGES.find((r) => r.value === range)!.seconds
    from = new Date(now - seconds * 1000)
  }

  const [history, collection, queue] = await Promise.all([
    getQueueStatsHistory(dbUrl, schema, name, { from, to, aggregate, maxDataPoints }),
    getQueueStatsCollectionStatus(dbUrl, schema),
    getQueue(dbUrl, schema, name),
  ])

  // The charts' x extent in unix seconds, so an hour with no stats still reads as an hour. Null for a
  // custom range with no start, which charts what there is.
  const seconds = (d: Date) => Math.floor(d.getTime() / 1000)
  const span: [number, number] | null = from ? [seconds(from), seconds(to ?? new Date(now))] : null

  return {
    name,
    paused: queue?.paused ?? false,
    history,
    statsAvailable: collection.available,
    range,
    aggregate,
    showTotal: sp.get('total') === '1',
    from: from ? from.toISOString() : null,
    to: to ? to.toISOString() : null,
    span,
  }
}

export type QueueMetricsData = Awaited<ReturnType<typeof loadQueueMetrics>>
