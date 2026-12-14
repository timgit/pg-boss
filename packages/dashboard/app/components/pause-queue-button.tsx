import { useFetcher } from 'react-router'
import { Pause, Play } from 'lucide-react'
import { ConfirmDialog } from '~/components/ui/confirm-dialog'
import { useReadOnly } from '~/components/send-job-button'
import { formatFull } from '~/lib/format'

const PAUSE = { intent: 'pause', label: 'Pause queue', variant: 'warning', Icon: Pause } as const
const RESUME = { intent: 'resume', label: 'Resume queue', variant: 'success', Icon: Play } as const

function confirmText (name: string, paused: boolean, ready: number): string {
  if (!paused) {
    return `Pause ${name}? Workers will stop picking up new jobs, while active ones will finish running.`
  }

  const resume = `Resume ${name}? Workers will start picking up jobs again.`
  if (ready === 0) return resume

  const jobsAre = ready === 1 ? 'job is' : 'jobs are'
  return `${resume} ${formatFull(ready)} ${jobsAre} ready to run.`
}

/**
 * Pauses a running queue or resumes a paused one, each after a confirmation.
 * Posts to the queue page's own action. Nothing in read-only mode.
 */
export function PauseQueueButton ({ name, paused, ready }: { name: string, paused: boolean, ready: number }) {
  const fetcher = useFetcher<{ error?: string }>()
  const busy = fetcher.state !== 'idle'

  if (useReadOnly()) return null

  const { intent, label, variant, Icon } = paused ? RESUME : PAUSE

  return (
    <>
      {fetcher.data?.error && (
        <span role="status" className="max-w-xs text-xs text-[var(--state-failed-fg)]">{fetcher.data.error}</span>
      )}
      <ConfirmDialog
        title={label}
        description={confirmText(name, paused, ready)}
        confirmLabel={label}
        confirmVariant={variant}
        triggerVariant={variant}
        triggerSize="md"
        trigger={<span className="inline-flex items-center gap-1.5"><Icon className="h-4 w-4" aria-hidden="true" />{label}</span>}
        onConfirm={() => fetcher.submit({ intent }, { method: 'post' })}
        disabled={busy}
      />
    </>
  )
}
