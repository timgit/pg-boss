import { type AbortablePromise, clockDelay } from './tools.ts'
import type * as types from './types.ts'

// A worker sleeps only when more than this is left of its interval. A shorter wait re-fetches at once.
const MIN_SLEEP_MS = 100

const WORKER_STATES = {
  created: 'created',
  active: 'active',
  stopping: 'stopping',
  stopped: 'stopped'
} as const

interface NextDeferredCheck {
  delayMs: number | null
  now: string | null
}

interface WorkerOptions<T> {
  id: string
  workId: string
  name: string
  options: types.WorkOptions
  resolveInterval: (lastFetchCount: number) => number
  getNextDeferredDelay?: (since: string | null, afterBatch?: boolean) => Promise<NextDeferredCheck | null>
  fetch: () => Promise<types.Job<T>[]>
  onFetch: (jobs: types.Job<T>[]) => Promise<void>
  onError: (err: any) => void
  clock: types.Clock
}

class Worker<T = unknown> {
  readonly id: string
  readonly workId: string
  readonly name: string
  readonly options: types.WorkOptions
  readonly fetch: () => Promise<types.Job<T>[]>
  readonly onFetch: (jobs: types.Job<T>[]) => Promise<void>
  readonly onError: (err: any) => void
  readonly resolveInterval: (lastFetchCount: number) => number
  readonly getNextDeferredDelay?: (since: string | null, afterBatch?: boolean) => Promise<NextDeferredCheck | null>
  readonly clock: types.Clock

  jobs: types.Job<T>[] = []
  createdOn: number
  state: types.WorkerState = WORKER_STATES.created
  lastFetchedOn: number | null = null
  lastJobStartedOn: number | null = null
  lastJobEndedOn: number | null = null
  lastJobDuration: number | null = null
  lastError: any = null
  lastErrorOn: number | null = null
  stopping = false
  stopped = false
  abortController: AbortController | null = null
  // Set when a shutdown abandons the batch in flight. Manager reads it to tell that apart from the
  // handler finishing on its own: the abort resolves the handler race rather than rejecting it, so
  // the signal alone says nothing, and the timeout wired into the same controller trips it on every
  // ordinary completion. Reset per batch by the manager, beside abortController.
  aborted = false
  // A handler that outran its timeout and was still running when stop() ended the wait for it. The
  // manager releases the batch's localGroupConcurrency slots once it settles rather than at once.
  abandonedHandler: Promise<unknown> | null = null
  // Set by failWip() once stop() has spent its grace: a claim landing after this is refused.
  graceExpired = false
  // Aborted by stop(): a stopping worker fetches nothing, so a handler that outran its timeout is no
  // longer waited for.
  private readonly stopController = new AbortController()
  private loopDelayPromise: AbortablePromise<void> | null = null
  private deferredTimer: types.ClockTimer | null = null
  private deferredDueAt: number | null = null
  // Database time the next lookup of due jobs starts from. Null until the first lookup.
  private deferredSince: string | null = null
  private lastFetchFailed = false
  private beenNotified = false
  private runPromise: Promise<void> | null = null

  constructor ({ id, workId, name, options, resolveInterval, getNextDeferredDelay, fetch, onFetch, onError, clock }: WorkerOptions<T>) {
    this.clock = clock
    this.createdOn = clock.now()
    this.id = id
    this.workId = workId
    this.name = name
    this.options = options
    this.fetch = fetch
    this.onFetch = onFetch
    this.onError = onError
    this.resolveInterval = resolveInterval
    this.getNextDeferredDelay = getNextDeferredDelay
  }

  start () {
    this.runPromise = this.run()
  }

