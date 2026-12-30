import {
  getQueue,
  getJobs,
  getJobCountFromQueue,
  getQueueStatsCollectionStatus,
  isDeadLetterQueue,
  getSubscriptionEventCount,
  getQueueStatsHistory,
} from './queries.server'
import { PREVIEW_SECONDS } from './queue-metrics'
import { isValidJobState, DEFAULT_STATE_FILTER } from './utils'
import { DEFAULT_QUEUE_JOB_COLUMNS, defaultJobColumnsFor } from './job-columns'
import { PAGE_SIZE } from './pagination'

/**
 * What a queue's page shows: the queue, its newest jobs in one state, and what its header and banners need.
 * Apart from the route so an overlay that replaces the page can load it too. Throws a 404 response
 * when there is no such queue.
 */
export async function loadQueuePage (dbUrl: string, schema: string, name: string, request: Request) {
  const url = new URL(request.url)
  const stateParam = url.searchParams.get('state')

  // Default to 'pending' filter to avoid showing completed/failed jobs in large queues
  // Users can explicitly select 'all' to see all jobs
  const stateFilter = stateParam !== null && isValidJobState(stateParam)
    ? stateParam
    : DEFAULT_STATE_FILTER
  // A preview, not a list: the Jobs page, filtered to this queue, pages and picks columns.
  const jobColumns = defaultJobColumnsFor(stateFilter, DEFAULT_QUEUE_JOB_COLUMNS)

  const queue = await getQueue(dbUrl, schema, name)

  if (!queue) {
    throw new Response('Queue not found', { status: 404 })
  }

  // The Ready sparkline comes from the always-on queue.ready_history column (loaded with `queue`).
  // collection drives the banner that points at the interactive metrics chart (needs persistQueueStats).
  const [jobs, collection, isDeadLetter, subscribedEvents] = await Promise.all([
    getJobs(dbUrl, schema, name, { state: stateFilter, limit: PAGE_SIZE, jobColumns }),
    getQueueStatsCollectionStatus(dbUrl, schema),
    isDeadLetterQueue(dbUrl, schema, name),
    getSubscriptionEventCount(dbUrl, schema, name),
  ])

  // Use cached count from queue table instead of COUNT(*) query
  // Returns null if count not available for this filter
  const totalCount = getJobCountFromQueue(queue, stateFilter)

  return {
    queue,
    jobs: jobs.rows,
    totalCount,
    stateFilter,
    jobColumns,
    statsAvailable: collection.available,
    isDeadLetter,
    subscribedEvents,
  }
}

export type QueuePageData = Awaited<ReturnType<typeof loadQueuePage>>

/**
 * The queue page's backlog chart: the queue's stats over the last hour, a point a minute as the
 * monitor records them, and the hour's end in unix seconds. Apart from `loadQueuePage` so an
 * overlay that draws its own charts reads it only where it draws it.
 */
export async function loadBacklog (dbUrl: string, schema: string, name: string) {
  const until = Math.floor(Date.now() / 1000)
  const history = await getQueueStatsHistory(dbUrl, schema, name, {
    from: new Date((until - PREVIEW_SECONDS) * 1000),
    aggregate: 'max',
    maxDataPoints: PREVIEW_SECONDS / 60,
  })
  return { history, until }
}
