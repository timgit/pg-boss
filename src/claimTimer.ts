import { isAttachable } from './clock.ts'
import * as plans from './plans.ts'
import type { Clock, ClockTimer } from './types.ts'

/**
 * Whether the version row claims pass over a locked row. Not under a test clock: a pass that comes
 * back a second later would shift that pass in some runs of a test, and a test has no slow commit to
 * pass over.
 */
export function versionClaimSkipLocked (config: { backend?: string, noSkipLocked?: boolean, clock: Clock }): boolean {
  return plans.claimSkipLocked(config.backend, config.noSkipLocked) && !isAttachable(config.clock)
}

/**
 * Whether a claim went through, as the driver in front of this instance hands the column
 * back: a boolean from anything that parses one, and its text or an integer from an adapter over a
 * backend that speaks JSON.
 *
 * Read liberally on purpose. The two ways to be wrong are not worth the same: a `true` read as
 * `false` leaves this instance believing it never wins the claim, so a single-instance deployment
 * runs no pass at all and no schedule ever fires. The other way costs a pass that another instance
 * also ran, whose occurrences the throttle slot collapses into the one job they would have been.
 */
export function claimTaken (value: unknown): boolean {
  if (typeof value === 'string') {
    return ['true', 't', '1'].includes(value.toLowerCase())
  }

  return value === true || value === 1
}

/**
 * How long after a row comes due a refused claim tries for it: a quarter of the interval, capped at
 * a second.
 */
export function claimBeat (intervalMs: number): number {
  return Math.min(1000, intervalMs / 4)
}

/**
 * The timer behind an interval claim, anchored to the claim instead of to a fixed grid.
 *
 * An interval claim is a conditional UPDATE that only goes through when the row it stamps is at
 * least `seconds` old by the server's clock, so exactly one instance in a deployment runs the pass
 * per interval (see plans.trySetTimestamp). Every instance tries on a timer of its own.
 *
 * setInterval schedules the next tick from a grid fixed before the callback runs, while the row is
 * stamped when the UPDATE reaches the server - a moment later by however long the pool wait, the
 * round trip and the plan took. The two do not move together. When a tick's statement lands faster
 * than the previous tick's did, the two stamps come out closer together than the period, the claim
 * is refused, and the pass after it is a whole interval late. Measured on an idle Linux box that is
 * 4 of 19 ticks at a 45-second period, all of them between 44.990 and 44.998 seconds old, and a
 * quarter of the queue monitor's passes at its defaults. For the cron pass a lost claim is a
 * 90-second gap against a 60-second due window, and the occurrences inside it are never sent.
 *
 * Anchoring removes the mismatch rather than tolerating it: the next attempt is scheduled once the
 * claim has been stamped, so the gap between two stamps is the period plus one round trip rather
 * than the period minus the difference between two of them. It can only ever come out long, never
 * short, which is the direction that costs nothing - a pass never runs before its interval is up.
 *
 * Note what does not appear here: a clock. The claim compares two timestamps that the server wrote,
 * so the client's clock is already absent from it and skew between the two cancels exactly. There
 * is nothing for a skew correction to correct, which is why the fix is in when the attempt is made
 * rather than in what it is measured against.
 *
 * `anchor()` is what a pass calls once its claim has been stamped, and it takes a wait of its own
 * for the pass that knows when the row it was refused by comes due. A pass that returns without ever
 * reaching its claim - stopped, already working, an error on the way in - is re-armed from the end
 * of the callback instead, so the chain cannot die on a path that never anchored it.
 */
export class ClaimTimer {
  readonly #clock: Clock
  readonly #ms: number
  readonly #fn: () => Promise<void>

  #handle: ClockTimer | undefined
  #due = 0
  #stopped = true
  #anchored = false

  constructor (clock: Clock, seconds: number, fn: () => Promise<void>) {
    this.#clock = clock
    this.#ms = seconds * 1000
    this.#fn = fn
  }

  start (): void {
    if (!this.#stopped) return

    this.#stopped = false
    this.#arm()
  }

  stop (): void {
    this.#stopped = true
    this.#disarm()
  }

  /**
   * Re-anchors the next attempt to now, because the claim this timer drives has just been stamped.
   *
   * Called whether the claim was won or lost. A winner needs its next attempt to fall an interval
   * after its own stamp. A loser has two phases it could take, and which one it takes is not a
   * matter of taste: measured from its own failure it comes back an interval later, which is up to
   * a whole interval after the row is next due, and that is the deployment's spacing the moment the
   * instance holding the claim stops. A caller that knows when the row comes due passes that wait
   * in `ms` instead. See Timekeeper.onCron(), which is the one claim where the difference costs
   * work rather than latency.
   */
  anchor (ms: number = this.#ms): void {
    if (this.#stopped) return

    this.#anchored = true
    this.#arm(ms)
  }

  /**
   * Tries again after a beat, for a claim that was due and found the row locked. The lock lasts as
   * long as one commit, and it may belong to a claim for another pass.
   */
  retry (): void {
    this.anchor(claimBeat(this.#ms))
  }

  #arm (ms: number = this.#ms): void {
    this.#disarm()

    if (this.#stopped) return

    this.#due = this.#clock.now() + ms
    this.#wait(ms)
  }

  // Node's timers run on the monotonic clock and can fire a millisecond short of the wall clock the
  // claim is measured on. Against a server whose now() has millisecond resolution and sits in the
  // same process (PGlite), a reply inside the millisecond it was stamped leaves no round trip to
  // absorb that, and the claim is refused. Waiting out the remainder keeps the attempt from landing
  // before the wall clock says the wait is over.
  #wait (ms: number): void {
    this.#handle = this.#clock.setTimeout(() => {
      const remaining = this.#due - this.#clock.now()

      if (remaining > 0) {
        this.#wait(remaining)
      } else {
        this.#run()
      }
    }, ms)
  }

  #disarm (): void {
    if (this.#handle !== undefined) {
      this.#clock.clearTimeout(this.#handle)
      this.#handle = undefined
    }
  }

  async #run (): Promise<void> {
    this.#handle = undefined
    this.#anchored = false

    // Not caught. Every pass this drives ends its own catch in an error event, so the only rejection
    // that reaches here is one that could not be reported (an error event with nothing listening,
    // which EventEmitter throws on). That rejection belongs to the process, as it did when these ran
    // on setInterval. A timer that turned it into anything else would invent a failure mode for the
    // host to handle. The finally block arms the next attempt whether the pass resolved or not.
    try {
      await this.#fn()
    } finally {
      // A pass that reached its claim already armed the next attempt through anchor(); this is the
      // path for one that did not, including one that threw.
      if (!this.#anchored) this.#arm()
    }
  }
}
