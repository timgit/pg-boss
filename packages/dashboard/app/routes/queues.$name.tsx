import type { RouterContextProvider } from 'react-router'
import { schemaContext } from '~/lib/schema-context'
import { loadBacklog, loadQueuePage } from '~/lib/queue-page.server'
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
  const name = params.name ?? ''
  const [page, backlog] = await Promise.all([
    loadQueuePage(connection.url, connection.schema, name, request),
    loadBacklog(connection.url, connection.schema, name),
  ])
  return { ...page, backlog }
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

export default function QueueDetail ({ loaderData }: { loaderData: Awaited<ReturnType<typeof loader>> }) {
  return <QueuePage data={loaderData} backlog={loaderData.backlog} />
}
