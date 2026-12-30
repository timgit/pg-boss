import { expect } from 'vitest'
import Worker from '../src/worker.ts'
import { systemClock, TestClock } from '../src/clock.ts'
import type { Clock, ClockTimer, Job } from '../src/types.ts'

// Direct unit coverage for Worker's self-contained guards. The manager suites drive Worker through
// work()/offWork(), which cannot deterministically land inside the windows these guards exist for.

// A latch the loop can trip from inside fetch, so a test waits on the first pass rather than
// spinning on a counter.
function latch () {
  let open: () => void = () => { throw new Error('Latch not initialized') }
  const opened = new Promise<void>(resolve => { open = resolve })
  return { opened, open: () => open() }
}

function buildWorker (overrides: Partial<{
  fetch: () => Promise<Job<unknown>[]>
  resolveInterval: (lastFetchCount: number) => number
  onFetch: (jobs: Job<unknown>[]) => Promise<void>
  onError: (err: any) => void
}> = {}) {
  return new Worker<unknown>({
    id: 'worker-id',
    workId: 'work-id',
    name: 'queue',
    options: {},
    resolveInterval: overrides.resolveInterval ?? (() => 60_000),
    fetch: overrides.fetch ?? (async () => []),
    onFetch: overrides.onFetch ?? (async () => {}),
    onError: overrides.onError ?? (() => {}),
    clock: systemClock
  })
}

