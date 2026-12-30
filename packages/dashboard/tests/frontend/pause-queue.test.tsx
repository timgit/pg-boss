import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useFetcher } from 'react-router'
import { PausedNotice, ResumeQueueButton, usePauseQueue, type PauseTarget } from '~/components/pause-queue'

// A Pro build mounts its overlay at `~pro`. The empty overlay here keeps the test on the dashboard's own controls.
vi.mock('~pro', () => ({ default: { nav: [], slots: {} } }))

// tests/setup.ts replaces useFetcher with a mock. `data` is what the last post returned.
function mockFetcher ({ state = 'idle', data }: { state?: string, data?: { ok?: true, error?: string } } = {}) {
  const submit = vi.fn()
  vi.mocked(useFetcher).mockReturnValue({ state, data, submit } as unknown as ReturnType<typeof useFetcher>)
  return submit
}

// What a menu item does with the hook: a button that opens the dialog, and the dialog beside it.
function Opener (target: PauseTarget) {
  const pause = usePauseQueue(target)
  return (
    <>
      <button type="button" onClick={pause.open}>{pause.label}</button>
      {pause.dialog}
    </>
  )
}

describe('usePauseQueue', () => {
  it('pauses a running queue once the dialog is confirmed', async () => {
    const user = userEvent.setup()
    const submit = mockFetcher()
    render(<Opener name="payments" paused={false} ready={0} />)

    await user.click(screen.getByRole('button', { name: 'Pause queue' }))
    expect(submit).not.toHaveBeenCalled()

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Workers stop fetching jobs from payments until it resumes. Active jobs finish.')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Pause queue' }))
    expect(submit).toHaveBeenCalledWith({ intent: 'pause' }, { method: 'post' })
  })

  it('resumes a paused queue once the dialog that counts its ready jobs is confirmed', async () => {
    const user = userEvent.setup()
    const submit = mockFetcher()
    render(<Opener name="payments" paused ready={1240} />)

    await user.click(screen.getByRole('button', { name: 'Resume queue' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Workers fetch jobs from payments again. 1,240 jobs are ready.')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Resume queue' }))
    expect(submit).toHaveBeenCalledWith({ intent: 'resume' }, { method: 'post' })
  })

  it('leaves the count out of the resume dialog when no job is ready', async () => {
    const user = userEvent.setup()
    mockFetcher()
    render(<Opener name="payments" paused ready={0} />)

    await user.click(screen.getByRole('button', { name: 'Resume queue' }))
    expect(within(screen.getByRole('dialog')).getByText('Workers fetch jobs from payments again.')).toBeInTheDocument()
  })

  it("posts to the overlay's route when it names one", async () => {
    const user = userEvent.setup()
    const submit = mockFetcher()
    render(<Opener name="payments" paused={false} ready={0} action="/pro/queues/payments/pause" />)

    await user.click(screen.getByRole('button', { name: 'Pause queue' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Pause queue' }))
    expect(submit).toHaveBeenCalledWith({ intent: 'pause' }, { method: 'post', action: '/pro/queues/payments/pause' })
  })

  it('keeps the dialog open with the reason when the change is refused', async () => {
    const user = userEvent.setup()
    mockFetcher()
    const { rerender } = render(<Opener name="payments" paused={false} ready={0} />)
    await user.click(screen.getByRole('button', { name: 'Pause queue' }))

    mockFetcher({ data: { error: 'Failed to pause the queue: Queue payments does not exist' } })
    rerender(<Opener name="payments" paused={false} ready={0} />)

    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('Queue payments does not exist')
  })

  it('closes the dialog once the change is made', async () => {
    const user = userEvent.setup()
    mockFetcher()
    const { rerender } = render(<Opener name="payments" paused={false} ready={0} />)
    await user.click(screen.getByRole('button', { name: 'Pause queue' }))

    mockFetcher({ data: { ok: true } })
    rerender(<Opener name="payments" paused ready={0} />)

    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('says Pausing… and takes no second confirm while the change runs', async () => {
    const user = userEvent.setup()
    mockFetcher()
    const { rerender } = render(<Opener name="payments" paused={false} ready={0} />)
    await user.click(screen.getByRole('button', { name: 'Pause queue' }))

    mockFetcher({ state: 'submitting' })
    rerender(<Opener name="payments" paused={false} ready={0} />)

    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Pausing…' })).toBeDisabled()
  })
})

describe('ResumeQueueButton', () => {
  it('asks before it resumes', async () => {
    const user = userEvent.setup()
    const submit = mockFetcher()
    render(<ResumeQueueButton name="payments" ready={3} />)

    await user.click(screen.getByRole('button', { name: 'Resume queue' }))
    expect(submit).not.toHaveBeenCalled()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Resume queue' }))
    expect(submit).toHaveBeenCalledWith({ intent: 'resume' }, { method: 'post' })
  })
})

describe('PausedNotice', () => {
  it('says since when, what pausing means and how many jobs are ready', () => {
    render(<PausedNotice name="payments" pausedOn={new Date(Date.now() - 3 * 3600_000)} ready={80} />)
    expect(screen.getByText(/Workers take no jobs/).textContent).toBe('Paused 3h ago. Workers take no jobs from payments until it resumes. 80 jobs are ready.')
  })

  it('leaves the count out when no job is ready', () => {
    render(<PausedNotice name="payments" pausedOn={null} ready={0} />)
    expect(screen.getByText(/Workers take no jobs/).textContent).toBe('Paused. Workers take no jobs from payments until it resumes.')
  })
})
