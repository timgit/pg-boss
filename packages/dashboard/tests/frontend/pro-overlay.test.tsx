import { describe, it, expect, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import type { QueuePageData } from '~/lib/queue-page.server'

// The `~pro` alias is decided once at config load and cannot vary per test, so
// every case here pins the overlay it means to exercise rather than relying on
// what the alias happens to resolve to. That matters in both directions: an
// ordinary build resolves it to the stub, but this suite is also run with a Pro
// overlay mounted (see pgboss-pro's `npm run build -- --test`), where an
// unmocked `~pro` is a real overlay with real nav entries and slots.
function mockOverlay (overlay: unknown) {
  vi.doMock('~pro', () => ({ default: overlay, overlay }))
  vi.resetModules()
}

/** What `~pro` resolves to in a build with no overlay. */
const NO_OVERLAY = { nav: [], slots: {} }

function DemoIcon ({ className }: { className?: string }) {
  return <svg className={className} data-testid="demo-icon" />
}

function DemoFooter () {
  return <div data-testid="pro-footer">overlay footer</div>
}

function DemoTrail () {
  return <nav data-testid="pro-trail">overlay trail</nav>
}

function DemoAccount () {
  return <button type="button" data-testid="pro-account">overlay account</button>
}

function DemoQueueActions ({ queue }: { queue: { name: string, isDeadLetter: boolean } }) {
  return <span data-testid="pro-queue-actions">{queue.name}{queue.isDeadLetter ? ' (dead letter)' : ''}</span>
}

function DemoJobActions ({ job }: { job: { id: string, name: string, state: string } }) {
  return <span data-testid="pro-job-actions">{job.name}/{job.id} {job.state}</span>
}

async function renderSidebar () {
  // Import the providers from the same module graph as the sidebar: after
  // `vi.resetModules()` a statically imported provider would carry a different
  // React context than the freshly imported consumer.
  const { AppSidebar } = await import('~/components/sidebar')
  const { ThemeProvider } = await import('~/components/theme-provider')
  const { SidebarProvider } = await import('~/components/ui/sidebar')

  return render(
    <MemoryRouter initialEntries={['/']}>
      <ThemeProvider>
        <SidebarProvider>
          <AppSidebar />
        </SidebarProvider>
      </ThemeProvider>
    </MemoryRouter>
  )
}

describe('pro overlay', () => {
  afterEach(() => {
    vi.doUnmock('~pro')
    vi.resetModules()
    vi.restoreAllMocks()
  })

  describe('with no overlay', () => {
    it('renders nothing for a slot', async () => {
      mockOverlay(NO_OVERLAY)

      const { ProSlot } = await import('~/components/pro-slot')
      const { container } = render(<ProSlot name="sidebarFooter" />)

      expect(container).toBeEmptyDOMElement()
    })

    it('fills no slot, leaving the dashboard to draw its own write controls', async () => {
      mockOverlay(NO_OVERLAY)

      const { hasProSlot } = await import('~/components/pro-slot')

      for (const name of ['pageActions', 'queueActions', 'jobActions', 'jobRowActions', 'scheduleActions', 'subscriptionActions', 'subscriptionRowActions'] as const) {
        expect(hasProSlot(name)).toBe(false)
      }
    })

    it('leaves the dashboard\'s navigation untouched', async () => {
      mockOverlay(NO_OVERLAY)

      await renderSidebar()

      expect(screen.getByText('Overview')).toBeInTheDocument()
      expect(screen.getByText('Warnings')).toBeInTheDocument()
      expect(screen.queryByText('Demo')).not.toBeInTheDocument()
      expect(screen.queryByTestId('pro-footer')).not.toBeInTheDocument()
    })
  })

  describe('navigation', () => {
    it('sets the overlay pages apart, under its heading', async () => {
      mockOverlay({ nav: [{ name: 'Demo', href: '/pro-demo', icon: () => null }], navLabel: 'Pro', slots: {} })

      await renderSidebar()

      const group = screen.getByRole('group', { name: 'Pro' })
      expect(group).toHaveTextContent(/^ProDemo$/)
      expect(screen.getByRole('link', { name: 'Warnings' }).closest('[role="group"]')).toBeNull()
    })
  })

  describe('with an overlay', () => {
    it('renders a slot the overlay fills', async () => {
      mockOverlay({ nav: [], slots: { sidebarFooter: DemoFooter } })

      const { ProSlot } = await import('~/components/pro-slot')
      render(<ProSlot name="sidebarFooter" />)

      expect(screen.getByTestId('pro-footer')).toBeInTheDocument()
    })

    it('renders the topbar slot the overlay fills', async () => {
      mockOverlay({ nav: [], slots: { topbarStart: DemoTrail } })

      const { ProSlot } = await import('~/components/pro-slot')
      render(<ProSlot name="topbarStart" />)

      expect(screen.getByTestId('pro-trail')).toBeInTheDocument()
    })

    // Every slot is independent: an overlay that fills one and not the other
    // gets exactly what it asked for, which is what lets a slot be added to
    // this contract without touching an overlay already shipped against it.
    it('renders nothing for the topbar slot when only the footer is filled', async () => {
      mockOverlay({ nav: [], slots: { sidebarFooter: DemoFooter } })

      const { ProSlot } = await import('~/components/pro-slot')
      const { container } = render(<ProSlot name="topbarStart" />)

      expect(container).toBeEmptyDOMElement()
    })

    it('renders the topbar end slot the overlay fills', async () => {
      mockOverlay({ nav: [], slots: { topbarEnd: DemoAccount } })

      const { ProSlot } = await import('~/components/pro-slot')
      render(<ProSlot name="topbarEnd" />)

      expect(screen.getByTestId('pro-account')).toBeInTheDocument()
    })

    it('renders the schema menu slot the overlay fills', async () => {
      mockOverlay({ nav: [], slots: { schemaMenuEnd: DemoTrail } })

      const { ProSlot } = await import('~/components/pro-slot')
      render(<ProSlot name="schemaMenuEnd" />)

      expect(screen.getByTestId('pro-trail')).toBeInTheDocument()
    })

    it('renders nothing for the topbar end slot when only the start is filled', async () => {
      mockOverlay({ nav: [], slots: { topbarStart: DemoTrail } })

      const { ProSlot } = await import('~/components/pro-slot')
      const { container } = render(<ProSlot name="topbarEnd" />)

      expect(container).toBeEmptyDOMElement()
    })

    // The one slot with props: the queue page says which queue it is showing,
    // so the overlay can decide what to offer without asking the server.
    it('hands the queue actions slot the queue on screen', async () => {
      mockOverlay({ nav: [], slots: { queueActions: DemoQueueActions } })

      const { ProSlot } = await import('~/components/pro-slot')
      render(<ProSlot name="queueActions" queue={{ name: 'email-dlq', isDeadLetter: true, paused: false, readyCount: 0 }} />)

      expect(screen.getByTestId('pro-queue-actions')).toHaveTextContent('email-dlq (dead letter)')
    })

    it('renders nothing for the queue actions slot when the overlay does not fill it', async () => {
      mockOverlay({ nav: [], slots: { topbarEnd: DemoAccount } })

      const { ProSlot } = await import('~/components/pro-slot')
      const { container } = render(<ProSlot name="queueActions" queue={{ name: 'email', isDeadLetter: false, paused: false, readyCount: 0 }} />)

      expect(container).toBeEmptyDOMElement()
    })

    it('puts the queue actions slot in place of the Actions menu and Send job', async () => {
      mockOverlay({ nav: [], slots: { queueActions: DemoQueueActions } })

      const { QueuePageHeader } = await import('~/components/queue-page')
      const data = { queue: { name: 'email-dlq', paused: false, readyCount: 0 }, isDeadLetter: true } as unknown as QueuePageData
      render(<MemoryRouter><QueuePageHeader data={data} /></MemoryRouter>)

      const actions = screen.getByTestId('pro-queue-actions').parentElement!
      expect([...actions.children].map((el) => el.textContent)).toEqual(['email-dlq (dead letter)'])
      expect(screen.queryByRole('button', { name: 'Actions' })).toBeNull()
    })

    it("puts the overlay's Resume queue in the paused strip, and no button of the dashboard's", async () => {
      mockOverlay({ nav: [], slots: { queueActions: DemoQueueActions } })

      const { QueuePageHeader } = await import('~/components/queue-page')
      const data = { queue: { name: 'email', paused: true, readyCount: 4 }, isDeadLetter: false } as unknown as QueuePageData
      const { unmount } = render(<MemoryRouter><QueuePageHeader data={data} /></MemoryRouter>)
      expect(screen.getByText(/Workers take no jobs from email/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Resume queue' })).toBeNull()
      unmount()

      render(<MemoryRouter><QueuePageHeader data={data} extensions={{ resume: <button type="button">Pro resume</button> }} /></MemoryRouter>)
      expect(screen.getByRole('button', { name: 'Pro resume' })).toBeInTheDocument()
    })

    // Under Pro every write control arrives through a slot, in place of the dashboard's own.
    it('hands the job action slots the job, its queue and its state', async () => {
      mockOverlay({ nav: [], slots: { jobActions: DemoJobActions, jobRowActions: DemoJobActions } })

      const { ProSlot } = await import('~/components/pro-slot')
      render(<ProSlot name="jobRowActions" job={{ id: 'j1', name: 'emails', state: 'failed' }} />)

      expect(screen.getByTestId('pro-job-actions')).toHaveTextContent('emails/j1 failed')
    })

    it('says which slots an overlay fills, so a page can leave out a column it would leave empty', async () => {
      mockOverlay({ nav: [], slots: { jobActions: DemoJobActions } })

      const { hasProSlot } = await import('~/components/pro-slot')

      expect(hasProSlot('jobActions')).toBe(true)
      expect(hasProSlot('jobRowActions')).toBe(false)
    })

    it('renders nothing for a slot the overlay leaves empty', async () => {
      mockOverlay({ nav: [], slots: {} })

      const { ProSlot } = await import('~/components/pro-slot')
      const { container } = render(<ProSlot name="sidebarFooter" />)

      expect(container).toBeEmptyDOMElement()
    })

    it('appends overlay entries after the dashboard\'s navigation', async () => {
      mockOverlay({
        nav: [{ name: 'Demo', href: '/pro-demo', icon: DemoIcon }],
        slots: { sidebarFooter: DemoFooter },
      })

      await renderSidebar()

      const links = screen.getAllByRole('link').map((link) => link.textContent)
      expect(links).toContain('Overview')
      expect(links[links.length - 1]).toBe('Demo')

      expect(screen.getByRole('link', { name: 'Demo' })).toHaveAttribute('href', '/pro-demo')
      expect(screen.getByTestId('pro-footer')).toBeInTheDocument()
    })
  })

})