  private async run () {
    this.state = WORKER_STATES.active

    while (!this.stopping) {
      // Round timing is wall-clock, not this.clock: a test clock can jump backwards mid-round, and
      // the negative duration would then stretch the poll delay by the same amount. Job timestamps
      // below still read this.clock.
      const started = Date.now()

      // Number of jobs the last fetch returned; stays 0 on error so a failed fetch backs
      // off to normal polling instead of hot-looping in burst mode.
      let fetchedCount = 0
      let hadJobs = false
      let nextDueDelay: number | null = null
      let fetched = false

      this.beenNotified = false
      this.clearDeferredTimer()

      // The first lookup only sets where the next one starts. Every later round fetches first, because
      // a job that comes due after an empty fetch is found by the lookup that follows. Skipped after a
      // failed fetch, which keeps a broken connection to one query per poll.
      if (!this.stopping && !this.lastFetchFailed && this.getNextDeferredDelay && this.deferredSince === null) {
        try {
          const check = await this.getNextDeferredDelay(null)
          if (check) this.deferredSince = check.now
        } catch (err: any) {
          this.reportError(err, `Queue: ${this.name}, Worker: ${this.id}, next deferred job lookup`)
        }
      }

      try {
        const jobs = await this.fetch()

        this.lastFetchedOn = this.clock.now()

        if (jobs) {
          fetchedCount = jobs.length
          hadJobs = jobs.length > 0
          this.jobs = jobs

          this.lastJobStartedOn = this.lastFetchedOn

          await this.onFetch(jobs)

          this.lastJobEndedOn = this.clock.now()

          this.jobs = []
        }

        fetched = true
        this.lastFetchFailed = false
      } catch (err: any) {
        this.lastFetchFailed = true
        this.reportError(err, `Queue: ${this.name}, Worker: ${this.id}`)
      }

      if (
        fetched &&
        !this.stopping &&
        !this.beenNotified &&
        this.getNextDeferredDelay &&
        (this.resolveInterval(fetchedCount) - (Date.now() - started)) > MIN_SLEEP_MS
      ) {
        try {
          // The lookup after a batch counts every due job. The batch may have freed the group or key
          // that an older job waits for.
          const check = await this.getNextDeferredDelay(this.deferredSince, hadJobs)
          if (check) {
            nextDueDelay = check.delayMs
            const dueNow = check.delayMs !== null && check.delayMs <= 0
            // Kept when the lookup after a batch finds a due job. The next fetch misses that job while
            // another transaction locks it. The lookup after that fetch can then find it again. Moved
            // in every other case. A due job the worker can't claim gets at most two fetches after
            // each batch.
            if (!hadJobs || !dueNow) {
              this.deferredSince = check.now
            }
          }
        } catch (err: any) {
          this.reportError(err, `Queue: ${this.name}, Worker: ${this.id}, next deferred job lookup`)
        }
      }

      const duration = Date.now() - started

      this.lastJobDuration = duration

      // Resolve the effective delay each iteration: burst (continuous), NOTIFY backstop, or
      // the base poll (see Manager.work). fetchedCount lets the resolver keep going only while
      // fetches come back full. A short fetch resumes normal polling. A returned interval
      // <= duration + MIN_SLEEP_MS (0 in burst mode) skips the delay and re-fetches immediately.
      const interval = this.resolveInterval(fetchedCount)
      const remaining = interval - duration

      if (!this.stopping && !this.beenNotified && remaining > MIN_SLEEP_MS) {
        if (nextDueDelay !== null && nextDueDelay <= 0) {
          continue
        }

        if (nextDueDelay !== null && nextDueDelay < remaining) {
          this.scheduleDeferredWakeup(nextDueDelay)
        }

        this.loopDelayPromise = clockDelay(this.clock, remaining)
        await this.loopDelayPromise
        this.loopDelayPromise = null
      }
    }

    this.stopping = false
    this.stopped = true
    this.state = WORKER_STATES.stopped
  }

  private reportError (err: any, context: string) {
    this.lastErrorOn = this.clock.now()
    this.lastError = err
    err.message = `${err.message} (${context})`
    this.onError(err)
  }

  private clearDeferredTimer () {
    if (this.deferredTimer) {
      this.clock.clearTimeout(this.deferredTimer)
      this.deferredTimer = null
    }
    this.deferredDueAt = null
  }

  private scheduleDeferredWakeup (delayMs: number) {
    const delay = Math.max(0, delayMs)
    const dueAt = this.clock.now() + delay

    if (this.deferredDueAt !== null && dueAt >= this.deferredDueAt) {
      return
    }

    this.clearDeferredTimer()
    this.deferredDueAt = dueAt
    this.deferredTimer = this.clock.setTimeout(() => {
      this.deferredTimer = null
      this.deferredDueAt = null
      this.notify()
    }, delay)
  }

  notifyDeferred (delayMs: number) {
    if (this.stopping || this.stopped) return
    if (delayMs >= this.resolveInterval(0)) return
    this.scheduleDeferredWakeup(delayMs)
  }

  notify () {
    this.beenNotified = true

    if (this.loopDelayPromise) {
      this.loopDelayPromise.abort()
    }
  }

  async stop (): Promise<void> {
    // Idempotent: run() has already reset `stopping` and exited, so a second stop would strand the
    // worker in `stopping` with nothing left to clear it. Overlapping stops on a *live* worker are
    // fine - they all await the one `runPromise` - so only the settled case needs the guard.
    if (this.stopped) return

    this.stopping = true
    this.state = WORKER_STATES.stopping
    this.stopController.abort()
    this.clearDeferredTimer()

    if (this.loopDelayPromise) {
      this.loopDelayPromise.abort()
    }

    await this.runPromise
  }

  get stopSignal (): AbortSignal {
    return this.stopController.signal
  }

  abort (): void {
    if (!this.abortController) return

    this.aborted = true

    if (!this.abortController.signal.aborted) {
      this.abortController.abort()
    }
  }

  toWipData (): types.WipData {
    return {
      id: this.id,
      workId: this.workId,
      name: this.name,
      options: this.options,
      state: this.state,
      count: this.jobs.length,
      createdOn: this.createdOn,
      lastFetchedOn: this.lastFetchedOn,
      lastJobStartedOn: this.lastJobStartedOn,
      lastJobEndedOn: this.lastJobEndedOn,
      lastError: this.lastError,
      lastErrorOn: this.lastErrorOn,
      lastJobDuration: this.lastJobDuration
    }
  }
}

export default Worker
