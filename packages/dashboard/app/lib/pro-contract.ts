import type { ComponentType } from 'react'
import type { Hono } from 'hono'
import type { Context } from 'hono'
import type { RouterContextProvider } from 'react-router'
import type { TitleMatch } from '~/lib/page-title'
import type { SchemaConfig } from '~/lib/config.server'

/**
 * The contract between this package and an optional Pro overlay.
 *
 * Types only — there is never an implementation here, so the stub in
 * `pro-stub.ts` and any overlay typecheck against one source.
 *
 * The overlay has two halves, resolved by different mechanisms because React
 * Router's config loader runs outside the Vite module graph:
 *
 * - **Config-time** (`app/pro/routes.ts`) — route definitions, resolved by
 *   relative path in `pro-routes.ts`.
 * - **Runtime** (`app/pro/index.tsx`) — the React half below, resolved through
 *   the `~pro` alias like any other module.
 * - **Server** (`ProServerOverlay`) — the Hono half, resolved through the
 *   `~pro-server` alias and exported from `app/entry.server.tsx`, so the servers
 *   read it from the React Router build. A separate alias because `~pro` reaches
 *   React and the client bundle, and this half must reach neither.
 */

export interface ProNavItem {
  name: string
  href: string
  icon: ComponentType<{ className?: string }>
  /** Pages drawn under this one, in a group that opens and closes and opens by itself on any of their pages. */
  children?: Array<{ name: string, href: string }>
}

/** What the queue page tells the slot in its header about the queue on screen. */
export interface QueueSlotProps {
  queue: {
    name: string
    /** At least one queue names this one as its `deadLetter`. */
    isDeadLetter: boolean
    /** `pauseQueue()` holds the queue. */
    paused: boolean
    /** The queue's ready jobs, from its cached counts. */
    readyCount: number
  }
}

/** The pages whose header carries a `pageActions` slot. */
export type ActionPage = 'overview' | 'jobs' | 'queues' | 'schedules' | 'subscriptions'

/** What a page header tells `pageActions` about where it is. */
export interface PageSlotProps {
  page: ActionPage
}

/** One job, as the job page and each row of the queue page know it. */
export interface JobSlotProps {
  job: {
    id: string
    /** The queue the job is in. */
    name: string
    state: string
  }
}

/** One schedule, as its page knows it. */
export interface ScheduleSlotProps {
  schedule: {
    name: string
    /** Null for the queue's default schedule. */
    key: string | null
  }
}

/** The event on screen, as its subscription page knows it. */
export interface SubscriptionSlotProps {
  subscription: { event: string }
}

/** One queue subscribed to an event, as a row of the event's page knows it. */
export interface SubscriptionQueueSlotProps {
  subscription: {
    event: string
    /** The subscribed queue. */
    queue: string
  }
}

/**
 * Named regions of the dashboard's UI an overlay may render into.
 *
 * Under Pro, every button that sends, retries, pauses, creates or deletes
 * something is the overlay's, drawn into one of these.
 */
export interface ProSlots {
  /** In the sidebar footer, above the sidebar toggle. */
  sidebarFooter?: ComponentType

  /**
   * In the topbar, after the schema switcher. A route whose `handle` has
   * `schema: false` (`ScopeHandle`) is about no one schema and shows no
   * switcher, so this slot starts the row there.
   */
  topbarStart?: ComponentType

  /**
   * At the end of the schema switcher's menu, for actions on the list itself, such as adding a
   * schema. Its component renders menu items and the separator above them, since it may render
   * nothing for some viewers.
   */
  schemaMenuEnd?: ComponentType

  /**
   * In the topbar, at the far right, after the theme toggle.
   *
   * For controls that belong to the viewer rather than the page, such as
   * notifications and an account menu; render several as one component. It
   * shares the row with the phone-width wordmark, so keep them compact.
   */
  topbarEnd?: ComponentType

  /**
   * In a queue page's header, in place of this package's Actions menu and
   * Send job.
   *
   * For actions on the queue on screen, such as pausing it or moving what
   * waits in a dead letter queue back into work. The component is told which
   * queue, whether it is a dead letter queue and whether it is paused, so it
   * can offer only what applies without a request of its own.
   * `QueueActionsMenu` and `usePauseQueue` build the menu and its Pause item.
   */
  queueActions?: ComponentType<QueueSlotProps>

