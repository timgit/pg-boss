import EventEmitter from 'node:events'
import type Manager from './manager.ts'
import * as plans from './plans.ts'
import type * as types from './types.ts'
import { emitAndPersistWarning } from './warning.ts'

const events = {
  error: 'error',
  warning: 'warning',
  listening: 'listening'
}

const WARNING_TYPE = 'listen_notify_unavailable'

// Backoff between attempts to establish the listener: 1s doubling to 30s, as db.listen() uses
// when an established listener reconnects.
const RETRY_BASE_MS = 1000
const RETRY_MAX_MS = 30000

// Owns the LISTEN/NOTIFY listener lifecycle. A NOTIFY is only ever a latency hint: it
// wakes workers so they run their normal locking fetch sooner than the polling interval
// If the database or adapter has no LISTEN, fall back to polling after emitting a warning.
// If establishing the listener fails (a database waking from scale-to-zero, a network not
// yet up, PgBouncer transaction pooling), workers poll while it is retried with backoff until
// it is established or the instance stops. db.listen() reconnects a listener on its own once
// it has been established, but not one that never was.
class Notifier extends EventEmitter implements types.EventsMixin {
  events = events
  #db: types.IDatabase
  #manager: Manager
  #config: types.ResolvedConstructorOptions
  #handle: types.ListenHandle | null = null
  #stopped = true
  #retryTimer: types.ClockTimer | null = null
  #attempts = 0
  // Bumped by stop(), so an attempt still in flight from before it cannot install its handle
  // after a later start().
  #generation = 0

  constructor (db: types.IDatabase, manager: Manager, config: types.ResolvedConstructorOptions) {
    super()
    this.#db = db
    this.#manager = manager
    this.#config = config
  }

  // True only once the listener handle is established. False before start(), when the
  // database doesn't support LISTEN, while establishing it fails and is retried, and after
  // stop(). Workers read this to decide between the relaxed notify polling interval and the
  // fallback.
  get available (): boolean {
    return this.#handle !== null
  }

  async start () {
    if (!this.#stopped) return
    this.#stopped = false

    // Some backends (e.g. CockroachDB) don't implement LISTEN/NOTIFY at all. Skip the
    // listener there even when useListenNotify was requested; polling still runs.
    if (this.#config.noListenNotify) {
      this.emit(events.warning, {
        message: `useListenNotify is not supported on the ${this.#config.backend} backend. Continuing with polling only.`,
        data: { type: WARNING_TYPE, backend: this.#config.backend }
      })
      return
    }

    if (typeof this.#db.listen !== 'function') {
      this.emit(events.warning, {
        message: 'useListenNotify is enabled but the database connection does not support LISTEN/NOTIFY. Continuing with polling only.',
        data: { type: WARNING_TYPE }
      })
      return
    }

    await this.#listen(this.#generation)
  }

  // One attempt. The first runs inside start(), so start() resolves once it has succeeded or
  // failed; later ones run from the retry timer. Rejects only if an event listener throws.
  async #listen (generation: number) {
    const current = () => !this.#stopped && generation === this.#generation

    this.#attempts++

    let handle: types.ListenHandle

    try {
      // Resolve the channel literal once from the shared SQL expression. LISTEN cannot take
      // an expression, so the listener needs the concrete name; the producer inlines the
      // same expression, so both sides always agree.
      const { rows } = await this.#db.executeSql(`SELECT ${plans.notifyChannelSql(this.#config.schema)} AS channel`)
      const channel = rows[0].channel

      handle = await this.#db.listen!(
        channel,
        payload => this.#manager.notifyQueue(payload),
        () => this.#manager.forceFetchLnWorkers()
      )
    } catch (err: any) {
      if (!current()) return

      // Warned once per start(), not on every retry. Persisted, unlike the two above: those
      // restate the configuration on every start, and this one is a failure the database or
      // the network caused.
      if (this.#attempts === 1) {
        await emitAndPersistWarning({
          emitter: this,
          db: this.#db,
          schema: this.#config.schema,
          persistWarnings: this.#config.persistWarnings,
          warningEvent: events.warning,
          errorEvent: events.error
        }, WARNING_TYPE, 'Failed to start LISTEN/NOTIFY listener. Polling until a retry establishes it.', { type: WARNING_TYPE, instance: this.#manager.instanceId, error: err?.message })
      }

      if (current()) this.#scheduleRetry(generation)
      return
    }

    // stop() ran while this attempt was in flight.
    if (!current()) {
      await this.#close(handle)
      return
    }

    this.#handle = handle
    this.emit(events.listening, { attempts: this.#attempts })
  }

  #scheduleRetry (generation: number) {
    if (this.#retryTimer) return

    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(this.#attempts - 1, 5))

    this.#retryTimer = this.#config.clock.setTimeout(() => {
      this.#retryTimer = null
      this.#listen(generation).catch(err => this.emit(events.error, err))
    }, delay)
  }

  async #close (handle: types.ListenHandle) {
    try {
      await handle.close()
    } catch (err) {
      this.emit(events.error, err)
    }
  }

  async stop () {
    if (this.#stopped) return
    this.#stopped = true
    this.#attempts = 0
    this.#generation++

    if (this.#retryTimer) {
      this.#config.clock.clearTimeout(this.#retryTimer)
      this.#retryTimer = null
    }

    if (this.#handle) {
      const handle = this.#handle
      this.#handle = null
      await this.#close(handle)
    }
  }
}

export default Notifier
