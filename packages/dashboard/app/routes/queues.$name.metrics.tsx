import type { RouterContextProvider } from 'react-router'
import { schemaContext } from '~/lib/schema-context'
import { loadQueueMetrics } from '~/lib/queue-metrics.server'
import { QueueMetricsPage } from '~/components/queue-metrics-page'
import type { TitleHandle } from '~/lib/page-title'

/** The browser tab's name for this page. */
export const handle: TitleHandle = { title: ({ params }) => (params.name ? `${params.name}: counts over time` : null) }

// Typed by hand rather than from `./+types/queues.$name.metrics`: a Pro build replaces this route
// with its own, React Router then generates no types for it, and the build still typechecks this file.
export async function loader ({ params, request, context }: { params: { name?: string }, request: Request, context: Readonly<RouterContextProvider> }) {
  const { connection } = context.get(schemaContext)
  return loadQueueMetrics(connection.url, connection.schema, params.name ?? '', request)
}

export default function QueueMetrics ({ loaderData }: { loaderData: Awaited<ReturnType<typeof loader>> }) {
  return <QueueMetricsPage data={loaderData} />
}