  /** In the header of the overview, jobs, queues, schedules and subscriptions pages, for actions that start there. */
  pageActions?: ComponentType<PageSlotProps>

  /** In a job page's header, for actions on that job. */
  jobActions?: ComponentType<JobSlotProps>

  /** At the end of each row in a queue page's jobs table, for actions on that job. */
  jobRowActions?: ComponentType<JobSlotProps>

  /** In a schedule page's header, for actions on that schedule. */
  scheduleActions?: ComponentType<ScheduleSlotProps>

  /** In an event's subscription page header, for actions on that event's subscriptions. */
  subscriptionActions?: ComponentType<SubscriptionSlotProps>

  /** At the end of each queue's row on an event's subscription page, for actions on that queue's subscription. */
  subscriptionRowActions?: ComponentType<SubscriptionQueueSlotProps>
}

export interface ProOverlay {
  nav: ProNavItem[]
  /** A heading over `nav`, which the sidebar sets apart from the dashboard's own pages under a rule. */
  navLabel?: string
  slots: ProSlots
  /** The app's name after each page's in the browser tab, and a name for a page that sets no `handle.title`. */
  title?: {
    app: string
    fallback?: (match: TitleMatch) => string | null
  }
}

/**
 * Where the dashboard is served and what it monitors, for the overlay's code that runs with no
 * request, such as links in alerts, and for code that would otherwise read the environment.
 */
export interface ProSite {
  /**
   * The public URL with the base path, from `siteUrl` or PGBOSS_DASHBOARD_SITE_URL, without a
   * trailing slash. Null when neither is set.
   */
  url: string | null
  /**
   * The mount prefix, such as `/admin/queues`, or `''` at the root. Null for a build loaded per
   * request, as in development, where PGBOSS_DASHBOARD_BASE_PATH sets it.
   */
  basePath: string | null
  /** The schemas the pages read: a handler's own, or those DATABASE_URL describes. */
  schemas: () => SchemaConfig[]
}

/**
 * The overlay's server half: middleware, and whatever the loaders need to know
 * about who is asking.
 *
 * Kept apart from `ProOverlay` because the two are bundled by different tools
 * into different files. Everything above reaches the browser through Vite;
 * everything here runs only in the Node server esbuild produces, and must never
 * pull a React component in with it.
 */
export interface ProServerOverlay {
  /**
   * The overlay authenticates requests itself. The dashboard's Basic-auth gate is
   * skipped rather than stacked in front of it.
   *
   * Without this an operator who sets `PGBOSS_DASHBOARD_AUTH_*` and then buys
   * Pro gets two prompts for two unrelated credentials, and the browser's Basic
   * dialog is the one they cannot log out of. The overlay owning auth is the
   * stronger statement — per-user, per-role, per-schema — so it wins, and
   * `createHonoApp` says so on stdout rather than dropping a configured
   * credential silently.
   */
  ownsAuth?: boolean

  /**
   * Register middleware and routes on the Hono app, before any of the dashboard's middleware.
   *
   * First because the overlay's own login route has to be reachable by someone
   * who is not yet authenticated, and because middleware that establishes who
   * the actor is has to run before anything that decides what they may do.
   */
  server?: (app: Hono, site: ProSite) => void

  /**
   * Add to the per-request load context, after the dashboard has seeded it.
   *
   * After, so the overlay can both add its own values (the actor) and narrow
   * what the dashboard chose (the schema a viewer is allowed to see).
   * Running first would mean the dashboard's defaults silently overwrote the narrowing.
   */
  loadContext?: (c: Context, context: RouterContextProvider) => void

  /**
   * The overlay's own names for settings the dashboard reads, each mapped to the dashboard's name,
   * such as `{ PGBOSS_PRO_SITE_URL: 'PGBOSS_DASHBOARD_SITE_URL' }`. `applySettingAliases` puts the
   * overlay's value under the dashboard's name before anything reads it, and drops a value set
   * under the dashboard's name, so a Pro install is configured with Pro's names alone.
   */
  settingAliases?: Record<string, string>
}
