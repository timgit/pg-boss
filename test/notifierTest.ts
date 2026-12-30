import { describe, it, expect } from 'vitest'
import Notifier from '../src/notifier.ts'
import { TestClock } from '../src/clock.ts'
import type { IDatabase, ListenHandle } from '../src/types.ts'

// Unit-level coverage of the Notifier lifecycle and degradation paths. A fake
// db/manager lets us drive the listen-failure and close-failure branches that a
// live connection won't reliably produce.

// A clock nothing ticks, so a failed listener's retry timer never fires unless a test asks.
const config = { schema: 'pgboss', clock: new TestClock() } as any
const fakeManager = { instanceId: 'instance-1', notifyQueue () {}, forceFetchLnWorkers () {} } as any

function fakeDb (over: Partial<IDatabase>): IDatabase {
  return {
    executeSql: async () => ({ rows: [{ channel: 'pgboss_chan' }] } as any),
    ...over
  } as IDatabase
}

describe('notifier', function () {
  it('start is idempotent and stop is idempotent', async function () {
    let closes = 0
    const db = fakeDb({ listen: async () => ({ close: async () => { closes++ } }) })
    const notifier = new Notifier(db, fakeManager, config)

    await notifier.start()
    await notifier.start() // already started: returns early

    await notifier.stop()
    await notifier.stop() // already stopped: returns early

    expect(closes).toBe(1)
  })

  it('warns and continues when establishing the listener throws', async function () {
    const db = fakeDb({ listen: async () => { throw new Error('listen failed') } })
    const notifier = new Notifier(db, fakeManager, config)

    const warnings: any[] = []
    notifier.on('warning', w => warnings.push(w))

    await notifier.start()

    expect(warnings).toHaveLength(1)
    expect(warnings[0].type).toBe('listen_notify_unavailable')
    expect(warnings[0].data.type).toBe('listen_notify_unavailable')
    expect(warnings[0].data.error).toBe('listen failed')

    await notifier.stop()
  })

  // A listener that fails is an event in the database's history; a backend or adapter without
  // LISTEN is the configuration, restated on every start.
  it('writes a failed listener to the warning table, but not a backend without LISTEN', async function () {
    const inserts: unknown[][] = []
    const recording = (over: Partial<IDatabase>) => fakeDb({
      executeSql: async (sql: string, values?: unknown[]) => {
        if (sql.includes('INSERT INTO pgboss.warning')) inserts.push(values!)
        return { rows: [{ channel: 'pgboss_chan' }] } as any
      },
      ...over
    })
    const persisting = { schema: 'pgboss', persistWarnings: true, clock: new TestClock() }

    const failing = new Notifier(recording({ listen: async () => { throw new Error('listen failed') } }), fakeManager, persisting as any)
    failing.on('warning', () => {})
    await failing.start()
    await failing.stop()

    expect(inserts).toHaveLength(1)
    expect(inserts[0][0]).toBe('listen_notify_unavailable')
    expect(JSON.parse(inserts[0][2] as string)).toMatchObject({ instance: 'instance-1', error: 'listen failed' })

    const noListen = new Notifier(recording({}), fakeManager, persisting as any)
    noListen.on('warning', () => {})
    await noListen.start()

    const noBackend = new Notifier(recording({}), fakeManager, { ...persisting, backend: 'cockroachdb', noListenNotify: true } as any)
    noBackend.on('warning', () => {})
    await noBackend.start()

    expect(inserts).toHaveLength(1)
  })

  // The connection that broke LISTEN can break the warning's INSERT too. With no `error` listener,
  // emitting that failure throws, and start() must still fall back to polling.
  it('starts when the failed listener\'s warning cannot be written and nothing listens for errors', async function () {
    const db = fakeDb({
      executeSql: async (sql: string) => {
        if (sql.includes('INSERT INTO pgboss.warning')) throw new Error('connection terminated')
        return { rows: [{ channel: 'pgboss_chan' }] } as any
      },
      listen: async () => { throw new Error('listen failed') }
    })
    const notifier = new Notifier(db, fakeManager, { schema: 'pgboss', persistWarnings: true, clock: new TestClock() } as any)

    await expect(notifier.start()).resolves.toBeUndefined()
    expect(notifier.available).toBe(false)

    await notifier.stop()
  })

  it('available reflects the listener handle lifecycle', async function () {
    const db = fakeDb({ listen: async () => ({ close: async () => {} }) })
    const notifier = new Notifier(db, fakeManager, config)

    expect(notifier.available).toBe(false) // before start

    await notifier.start()
    expect(notifier.available).toBe(true) // handle established

    await notifier.stop()
    expect(notifier.available).toBe(false) // after stop
  })

  it('skips the listener and warns on a backend without LISTEN/NOTIFY', async function () {
    let listened = false
    const db = fakeDb({ listen: async () => { listened = true; return { close: async () => {} } } })
    const notifier = new Notifier(db, fakeManager, { schema: 'pgboss', backend: 'cockroachdb', noListenNotify: true } as any)

    const warnings: any[] = []
    notifier.on('warning', w => warnings.push(w))

    await notifier.start()

    expect(listened).toBe(false) // never attempts to listen
    expect(notifier.available).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].type).toBe('listen_notify_unavailable')
    expect(warnings[0].data.type).toBe('listen_notify_unavailable')
    expect(warnings[0].data.backend).toBe('cockroachdb')

    await notifier.stop()
  })

  it('available stays false when the database does not support listen', async function () {
    const db = fakeDb({}) // no listen function
    const notifier = new Notifier(db, fakeManager, config)

    const warnings: any[] = []
    notifier.on('warning', w => warnings.push(w))

    await notifier.start()

    expect(notifier.available).toBe(false)
    expect(warnings[0].type).toBe('listen_notify_unavailable')
    expect(warnings[0].data.type).toBe('listen_notify_unavailable')
  })

  it('available stays false when establishing the listener throws', async function () {
    const db = fakeDb({ listen: async () => { throw new Error('listen failed') } })
    const notifier = new Notifier(db, fakeManager, config)
    notifier.on('warning', () => {})

    await notifier.start()

    expect(notifier.available).toBe(false)

    await notifier.stop()
  })

  it('emits an error when closing the listen handle fails', async function () {
    const db = fakeDb({ listen: async () => ({ close: async () => { throw new Error('close failed') } }) })
    const notifier = new Notifier(db, fakeManager, config)

    const errors: any[] = []
    notifier.on('error', e => errors.push(e))

    await notifier.start()
    await notifier.stop()

    expect(errors).toHaveLength(1)
    expect(errors[0].message).toBe('close failed')
  })

  it('emits listening with one attempt when the first succeeds', async function () {
    const db = fakeDb({ listen: async () => ({ close: async () => {} }) })
    const notifier = new Notifier(db, fakeManager, config)

    const listening: any[] = []
    notifier.on('listening', e => listening.push(e))

    await notifier.start()

    expect(listening).toEqual([{ attempts: 1, reconnected: false }])

    await notifier.stop()
  })

  // A database waking from scale-to-zero or a network not yet up at boot fails the first attempt
  // and nothing after it. Without a retry the instance polls for the rest of its life.
  it('retries a listener that failed to start, with backoff, until it is established', async function () {
    const clock = new TestClock()
    let calls = 0
    const db = fakeDb({
      listen: async () => {
        calls++
        if (calls < 4) throw new Error('connection refused')
        return { close: async () => {} }
      }
    })
    const notifier = new Notifier(db, fakeManager, { schema: 'pgboss', clock } as any)

    const warnings: any[] = []
    const listening: any[] = []
    notifier.on('warning', w => warnings.push(w))
    notifier.on('listening', e => listening.push(e))

    await notifier.start()
    expect(calls).toBe(1)
    expect(notifier.available).toBe(false)

    // 1s, then 2s, then 4s
    await clock.tick(999)
    expect(calls).toBe(1)
    await clock.tick(1)
    await flush()
    expect(calls).toBe(2)

    await clock.tick(1999)
    expect(calls).toBe(2)
    await clock.tick(1)
    await flush()
    expect(calls).toBe(3)

    await clock.tick(4000)
    await flush()
    expect(calls).toBe(4)
    expect(notifier.available).toBe(true)

    // Warned once, on the first failure, not on every retry.
    expect(warnings).toHaveLength(1)
    expect(warnings[0].data.error).toBe('connection refused')
    expect(listening).toEqual([{ attempts: 4, reconnected: false }])

    // Established: nothing further is scheduled.
    await clock.tick(60000)
    await flush()
    expect(calls).toBe(4)

    await notifier.stop()
  })

  it('caps the retry backoff at 30 seconds', async function () {
    const clock = new TestClock()
    let calls = 0
    const db = fakeDb({ listen: async () => { calls++; throw new Error('connection refused') } })
    const notifier = new Notifier(db, fakeManager, { schema: 'pgboss', clock } as any)
    notifier.on('warning', () => {})

    await notifier.start()

    // 1 + 2 + 4 + 8 + 16 seconds bring the sixth attempt; after that every 30 seconds.
    await clock.tick(31000)
    await flush()
    expect(calls).toBe(6)

    await clock.tick(29999)
    await flush()
    expect(calls).toBe(6)
    await clock.tick(1)
    await flush()
    expect(calls).toBe(7)

    await notifier.stop()
  })

  it('stop() cancels a pending retry', async function () {
    const clock = new TestClock()
    let calls = 0
    const db = fakeDb({ listen: async () => { calls++; throw new Error('connection refused') } })
    const notifier = new Notifier(db, fakeManager, { schema: 'pgboss', clock } as any)
    notifier.on('warning', () => {})

    await notifier.start()
    await notifier.stop()

    await clock.tick(60000)
    await flush()

    expect(calls).toBe(1)
    expect(notifier.available).toBe(false)
  })

  it('closes a listener that a retry establishes after stop()', async function () {
    const clock = new TestClock()
    let calls = 0
    let closes = 0
    const pending: Array<(handle: ListenHandle) => void> = []
    const db = fakeDb({
      listen: () => {
        calls++
        if (calls === 1) return Promise.reject(new Error('connection refused'))
        return new Promise<ListenHandle>(resolve => { pending.push(resolve) })
      }
    })
    const notifier = new Notifier(db, fakeManager, { schema: 'pgboss', clock } as any)
    notifier.on('warning', () => {})

    const listening: any[] = []
    notifier.on('listening', e => listening.push(e))

    await notifier.start()
    await clock.tick(1000)
    await flush()
    expect(calls).toBe(2) // the retry is in flight

    await notifier.stop()
    const restarted = notifier.start() // a new start() begins its own attempt
    await flush()
    expect(calls).toBe(3)

    // The stale attempt from before stop() resolves: it must not become this start()'s listener.
    pending[0]({ close: async () => { closes++ } })
    await flush()

    expect(closes).toBe(1)
    expect(listening).toEqual([])
    expect(notifier.available).toBe(false)

    // The new start()'s own attempt still installs its listener.
    pending[1]({ close: async () => {} })
    await restarted

    expect(listening).toEqual([{ attempts: 1, reconnected: false }])
    expect(notifier.available).toBe(true)

    await notifier.stop()
  })

  it('emits notListening once per outage, and listening when it ends', async function () {
    const { db, session } = listeningDb()
    const notifier = new Notifier(db, fakeManager, config)
    const seen = recordConnectionEvents(notifier)

    await notifier.start()
    const established = ['listening', { attempts: 1, reconnected: false }]
    const back = ['listening', { attempts: 1, reconnected: true }]
    expect(seen).toEqual([established]) // once, though the initial subscribe also calls onReconnect

    session.onDisconnect()
    session.onDisconnect() // a reconnect attempt that failed during the same outage
    expect(seen).toEqual([established, ['notListening']])

    session.onReconnect()
    expect(seen).toEqual([established, ['notListening'], back])

    session.onDisconnect()
    session.onReconnect()
    expect(seen).toEqual([established, ['notListening'], back, ['notListening'], back])

    await notifier.stop()
  })

  it('emits listening on a reconnect whose loss the adapter did not report', async function () {
    const { db, session } = listeningDb()
    const notifier = new Notifier(db, fakeManager, config)
    const seen = recordConnectionEvents(notifier)

    await notifier.start()
    session.onReconnect()
    expect(seen).toEqual([['listening', { attempts: 1, reconnected: false }], ['listening', { attempts: 1, reconnected: true }]])

    await notifier.stop()
  })

  it('counts the attempts since start() on a reconnect too', async function () {
    const clock = new TestClock()
    const { db, session } = listeningDb()
    const listen = db.listen!
    let calls = 0
    db.listen = async (...args) => {
      if (++calls === 1) throw new Error('connection refused')
      return listen(...args)
    }
    const notifier = new Notifier(db, fakeManager, { schema: 'pgboss', clock } as any)
    notifier.on('warning', () => {})
    const seen = recordConnectionEvents(notifier)

    await notifier.start()
    await clock.tick(1000)
    await flush()
    session.onDisconnect()
    session.onReconnect()
    expect(seen).toEqual([['listening', { attempts: 2, reconnected: false }], ['notListening'], ['listening', { attempts: 2, reconnected: true }]])

    await notifier.stop()
  })

  it('emits no connection events once stopped', async function () {
    const { db, session } = listeningDb()
    const notifier = new Notifier(db, fakeManager, config)
    const seen = recordConnectionEvents(notifier)

    await notifier.start()
    await notifier.stop()
    session.onDisconnect()
    session.onReconnect()
    const established = ['listening', { attempts: 1, reconnected: false }]
    expect(seen).toEqual([established])

    // stop() during an outage: the reconnect that lands afterwards is not reported, and a new
    // start() does not inherit the outage.
    await notifier.start()
    session.onDisconnect()
    const { onReconnect: staleReconnect } = session
    await notifier.stop()
    await notifier.start()
    staleReconnect()
    expect(seen).toEqual([established, established, ['notListening'], established])

    await notifier.stop()
  })

  it('emits an error when a connection event listener throws', async function () {
    const { db, session } = listeningDb()
    let fetches = 0
    const manager = { ...fakeManager, forceFetchLnWorkers () { fetches++ } }
    const notifier = new Notifier(db, manager, config)

    const errors: any[] = []
    notifier.on('error', e => errors.push(e.message))
    notifier.on('notListening', () => { throw new Error('notListening listener') })
    notifier.on('listening', ({ reconnected }) => { if (reconnected) throw new Error('listening listener') })

    await notifier.start()

    expect(() => session.onDisconnect()).not.toThrow()
    expect(() => session.onReconnect()).not.toThrow()
    expect(errors).toEqual(['notListening listener', 'listening listener'])
    expect(fetches).toBe(2)

    await notifier.stop()
  })
})

// Hands the test the callbacks the notifier gave the latest listen() call. Like a real adapter, it
// calls onReconnect for the initial subscribe.
function listeningDb () {
  const session = { onReconnect: () => {}, onDisconnect: () => {} }
  const db = fakeDb({
    listen: async (_channel, _onNotification, onReconnect, onDisconnect) => {
      Object.assign(session, { onReconnect, onDisconnect })
      onReconnect()
      return { close: async () => {} }
    }
  })

  return { db, session }
}

function recordConnectionEvents (notifier: Notifier) {
  const seen: unknown[][] = []
  for (const event of ['listening', 'notListening']) {
    notifier.on(event, (...args) => seen.push([event, ...args]))
  }
  return seen
}

// Lets the promise chain a retry timer starts run to completion.
async function flush () {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
}