describe('worker', function () {
  it('stop() on a settled worker leaves it stopped instead of stranding it in stopping', async function () {
    const worker = buildWorker()

    worker.start()
    await worker.stop()

    expect(worker.stopped).toBe(true)
    expect(worker.stopping).toBe(false)
    expect(worker.state).toBe('stopped')

    // run() has already exited, so there is nothing left to reset the flags a second stop would set.
    // offWork no longer filters on lifecycle flags, so Worker owns this guard: without it the worker
    // ends at state 'stopping' and would survive getWipData()'s state !== 'stopped' filter forever.
    await worker.stop()
    await worker.stop()

    expect(worker.stopped).toBe(true)
    expect(worker.stopping).toBe(false)
    expect(worker.state).toBe('stopped')
  })

  it('overlapping stops on a live worker all settle together', async function () {
    let releaseHandler: () => void = () => { throw new Error('Release promise not initialized') }
    const release = new Promise<void>(resolve => { releaseHandler = resolve })
    const handling = latch()

    const worker = buildWorker({
      fetch: async () => [{ id: 'job' } as Job<unknown>],
      onFetch: async () => {
        handling.open()
        await release
      }
    })

    worker.start()

    await handling.opened

    const settled: number[] = []
    const stops = [0, 1, 2].map(i => worker.stop().then(() => settled.push(i)))

    expect(settled).toHaveLength(0)

    releaseHandler()
    await Promise.all(stops)

    // All three awaited the one runPromise, so none of them could resolve before the handler did.
    expect(settled).toHaveLength(3)
    expect(worker.state).toBe('stopped')
  })

  it('a fetch that returns nothing skips the batch and keeps polling', async function () {
    const fetching = latch()

    const worker = buildWorker({
      fetch: async () => {
        fetching.open()
        return null as unknown as Job<unknown>[]
      },
      onFetch: async () => { throw new Error('onFetch must not run for an empty fetch') }
    })

    worker.start()

    await fetching.opened

    // lastFetchedOn is stamped after the fetch resolves, so the latch alone is a pass too early.
    while (worker.lastFetchedOn === null) {
      await new Promise(resolve => setImmediate(resolve))
    }

    expect(worker.lastJobStartedOn).toBeNull()
    expect(worker.jobs).toHaveLength(0)

    await worker.stop()

    expect(worker.state).toBe('stopped')
  })

  it('abort() is a no-op once the controller has already been aborted', function () {
    const worker = buildWorker()

    // No controller yet: nothing to abort, and `aborted` must stay false so the manager does not
    // read an abandoned batch where none happened.
    worker.abort()
    expect(worker.aborted).toBe(false)

    const controller = new AbortController()
    worker.abortController = controller

    worker.abort()
    expect(worker.aborted).toBe(true)
    expect(controller.signal.aborted).toBe(true)

    worker.abort()
    expect(controller.signal.aborted).toBe(true)
  })

  it('an error from fetch is reported and does not stop the loop', async function () {
    const errors: any[] = []
    const reported = latch()

    const worker = buildWorker({
      fetch: async () => { throw new Error('fetch exploded') },
      onError: err => {
        errors.push(err)
        reported.open()
      }
    })

    worker.start()

    await reported.opened
    await worker.stop()

    expect(errors).toHaveLength(1)
    expect(errors[0].message).toBe('fetch exploded (Queue: queue, Worker: worker-id)')
    expect(worker.lastError).toBe(errors[0])
    expect(worker.state).toBe('stopped')
  })

  it('a clock that jumps backwards does not stretch the next poll delay', async function () {
    // Pre-fix, the round was timed with clock.now(): a backwards jump made the duration negative,
    // so the next wait became the whole jump plus the poll interval.
    let offset = 0
    const clock = {
      now: () => Date.now() + offset,
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (handle: ClockTimer) => clearTimeout(handle as NodeJS.Timeout),
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (handle: ClockTimer) => clearInterval(handle as NodeJS.Timeout)
    } as Clock

    const fetching = latch()
    let fetches = 0

    const worker = new Worker<unknown>({
      id: 'worker-id',
      workId: 'work-id',
      name: 'queue',
      options: {},
      resolveInterval: () => 60_000,
      fetch: async () => {
        fetches += 1
        if (fetches === 1) {
          offset = -86_400_000
          fetching.open()
        }
        return []
      },
      onFetch: async () => {},
      onError: () => {},
      clock
    })

    worker.start()

    await fetching.opened

    while (worker.lastJobDuration === null) {
      await new Promise(resolve => setImmediate(resolve))
    }

    expect(worker.lastJobDuration).toBeGreaterThanOrEqual(0)
    expect(worker.lastJobDuration).toBeLessThan(60_000)

    await worker.stop()
  })

  it('reports a failed next deferred job lookup apart from a failed fetch', async function () {
    const failed = latch()
    const errors: string[] = []

    const worker = new Worker<unknown>({
      id: 'worker-id',
      workId: 'work-id',
      name: 'queue',
      options: {},
      resolveInterval: () => 60_000,
      getNextDeferredDelay: async () => { throw new Error('lookup refused') },
      fetch: async () => [],
      onFetch: async () => {},
      onError: (err: any) => {
        errors.push(err.message)
        failed.open()
      },
      clock: systemClock
    })

    worker.start()
    await failed.opened
    await worker.stop()

    expect(errors).toEqual(['lookup refused (Queue: queue, Worker: worker-id, next deferred job lookup)'])
  })

  it('reports a failed lookup after a fetch and keeps polling', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    const errors: string[] = []
    let fetches = 0
    let lookups = 0

    const worker = new Worker<unknown>({
      id: 'worker-id',
      workId: 'work-id',
      name: 'queue',
      options: {},
      resolveInterval: () => 60_000,
      getNextDeferredDelay: async () => {
        if (++lookups === 2) throw new Error('lookup refused')
        return { delayMs: null, now: new Date(clock.now()).toISOString() }
      },
      fetch: async () => {
        fetches++
        return []
      },
      onFetch: async () => {},
      onError: (err: any) => { errors.push(err.message) },
      clock
    })

    worker.start()
    await clock.tick(100)
    await clock.tick(60_000)
    await worker.stop()

    expect(fetches).toBe(2)
    expect(errors).toEqual(['lookup refused (Queue: queue, Worker: worker-id, next deferred job lookup)'])
  })

  it('skips the next deferred job lookup after a failed fetch', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    const errors: string[] = []
    let fetches = 0
    let lookups = 0

    const worker = new Worker<unknown>({
      id: 'worker-id',
      workId: 'work-id',
      name: 'queue',
      options: {},
      resolveInterval: () => 60_000,
      getNextDeferredDelay: async () => { lookups++; return { delayMs: null, now: new Date(clock.now()).toISOString() } },
      fetch: async () => {
        fetches++
        if (fetches === 1) return []
        throw new Error('fetch refused')
      },
      onFetch: async () => {},
      onError: (err: any) => {
        errors.push(err.message)
      },
      clock
    })

    worker.start()
    await clock.tick(100)
    expect(fetches).toBe(1)
    // One before the first fetch and one after it.
    expect(lookups).toBe(2)

    // Wake to trigger a failing fetch. No lookup follows it, in this round or the next.
    worker.notify()
    await clock.tick(100)
    expect(fetches).toBe(2)
    expect(lookups).toBe(2)

    await clock.tick(60_000)
    expect(fetches).toBe(3)
    expect(lookups).toBe(2)

    await worker.stop()

    expect(errors).toEqual([
      'fetch refused (Queue: queue, Worker: worker-id)',
      'fetch refused (Queue: queue, Worker: worker-id)'
    ])
  })

  it('wakes for a deferred job that becomes due between the first lookup and an empty fetch', async function () {
    const start = Date.parse('2026-01-01T12:00:00Z')
    const clock = new TestClock(start)
    let dbNow = start
    let jobDueAt = start + 200
    let fetches = 0
    const processed: number[] = []

    const worker = new Worker<number>({
      id: 'worker-id',
      workId: 'work-id',
      name: 'queue',
      options: {},
      resolveInterval: () => 30_000,
      getNextDeferredDelay: async (since) => {
        const minDue = since === null ? dbNow + 1 : Date.parse(since)
        return {
          delayMs: jobDueAt >= minDue ? jobDueAt - dbNow : null,
          now: new Date(dbNow).toISOString()
        }
      },
      fetch: async () => {
        fetches++
        if (dbNow >= jobDueAt) {
          jobDueAt = Infinity
          return [{ id: 'j1', data: 1 } as Job<number>]
        }
        // Advance the simulated DB clock past jobDueAt right before the empty fetch returns.
        dbNow = jobDueAt + 5
        return []
      },
      onFetch: async (jobs) => {
        for (const job of jobs) processed.push(job.data)
      },
      onError: () => {},
      clock
    })

    worker.start()
    await clock.tick(250)

    expect(fetches).toBe(2)
    expect(processed).toEqual([1])

    await worker.stop()
  })

  it('fetches before it looks up due jobs once the first round is done', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    const calls: string[] = []

    const worker = new Worker<number>({
      id: 'worker-id',
      workId: 'work-id',
      name: 'queue',
      options: {},
      resolveInterval: () => 30_000,
      getNextDeferredDelay: async () => {
        calls.push('lookup')
        return { delayMs: null, now: new Date(clock.now()).toISOString() }
      },
      fetch: async () => {
        calls.push('fetch')
        return []
      },
      onFetch: async () => {},
      onError: () => {},
      clock
    })

    worker.start()
    await clock.tick(100)
    expect(calls).toEqual(['lookup', 'fetch', 'lookup'])

    calls.length = 0
    worker.notify()
    await clock.tick(100)
    expect(calls).toEqual(['fetch', 'lookup'])

    await worker.stop()
  })

  it('advances the watermark on an empty fetch so an unclaimable due job does not hot-loop', async function () {
    const start = Date.parse('2026-01-01T12:00:00Z')
    const clock = new TestClock(start)
    let dbNow = start
    const unclaimableDueAt = start + 500
    let fetches = 0
    let firstJob = true

    const worker = new Worker<number>({
      id: 'worker-id',
      workId: 'work-id',
      name: 'queue',
      options: {},
      resolveInterval: () => 30_000,
      getNextDeferredDelay: async (since, inclusive) => {
        const from = since === null ? dbNow : Date.parse(since)
        const matches = inclusive ? unclaimableDueAt >= from : unclaimableDueAt > from
        return {
          delayMs: matches ? unclaimableDueAt - dbNow : null,
          now: new Date(dbNow).toISOString()
        }
      },
      fetch: async () => {
        fetches++
        if (firstJob) {
          firstJob = false
          return [{ id: 'j1', data: 1 } as Job<number>]
        }
        return []
      },
      onFetch: async () => {
        dbNow = unclaimableDueAt + 100
      },
      onError: () => {},
      clock
    })

    worker.start()
    await clock.tick(100)
    // One round handles j1, one wakes because unclaimableDueAt >= initial watermark, then the
    // empty fetch resets the watermark and sleeps for the backstop.
    const settledFetches = fetches
    expect(settledFetches).toBeLessThanOrEqual(3)

    await clock.tick(10_000)
    expect(fetches).toBe(settledFetches)

    await worker.stop()
  })

  it('notifyDeferred keeps the earliest wake-up timer, ignores out-of-range delays, and clears on stop', async function () {
    const clock = new TestClock(Date.parse('2026-01-01T12:00:00Z'))
    let fetches = 0

    const worker = new Worker<unknown>({
      id: 'worker-id',
      workId: 'work-id',
      name: 'queue',
      options: {},
      resolveInterval: () => 30_000,
      fetch: async () => {
        fetches++
        return []
      },
      onFetch: async () => {},
      onError: () => {},
      clock
    })

    worker.start()
    await clock.tick(100)
    expect(fetches).toBe(1)

    // Delay >= interval is left to the polling backstop.
    worker.notifyDeferred(30_000)
    await clock.tick(10_000)
    expect(fetches).toBe(1)

    // Arm a 5s timer, then send a later 8s delay (ignored), then an earlier 2s delay (replaces).
    worker.notifyDeferred(5000)
    worker.notifyDeferred(8000)
    worker.notifyDeferred(2000)

    await clock.tick(1999)
    expect(fetches).toBe(1)

    await clock.tick(1)
    expect(fetches).toBe(2)

    // Stopping clears a pending deferred timer, and notifyDeferred after stop is a no-op.
    worker.notifyDeferred(5000)
    await worker.stop()
    worker.notifyDeferred(1000)

    await clock.tick(10_000)
    expect(fetches).toBe(2)
  })

  it('property: wakes before the backstop for random deferred, retry, self-delete, and gap schedules', async function () {
    const BACKSTOP_MS = 30_000
    // Deterministic Mulberry32 PRNG so any counterexample reproduces identically.
    const makeRng = (seed: number) => () => {
      seed = (seed + 0x6D2B79F5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }

    for (let seed = 1; seed <= 500; seed++) {
      const rand = makeRng(seed)
      const start = Date.parse('2026-01-01T12:00:00Z')
      const clock = new TestClock(start)
      let dbOffset = 0
      const dbNow = () => clock.now() + dbOffset

      type SimJob = { id: string, dueAt: number, priority: number, retriesLeft: number, handlerMs: number, claimable: boolean, selfDelete: boolean }
      const jobs: SimJob[] = []

      const count = 2 + Math.floor(rand() * 4)
      for (let i = 0; i < count; i++) {
        const dueOffset = i === 0 ? 0 : Math.floor(rand() * 2500)
        jobs.push({
          id: `j${i}`,
          dueAt: start + dueOffset,
          priority: Math.floor(rand() * 3),
          retriesLeft: rand() < 0.35 ? 1 : 0,
          handlerMs: Math.floor(rand() * 800),
          claimable: true,
          selfDelete: rand() < 0.3
        })
      }
      // Inject an unclaimable due job on half of runs to verify no hot loop occurs.
      if (rand() < 0.5) {
        jobs.push({
          id: 'unclaimable',
          dueAt: start + Math.floor(rand() * 1000),
          priority: 0,
          retriesLeft: 0,
          handlerMs: 0,
          claimable: false,
          selfDelete: false
        })
      }
      const injectGap = rand() < 0.4
      let gapUsed = false
      let fetches = 0

      const worker = new Worker<SimJob>({
        id: 'w',
        workId: 'wk',
        name: 'q',
        options: {},
        resolveInterval: () => BACKSTOP_MS,
        getNextDeferredDelay: async (since, inclusive) => {
          const now = dbNow()
          const from = since === null ? now : Date.parse(since)
          const candidates = jobs.filter(j => inclusive ? j.dueAt >= from : j.dueAt > from)
          if (!candidates.length) return { delayMs: null, now: new Date(now).toISOString() }
          const earliest = Math.min(...candidates.map(j => j.dueAt))
          return { delayMs: earliest - now, now: new Date(now).toISOString() }
        },
        fetch: async () => {
          fetches++
          const now = dbNow()
          const ready = jobs
            .filter(j => j.claimable && j.dueAt <= now)
            .sort((a, b) => b.priority - a.priority || a.dueAt - b.dueAt)
          if (ready.length > 0) {
            const job = ready[0]
            jobs.splice(jobs.indexOf(job), 1)
            return [{ id: job.id, data: job } as Job<SimJob>]
          }
          if (injectGap && !gapUsed) {
            const future = jobs.filter(j => j.claimable && j.dueAt > now).sort((a, b) => a.dueAt - b.dueAt)
            if (future.length > 0) {
              gapUsed = true
              dbOffset += future[0].dueAt + 1 - now
            }
          }
          return []
        },
        onFetch: async (fetchedJobs) => {
          if (!fetchedJobs.length) return
          const sim = fetchedJobs[0].data
          if (sim.handlerMs > 0) dbOffset += sim.handlerMs
          if (sim.retriesLeft > 0) {
            // Retries emit no NOTIFY, matching pg-boss behavior.
            jobs.push({
              ...sim,
              dueAt: dbNow(),
              retriesLeft: sim.retriesLeft - 1,
              handlerMs: 0,
              selfDelete: false
            })
          }
        },
        onError: (err) => { throw err },
        clock
      })

      worker.start()
      // Advance far enough for all deferred jobs (< 2.5s) and handler durations, well under the
      // 30s backstop. Any job that needed the backstop fails the assertion.
      await clock.tick(10_000)
      const fetchesAt10s = fetches

      const remainingClaimable = jobs.filter(j => j.claimable)
      expect(remainingClaimable, `seed=${seed} stranded jobs before 30s backstop`).toEqual([])

      // Once all claimable jobs finished, an unclaimable due job must not cause continuous fetches.
      await clock.tick(10_000)
      expect(fetches - fetchesAt10s, `seed=${seed} hot-looped with fetches=${fetches}`).toBeLessThanOrEqual(2)

      await worker.stop()
    }
  })
})
