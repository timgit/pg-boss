import type { RouterContextProvider } from 'react-router'
import { schemaContext } from '~/lib/schema-context'
import { loadQueuePage, type QueuePageData } from '~/lib/queue-page.server'
import { runQueueAction } from '~/lib/pause-queue.server'
import { QueuePage } from '~/components/queue-page'
import { ErrorCard } from '~/components/error-card'
import type { TitleHandle } from '~/lib/page-title'

/** The browser tab's name for this page. */
export const handle: TitleHandle = { title: ({ params }) => (params.name ? `Queue: ${params.name}` : null) }

// Typed by hand. A Pro build replaces this route with its own, and React Router then generates no
// `./+types/queues.$name` for it. The build still typechecks this file.
type RouteArgs = { params: { name?: string }, request: Request, context: Readonly<RouterContextProvider> }

export async function loader ({ params, request, context }: RouteArgs) {
  const { connection } = context.get(schemaContext)
  return loadQueuePage(connection.url, connection.schema, params.name ?? '', request)
}

// Pause or resume the queue. Read-only mode refuses the post before it gets here.
export async function action ({ params, request, context }: RouteArgs) {
  const { connection } = context.get(schemaContext)
  const intent = (await request.formData()).get('intent')

  if (intent !== 'pause' && intent !== 'resume') return { error: 'Unknown action' }

  return runQueueAction(connection.url, connection.schema, params.name ?? '', intent)
}

export function ErrorBoundary ({ error }: { error: unknown }) {
  return (
    <ErrorCard
      title="Error loading queue"
      error={error}
      backTo={{ href: '/queues', label: 'Back to Queues' }}
    />
  )
}

export default function QueueDetail ({ loaderData }: { loaderData: QueuePageData }) {
  return <QueuePage data={loaderData} />
}
