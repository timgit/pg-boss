import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useFetcher } from 'react-router'
import { PauseQueueButton } from '~/components/pause-queue-button'

// A Pro build mounts its overlay at `~pro`. The empty overlay here keeps the test on the dashboard's own button.
vi.mock('~pro', () => ({ default: { nav: [], slots: {} } }))

// tests/setup.ts replaces useFetcher with a mock. `data` is what the last post returned.
function renderButton ({ paused, ready = 0, data }: { paused: boolean, ready?: number, data?: { error?: string } }) {
  const submit = vi.fn()
  vi.mocked(useFetcher).mockReturnValue({ state: 'idle', data, submit } as unknown as ReturnType<typeof useFetcher>)
  render(<PauseQueueButton name="payments" paused={paused} ready={ready} />)
  return submit
}

describe('the pause and resume buttons', () => {
  it('pause a running queue once the dialog is confirmed', async () => {
    const user = userEvent.setup()
    const submit = renderButton({ paused: false })

    await user.click(screen.getByRole('button', { name: 'Pause queue' }))
    expect(submit).not.toHaveBeenCalled()

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(/^Pause payments\?/)).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Pause queue' }))
    expect(submit).toHaveBeenCalledWith({ intent: 'pause' }, { method: 'post' })
  })

  it('resume a paused queue once the dialog that counts its ready jobs is confirmed', async () => {
    const user = userEvent.setup()
    const submit = renderButton({ paused: true, ready: 1240 })

    expect(screen.queryByRole('button', { name: 'Pause queue' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Resume queue' }))
    expect(submit).not.toHaveBeenCalled()

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Resume payments? Workers will start picking up jobs again. 1,240 jobs are ready to run.')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Resume queue' }))
    expect(submit).toHaveBeenCalledWith({ intent: 'resume' }, { method: 'post' })
  })

  it('leave the count out of the resume dialog when no job is ready', async () => {
    const user = userEvent.setup()
    renderButton({ paused: true })

    await user.click(screen.getByRole('button', { name: 'Resume queue' }))
    expect(within(screen.getByRole('dialog')).getByText('Resume payments? Workers will start picking up jobs again.')).toBeInTheDocument()
  })

  it('say why the last change was refused', () => {
    renderButton({ paused: false, data: { error: 'Failed to pause the queue: Queue payments does not exist' } })

    expect(screen.getByRole('status')).toHaveTextContent('Queue payments does not exist')
  })
})
