import EventEmitter from 'node:events'
import type Manager from './manager.ts'
import * as plans from './plans.ts'
import type * as types from './types.ts'
import { listenRetryDelayMs } from './tools.ts'
import { emitAndPersistWarning, emitWarning, WARNING_TYPES } from './warning.ts'

const events = {
  error: 'error',
  warning: 'warning',
  listening: 'listening',
  notListening: 'notListening'
}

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
  // Bumped by stop(). An attempt still in flight from before it can't install its handle after a
  // later start().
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
      emitWarning(this, WARNING_TYPES.listen_notify_unavailable,
        `useListenNotify is not supported on the ${this.#config.backend} backend. Continuing with polling only.`,
        { type: WARNING_TYPES.listen_notify_unavailable, backend: this.#config.backend }
      )
      return
    }

    if (typeof this.#db.listen !== 'function') {
      emitWarning(this, WARNING_TYPES.listen_notify_unavailable,
        'useListenNotify is enabled but the database connection does not support LISTEN/NOTIFY. Continuing with polling only.',
        { type: WARNING_TYPES.listen_notify_unavailable }
      )
      return
    }

    await this.#listen(this.#generation)
  }

  // One attempt. The first runs inside start(), which resolves once it has succeeded or failed.
  // Later attempts run from the retry timer. Rejects only if an event listener throws.
  async #listen (generation: number) {
    const current = () => !this.#stopped && generation === this.#generation

    this.#attempts++

    let handle: types.ListenHandle
    // True from the loss of an established session until LISTEN succeeds again. Failed reconnect
    // attempts in between belong to the same outage.
    let disconnected = false

    try {
      // Resolve the channel literal once from the shared SQL expression. LISTEN can't take an
      // expression and needs the concrete name. The producer inlines the same expression, which
      // keeps both sides on one channel.
      const { rows } = await this.#db.executeSql(`SELECT ${plans.notifyChannelSql(this.#config.schema)} AS channel`)
      const channel = rows[0].channel

      handle = await this.#db.listen!(
        channel,
        payload => this.#manager.notifyQueue(payload),
        () => {
          this.#manager.forceFetchLnWorkers()
          // The first subscribe calls this before there is a handle, and is reported below. Later calls
          // are reconnects. An adapter that can't detect the loss (Bun) reports only those.
          if (!this.#handle || !current()) return
          disconnected = false
          this.#emitConnectionEvent(events.listening, { attempts: this.#attempts, reconnected: true })
        },
        () => {
          if (disconnected || !current()) return
          disconnected = true
          this.#emitConnectionEvent(events.notListening)
        }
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
          errorEvent: events.error
        }, WARNING_TYPES.listen_notify_unavailable, 'Failed to start LISTEN/NOTIFY listener. Polling until a retry establishes it.', { type: WARNING_TYPES.listen_notify_unavailable, instance: this.#manager.instanceId, error: err?.message })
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
    this.emit(events.listening, { attempts: this.#attempts, reconnected: false })
  }

  // The db adapter calls this from its reconnect logic, where a throw from an event listener would
  // read as a failed connection. It is emitted as an error instead.
  #emitConnectionEvent (event: string, data?: types.ListeningEvent) {
    try {
      this.emit(event, ...(data ? [data] : []))
    } catch (err) {
      this.emit(events.error, err)
    }
  }

  #scheduleRetry (generation: number) {
    if (this.#retryTimer) return

    const delay = listenRetryDelayMs(this.#attempts - 1)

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
