import * as plans from './plans.ts'
import type { Clock, IDatabase, VersionRowLockedError, VersionRowLockHolder } from './types.ts'

export type VersionRowPass = VersionRowLockedError['passes'][number]

const REPORT_AFTER_MS = 30_000
const REPORT_EVERY_MS = 60_000

/**
 * Tracks how long another session has kept this instance's passes off the version row.
 *
 * A claim that skips a locked row raises nothing, and a session left open on the row would stop the
 * passes in silence. One tracker serves every pass of an instance, which makes it one error and not
 * one per pass.
 */
export class VersionRowLock {
  readonly #db: IDatabase
  readonly #schema: string
  readonly #clock: Clock
  readonly #blockedSince = new Map<VersionRowPass, number>()
  #reportedAt: number | null = null

  constructor (db: IDatabase, config: { schema: string, clock: Clock }) {
    this.#db = db
    this.#schema = config.schema
    this.#clock = config.clock
  }

  /** The pass got an answer from the row, or isn't running. */
  clear (pass: VersionRowPass): void {
    this.#blockedSince.delete(pass)
    if (this.#blockedSince.size === 0) this.#reportedAt = null
  }

  /**
   * The pass was due and found the row locked. Resolves with an error when it is time to report it.
   *
   * A pass on a long interval can be late by that much before it matters, and names its interval. Cron
   * doesn't, because it only looks back 60 seconds.
   */
  async blocked (pass: VersionRowPass, intervalSeconds = 0): Promise<VersionRowLockedError | null> {
    const now = this.#clock.now()
    const since = this.#blockedSince.get(pass) ?? now
    this.#blockedSince.set(pass, since)

    if (now - since < Math.max(REPORT_AFTER_MS, intervalSeconds * 1000)) return null
    if (this.#reportedAt !== null && now - this.#reportedAt < REPORT_EVERY_MS) return null

    // Before the query, because the other passes ask while it runs.
    this.#reportedAt = now

    const passes = [...this.#blockedSince.keys()]
    const blockedSeconds = Math.round((now - Math.min(...this.#blockedSince.values())) / 1000)
    const holder = await this.#findHolder()

    return Object.assign(new Error(this.#message(passes, blockedSeconds, holder)), {
      code: 'PGBOSS_VERSION_ROW_LOCKED' as const,
      passes,
      blockedSeconds,
      holder
    })
  }

  // A failure here must not replace the error it was going to describe.
  async #findHolder (): Promise<VersionRowLockHolder | null> {
    try {
      const { rows } = await this.#db.executeSql(plans.getVersionRowHolder(this.#schema))
      return rows[0] ?? null
    } catch {
      return null
    }
  }

  #message (passes: VersionRowPass[], blockedSeconds: number, holder: VersionRowLockHolder | null): string {
    const names = passes.length > 1 ? `${passes.slice(0, -1).join(', ')} and ${passes.at(-1)} passes` : `${passes[0]} pass`
    const parts = [
      `pg-boss can't run its ${names} because another session has locked the ${this.#schema}.version row for ${blockedSeconds} seconds.`
    ]

    if (holder) {
      const state = holder.state ? `, state "${holder.state}"` : ''
      const age = holder.xactSeconds != null ? `, in a transaction open for ${holder.xactSeconds} seconds` : ''
      parts.push(`It is held by pid ${holder.pid} (application "${holder.applicationName ?? ''}", user "${holder.userName ?? ''}")${state}${age}.`)
    }

    if (passes.includes('cron')) parts.push("Scheduled jobs aren't sent until the lock is released.")

    parts.push(holder
      ? `End that transaction, or end its session with: SELECT pg_terminate_backend(${holder.pid})`
      : `The session wasn't identified. To find it, run: ${plans.findVersionRowSessions(this.#schema)}`)

    return parts.join(' ')
  }
}
