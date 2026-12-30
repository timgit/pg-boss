import { useEffect, useState, type ReactNode } from 'react'
import { useFetcher } from 'react-router'
import { ChevronDown, Pause, Play } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { ConfirmDialog } from '~/components/ui/confirm-dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '~/components/ui/dropdown-menu'
import { formatFull } from '~/lib/format'
import { formatTimeAgo } from '~/lib/utils'

/** The queue to pause or resume, and where to post the change. */
export interface PauseTarget {
  name: string
  paused: boolean
  /** The queue's ready jobs, counted in the resume dialog. */
  ready: number
  /** The route that takes `intent=pause` or `intent=resume`. Defaults to the page's own. */
  action?: string
}

function readyText (ready: number): string {
  return `${formatFull(ready)} ${ready === 1 ? 'job is' : 'jobs are'} ready.`
}

function confirmText (name: string, paused: boolean, ready: number): string {
  if (!paused) return `Workers stop fetching jobs from ${name} until it resumes. Active jobs finish.`
  const resume = `Workers fetch jobs from ${name} again.`
  return ready > 0 ? `${resume} ${readyText(ready)}` : resume
}

/**
 * Pause queue for a running queue, Resume queue for a paused one. `open()` shows a dialog that asks
 * first, then posts the change. The dialog stays open with the reason when the change is refused.
 */
export function usePauseQueue ({ name, paused, ready, action }: PauseTarget) {
  const fetcher = useFetcher<{ ok?: true, error?: string }>()
  const [open, setOpen] = useState(false)
  // The state the dialog was opened on. The page reloads before the post settles, and the dialog
  // keeps asking what it asked.
  const [asked, setAsked] = useState(paused)
  const [error, setError] = useState<string>()
  const busy = fetcher.state !== 'idle'

  useEffect(() => {
    if (fetcher.state !== 'idle' || !fetcher.data) return
    if (fetcher.data.error) {
      setError(fetcher.data.error)
    } else {
      setOpen(false)
    }
  }, [fetcher.state, fetcher.data])

  const title = asked ? 'Resume queue' : 'Pause queue'
  const busyLabel = asked ? 'Resuming…' : 'Pausing…'

  return {
    label: paused ? 'Resume queue' : 'Pause queue',
    Icon: paused ? Play : Pause,
    open: () => {
      setAsked(paused)
      setError(undefined)
      setOpen(true)
    },
    dialog: (
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={title}
        description={confirmText(name, asked, ready)}
        confirmLabel={busy ? busyLabel : title}
        busy={busy}
        error={error}
        onConfirm={() => fetcher.submit({ intent: asked ? 'resume' : 'pause' }, action ? { method: 'post', action } : { method: 'post' })}
      />
    ),
  }
}

/** The Actions button in a queue page's header. `children` are the menu's items. */
export function QueueActionsMenu ({ children }: { children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="md" />}>
        Actions
        <ChevronDown className="ml-1.5 h-4 w-4" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[12rem]">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Resume queue as a button, which asks first. */
export function ResumeQueueButton ({ name, ready, action }: Omit<PauseTarget, 'paused'>) {
  const resume = usePauseQueue({ name, paused: true, ready, action })
  return (
    <>
      <Button variant="outline" size="sm" className="shrink-0" onClick={resume.open}>
        <Play className="mr-1.5 h-4 w-4" aria-hidden="true" />
        Resume queue
      </Button>
      {resume.dialog}
    </>
  )
}

/** Under a paused queue's header: since when, what pausing means, how many jobs are ready, and `action`. */
export function PausedNotice ({ name, pausedOn, ready, action }: { name: string, pausedOn: Date | string | null | undefined, ready: number, action?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-current/30 bg-[var(--state-retry-bg)] px-4 py-3 text-sm text-[var(--state-retry-fg)]">
      <p className="flex min-w-0 items-start gap-2.5">
        <Pause className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          <b className="font-semibold">{pausedOn ? `Paused ${formatTimeAgo(new Date(pausedOn))}.` : 'Paused.'}</b>
          {` Workers take no jobs from ${name} until it resumes.`}
          {ready > 0 && ` ${readyText(ready)}`}
        </span>
      </p>
      {action}
    </div>
  )
}
