import { CronDate, type CronExpression, CronExpressionParser } from 'cron-parser'
import assert from 'node:assert'
import { randomUUID } from 'node:crypto'
import EventEmitter from 'node:events'

import * as Attorney from './attorney.ts'
import { ClaimTimer } from './claimTimer.ts'
import type Manager from './manager.ts'
import * as plans from './plans.ts'
import { isRrule, latestOccurrenceBefore, occurrencesInWindow, rruleWalker, assertRrule, assertRruleSends } from './rrule.ts'
import { assertTimezone } from './timezone.ts'
import { claimInterval, delay, toJsonText } from './tools.ts'
import * as types from './types.ts'
import { emitAndPersistWarning, type WarningContext } from './warning.ts'

export const QUEUES = {
  SEND_IT: '__pgboss__send-it'
}

const EVENTS = {
  error: 'error',
  schedule: 'schedule',
  warning: 'warning'
}

const WARNINGS = {
  CLOCK_SKEW: {
    message: 'Warning: Clock skew between this instance and the database server. This will not break scheduling, but is emitted any time the skew exceeds 60 seconds.'
  }
}

const WARNING_TYPES = {
  CLOCK_SKEW: 'clock_skew',
  INVALID_SCHEDULE: 'invalid_schedule'
} as const

// previewSchedule() defaults and ceilings. The count ceiling is not a database limit, since the walk
// is pure cron-parser arithmetic, but an unbounded count on a per-second expression is a foot-gun.
// A caller that genuinely wants more can page by passing the last occurrence back as `from`.
const PREVIEW_DEFAULT_COUNT = 5

/** Exported so a caller building a form or an HTTP parameter around the ceiling reads it here. */
export const PREVIEW_MAX_COUNT = 1000

// Count is the wrong budget on its own, because occurrences are not equally priced: 1000 of a
// per-second expression cost about 8ms, 1000 of '0 0 1 1 *' about 160ms, and 1000 of '0 0 29 2 *'
// about 6 seconds, since each next() on a sparse expression searches years of candidate dates. The
// walk is synchronous, so those 6 seconds are 6 seconds of blocked event loop for every worker
// poll, cron tick and heartbeat in the process. Bounding wall clock as well caps that at a second
// while leaving the full documented count reachable for any expression that is not pathological.
const PREVIEW_TIME_BUDGET_MS = 1000

// What a release before 12.40 puts on the send-it queue, which the pass drains. `key` identifies
// the schedule row the occurrence came from, so the handler can record the job it produced. `slot` is the throttle slot that
// occurrence was filed in, which is how the handler tells a catch-up run from the due one it can
// arrive beside and records the later of the two. Both are absent on rows written by an instance
// older than 12.31.0, and `slot` is absent on a cron occurrence in the due window written by an
// instance on a release that filed it from insert time, so the handler treats them as optional
// rather than required.
type ScheduledRequest = types.Request & { key?: string, slot?: string }

// One schedule occurrence that produced a job, as handed to plans.setScheduleLastJobIds. camelCase
// to match the recordset column list the plan quotes, which is how every other JSON payload crossing
// into SQL is shaped.
type FiredSchedule = { name: string, key: string, jobId: string }

// A schedule as a lease caches it: the row, the job fields send() would resolve from its data and
// options, and for one sent every second its expression parsed once. `nextSlot` is the schedule's
// singletonNextSlot, which the cron statement cannot apply on its own.
type CursorSchedule = {
  schedule: types.Schedule,
  id: string,
  second: boolean,
  interval: CronExpression | null,
  job: Record<string, unknown>,
  notify: boolean,
  nextSlot: boolean
}

// A job the cron statement sends for a schedule. `occurrence` is what the statement compares with
// the cursor. A minute-precision job also names the throttle slot its occurrence falls in, which is
// what the rolling-upgrade bridge files it under.
type CursorJob = { occurrence: Date, slot: string | null }

// What one schedule sends in a cron statement: its jobs, and the cursor value it moves to, which is
// the newest occurrence they cover unless a gap under `skip` moves it with none.
type CursorSend = { entry: CursorSchedule, jobs: CursorJob[], through: number }

// Schedules per cron statement, which bounds its size and the row locks it holds.
const SEND_CHUNK = 500

// How much of send-it one pass forwards, as batches of jobs.
const SEND_IT_DRAIN_BATCH_SIZE = 50
const SEND_IT_DRAIN_BATCHES = 20

const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000

// How far a repeated local time can sit from the change that repeats it. No zone goes back by more
// than two hours.
const REPEAT_REACH_MS = 3 * 60 * 60 * 1000

// How long an occurrence stays due, and the width of the throttle slot a forwarded job is filed in.
// One value because the two have to agree: a window wider than the slot lets two slots claim the
// same occurrence and send it twice, and a slot wider than the window collapses two occurrences a
// window apart into one job.
const OCCURRENCE_WINDOW_SECONDS = 60

/** The policy names, for the check schedule() performs and the one the pass performs. */
const MISSED_POLICIES = Object.values(plans.SCHEDULE_MISSED_POLICIES)
const PRECISIONS = Object.values(plans.SCHEDULE_PRECISIONS)

/**
 * The singleton key a forwarded occurrence is filed under, which is what keeps two instances
 * sending the same occurrence from creating two jobs.
 *
 * The name's own underscores are escaped rather than the pair concatenated raw: underscores are
 * legal in both halves, so `${name}__${key}` collapsed ('report_', 'daily') and ('report', '_daily')
 * onto one key and the 60-second singleton then dropped whichever occurrence lost the race. With
 * the name escaped the first unescaped underscore can only be the separator, so the pair is
 * recoverable from the string, and `\` is outside the charset assertObjectName and assertKey allow
 * on either half, so the escape cannot collide with a name that contains one.
 *
 * A JSON pair would be injective too, and different from the key every release before this one
 * wrote for every schedule there is. The two formats do not collide with each other, so a rolling
 * upgrade would put an old pass and a new pass on the same occurrence and both jobs would survive
 * the singleton. This form is byte-identical to the old key for every name that carries no
 * underscore, so the only keys that move are the ones already colliding today.
 */
function occurrenceKey (name: string, key: string): string {
  return `${name.replaceAll('_', '\\_')}__${key}`
}

/** What a schedule has come due for, and the format its expression was read in to find out. */
type DueOccurrences = { kind: types.ScheduleKind, occurrences: Date[] }

/**
 * The throttle slot an instant falls in, as the timestamp the insert files a job under.
 *
 * `singleton_on` is a timestamp without a zone holding UTC wall time, which is what the insert's own
 * slot expression computes from `now()` for a cron occurrence, so a slot measured here is rendered
 * in the same terms.
 */
function throttleSlot (instant: Date, widthSeconds = OCCURRENCE_WINDOW_SECONDS): string {
  const width = widthSeconds * 1000

  return new Date(Math.floor(instant.getTime() / width) * width).toISOString().replace('T', ' ').slice(0, 19)
}

/**
 * Whether a schedule is evaluated every second rather than by the pass alone: it asks for
 * `precision: 'second'`, and its expression's seconds field, as cron-parser reads it, names
 * anything other than 0.
 *
 * Opt-in, because `schedule()` has always stored 6-placeholder expressions and sent them a job a
 * minute. Reading the seconds field alone would turn a stored `* * * * * *` from 1,440 jobs a day
 * into 86,400 on upgrade.
 *
 * Read off the parsed field rather than by counting placeholders, so an alias is judged by what it
 * expands to (`@secondly` is every second) and a 6-placeholder expression whose seconds field is 0
 * stays with the pass: every occurrence it has is on :00, where the minute slot and the second slot
 * name the same instant, so the pass already sends it once. Keeping those with the pass keeps the
 * per-second evaluation, and the rolling upgrade a second-wide slot is exposed to, to the
 * expressions that need it. An expression that does not parse as cron stays with the pass, which
 * is every rule, since no cron field contains `=`, `:` or `;`, and every row the pass warns about.
 */
function isSecondCron (expression: string, options: types.ScheduleOptions | undefined): boolean {
  if (options?.precision !== plans.SCHEDULE_PRECISIONS.second) {
    return false
  }

  try {
    const seconds = CronExpressionParser.parse(expression, { strict: false }).fields.second.values

    return !(seconds.length === 1 && seconds[0] === 0)
  } catch {
    return false
  }
}

/**
 * Every occurrence of a cron expression in (after, until], oldest first, read with cronMatches().
 *
 * Each second of the range is asked about. Walking with prev() looks past the oldest occurrence for
 * the one before it. When that one is a time the clocks skipped, as `30 30 0 * * *` has in
 * America/Havana, prev() throws for up to a day, and the occurrences found on the way go with it.
 * The cost follows the range, and a caller keeps it to the due window.
 */
function cronOccurrencesBetween (interval: CronExpression, tz: string, after: number, until: number): Date[] {
  const span = repeatedSpan(tz, after - REPEAT_REACH_MS, until)
  const found: Date[] = []

  for (let second = Math.floor(after / 1000) + 1; second * 1000 <= until; second++) {
    const instant = new Date(second * 1000)

    if (cronMatches(interval, instant, span)) {
      found.push(instant)
    }
  }

  return found
}

/**
 * The latest occurrence before `cursor`, the date the interval was parsed at, read with
 * cronMatches().
 *
 * prev() reads a repeated hour differently across cron-parser versions. 5.10.7 and later step over
 * the second copy for an expression that restricts the hour. 5.10.6 steps from a second copy past
 * its earlier twin when the clocks go back by other than an hour. The repeated span near each
 * occurrence is therefore read here without prev(). A second copy the expression keeps sits within
 * two hours after the occurrence prev() returns, because its earlier twin matches too. A second
 * copy it sends once gives way to the latest match in the first copy, which holds at least its twin.
 */
function previousOccurrence (interval: CronExpression, tz: string, cursor: number): Date {
  for (;;) {
    const occurrence = interval.prev().toDate()
    const time = occurrence.getTime()
    const span = repeatedSpan(tz, time - REPEAT_REACH_MS, Math.min(cursor, time + REPEAT_REACH_MS))

    if (span !== null && keepsRepeatedHour(interval)) {
      const later = latestMatchIn(interval, span, Math.max(span.start, time + 1), Math.min(span.end, cursor))

      if (later !== null) return later
    }

    if (cronMatches(interval, occurrence, span)) return occurrence

    if (span !== null && time >= span.start && time < span.end) {
      const first = latestMatchIn(interval, span, time - span.shift, Math.min(span.start, cursor))

      if (first !== null) return first
    }

    cursor = time
  }
}

/**
 * The latest occurrence of a cron expression in (after, until], walking forwards, for a range that
 * prev() cannot read back across. The forward walk moves a skipped time's occurrence into the hour
 * the clocks landed on, which the expression does not name. cronMatches() leaves that one out, as
 * the backward read does. next() returns a repeated local time once, and the second copy of a
 * repeated hour in the range is scanned after the walk.
 */
function latestOccurrenceForward (expression: string, tz: string, after: number, until: number): Date | null {
  const interval = CronExpressionParser.parse(expression, { tz, strict: false, currentDate: new Date(after) })
  const span = repeatedSpan(tz, after - REPEAT_REACH_MS, until)
  let latest: Date | null = null

  for (;;) {
    const occurrence = interval.next().toDate()

    if (occurrence.getTime() > until) break

    if (cronMatches(interval, occurrence, span)) {
      latest = occurrence
    }
  }

  if (span !== null && keepsRepeatedHour(interval)) {
    const from = Math.max(span.start, (latest?.getTime() ?? after) + 1)

    return latestMatchIn(interval, span, from, Math.min(span.end, until + 1)) ?? latest
  }

  return latest
}

/**
 * The second copy of a local time span the clocks went back over: [start, end) shows the same
 * local times as [start - shift, start).
 */
type RepeatedSpan = { start: number, end: number, shift: number }

/**
 * The repeated span of a change in (from, to] that sets the clocks back, or null when the offset
 * in force at `to` is not lower than at `from`. The range is short enough to hold one change at
 * most.
 */
function repeatedSpan (tz: string, from: number, to: number): RepeatedSpan | null {
  const offset = (time: number) => new CronDate(time, tz).getUTCOffset()
  const before = offset(from)
  const after = offset(to)

  if (before <= after) return null

  let lo = Math.floor(from / 1000)
  let hi = Math.ceil(to / 1000)

  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)

    if (offset(mid * 1000) === before) lo = mid
    else hi = mid
  }

  const shift = (before - after) * MINUTE_MS

  return { start: hi * 1000, end: hi * 1000 + shift, shift }
}

/**
 * Whether a cron expression sends at an instant. The second copy of a repeated local time is
 * judged by its earlier twin, which shows the same local time, and only when the expression keeps
 * the repeated hour. cron-parser reads that second copy differently across versions. Its earlier
 * twin reads the same on all of them.
 */
function cronMatches (interval: CronExpression, instant: Date, span: RepeatedSpan | null): boolean {
  const time = instant.getTime()

  if (span === null || time < span.start || time >= span.end) {
    return interval.includesDate(instant)
  }

  return keepsRepeatedHour(interval) && interval.includesDate(new Date(time - span.shift))
}

/**
 * The latest instant in [from, to) that cronMatches() keeps, or null. Instants are read a minute
 * apart from the span's start, or a second apart for an expression that names seconds.
 */
function latestMatchIn (interval: CronExpression, span: RepeatedSpan, from: number, to: number): Date | null {
  const { second } = interval.fields
  const step = second.values.length === 1 && second.values[0] === 0 ? MINUTE_MS : 1000

  for (let time = span.start + (Math.ceil((to - span.start) / step) - 1) * step; time >= from; time -= step) {
    const instant = new Date(time)

    if (cronMatches(interval, instant, span)) return instant
  }

  return null
}

/**
 * Whether an expression sends at both copies of a repeated local time. It does when it names every
 * hour, or names multiple minutes across multiple hours. Any other expression is a time of day,
 * which sends at the first copy only.
 *
 * Multiple minutes across multiple hours make a run. Sending once would leave
 * `0,15,30,45 0-3 * * *` sending nothing for an hour and a quarter. A run reads both copies, as a
 * `FREQ=MINUTELY` rule does, and previewSchedule(), walking forwards, can list fewer than the pass
 * sends.
 */
function keepsRepeatedHour (interval: CronExpression): boolean {
  const { hour, minute } = interval.fields

  return hour.values.length === 24 || (hour.values.length > 1 && minute.values.length > 1)
}

/**
 * Whether the cron claim went through, as the driver in front of this instance hands the column
 * back: a boolean from anything that parses one, and its text or an integer from an adapter over a
 * backend that speaks JSON.
 *
 * Read liberally on purpose. The two ways to be wrong are not worth the same: a `true` read as
 * `false` leaves this instance believing it never wins the claim, so a single-instance deployment
 * runs no pass at all and no schedule ever fires. The other way costs a pass that another instance
 * also ran, whose occurrences the throttle slot collapses into the one job they would have been.
 */
function claimTaken (value: unknown): boolean {
  if (typeof value === 'string') {
    return ['true', 't', '1'].includes(value.toLowerCase())
  }

  return value === true || value === 1
}

// CockroachDB runs SERIALIZABLE, where two cron statements racing on one schedule fail one with a
// retry error instead of leaving it zero rows. The winner sent the occurrences, so the loser drops
// its statement as Postgres would.
function lostRace (err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === '40001'
}

/**
 * A timestamp column as the driver in front of this instance hands it back: node-postgres parses
 * one into a Date, an adapter over a backend that speaks JSON hands back the string it was sent,
 * and an application sharing its pool may have installed a pg-types parser of its own. An object is
 * read by its epochMilliseconds (Temporal.Instant) or by what valueOf answers with (Luxon, Moment
 * and Day.js all coerce to epoch milliseconds that way). Never `new Date(value)` on an object:
 * Temporal.Instant throws from valueOf, which is why the fallback reads it behind a guard instead.
 * Null for anything that names no instant, which is what an absent column reads as.
 */
function toTime (value: unknown): number | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.getTime()
  }

  if (typeof value === 'string' || typeof value === 'number') {
    const time = new Date(value).getTime()

    return Number.isNaN(time) ? null : time
  }

  if (typeof value === 'object' && value !== null) {
    // Both reads are inside the guard. epochMilliseconds is a getter on the types that have it, and
    // a wrapper is free to brand-check or validate in one, so reading it is as able to throw as
    // valueOf is. Either way a value this pass cannot make an instant of has to read as no instant
    // rather than take the whole cron pass down with it.
    try {
      const epoch = (value as { epochMilliseconds?: unknown }).epochMilliseconds

      if (typeof epoch === 'number' && Number.isFinite(epoch)) {
        return epoch
      }

      // Every other wrapper an application is likely to parse a timestamp into answers valueOf with
      // epoch milliseconds. Read straight off it rather than through `new Date()`: Temporal refuses
      // valueOf by design, and a plain object answers with itself, which is not a number.
      const millis = (value as { valueOf: () => unknown }).valueOf()

      if (typeof millis === 'number' && Number.isFinite(millis)) {
        return millis
      }
    } catch {
      // Nothing here names an instant, which is what an absent column reads as.
    }
  }

  return null
}

/**
 * The catch-up policy a schedule row asks for, which is `skip` for every schedule written before
 * the option existed: a pass sends what the due window holds and nothing else.
 *
 * A value schedule() would have refused can still be on a row, written into the table with SQL or
 * by a release that names a policy this one does not, and reads as `skip` as well. The pass sends
 * what it has always sent rather than picking one of the other two on the row's behalf.
 */
function missedPolicy (options: types.ScheduleOptions | undefined): types.ScheduleMissedPolicy {
  const missed = options?.missed

  return missed !== undefined && MISSED_POLICIES.includes(missed)
    ? missed
    : plans.SCHEDULE_MISSED_POLICIES.skip
}

/**
 * Rejects a catch-up policy no pass would honor, at the one point a caller can be told about it: a
 * value the pass does not recognize reads as `skip`, so a typo left unchecked here is a schedule
 * that silently never catches up on anything.
 */
function assertMissedPolicy (missed: unknown): void {
  // Nullish is "no policy named", which is the default, for the same reason a falsy `tz` is UTC: a
  // value threaded out of a config object or a database column arrives as null rather than absent,
  // and a policy name is never falsy, so nothing a caller could have meant is being read past. The
  // row keeps whatever it was given, and the pass reads it as `skip` either way.
  assert(missed === undefined || missed === null || MISSED_POLICIES.includes(missed as types.ScheduleMissedPolicy),
    `missed must be one of: ${MISSED_POLICIES.join(', ')}`)
}

// Nullish is the default, as for the missed policy. A value no pass recognizes would send a job a
// minute, which is a schedule silently not doing what its caller asked.
function assertPrecision (precision: unknown): void {
  assert(precision === undefined || precision === null || PRECISIONS.includes(precision as types.SchedulePrecision),
    `precision must be one of: ${PRECISIONS.join(', ')}`)
}

/**
 * Parses a cron expression the way the cron pass will evaluate it, mapping cron-parser's failures
 * onto messages that name the input actually at fault. Deliberately reuses cron-parser rather than
 * an independent Intl check, so what schedule() accepts is exactly what the cron pass can evaluate.
 *
 * The expression is checked first, against UTC, so a bad expression reports as one rather than as a
 * time zone problem. That first parse tolerates any zone only because cron-parser validates `tz`
 * lazily: with no reference date it never constructs a CronDate, so a typo like 'America/New_Yrok'
 * survives it. assertTimezone forces that construction and names the zone, which is also what the
 * rrule path judges its zone with, so the two report an unusable one in the same words.
 *
 * The returned interval is the one the caller wants anyway, so the walk costs a single parse.
 */
function parseRecurrence (cron: string, tz: string, currentDate: Date) {
  CronExpressionParser.parse(cron, { tz: 'UTC', strict: false })

  assertTimezone(tz)

  return CronExpressionParser.parse(cron, { tz, strict: false, currentDate })
}

// cron-parser reads an empty expression, and undefined or null, as `* * * * *`, and those are nearly
// always a missing value, not a request to run every minute. Checked before isRrule(), which reads a
// non-string as its string form and would send something like ['FREQ=DAILY'] down the rule path.
function assertExpression (expression: unknown): asserts expression is string {
  assert(typeof expression === 'string' && expression.trim() !== '', 'cron expression must be a non-empty string')
}

/**
 * Validates a recurrence in whichever of the two formats it is written, so previewSchedule() and
 * schedule() reject exactly the same expressions.
 */
function assertRecurrence (expression: string, tz: string, now: Date): void {
  assertExpression(expression)

  if (isRrule(expression)) {
    assertRrule(expression, tz)
  } else {
    parseRecurrence(expression, tz, now)
  }
}

class Timekeeper extends EventEmitter implements types.EventsMixin {
  db: types.IDatabase
  config: types.ResolvedConstructorOptions
  manager: Manager

  private stopped = true
  private cronMonitorTimer: ClaimTimer | null | undefined
  private skewMonitorTimer: types.ClockTimer | null | undefined
  private _timekeeping: boolean | undefined
  private _checkingSkew = false

  // Rows already warned about, keyed on (name, key, cron, timezone). Unlike every other warning
  // type, an unusable schedule never heals on its own: clock skew converges, a backlog drains, a
  // slow query is a one-off, but a bad row sits there until a human edits it. Warning every pass
  // would persist a row every cronMonitorIntervalSeconds for as long as it stayed broken, a year's
  // worth under the default warningRetentionDays from a single typo. Rebuilt each pass from
  // the rows still broken, so a fixed or deleted schedule drops out and would warn again if it
  // came back.
  private warnedSchedules = new Set<string>()

  // A won cron claim is held as a lease of one cronMonitorIntervalSeconds from the moment it was
  // won: the instance holding it keeps the cron expressions with a seconds field that its pass read,
  // and evaluates them every second until the lease runs out. No other instance reads or evaluates
  // them, so the per-second evaluation is serialized by the claim the way the pass is.
  private secondCronCache: CursorSchedule[] = []
  private leaseUntil = 0
  private secondTickTimer: types.ClockTimer | null | undefined
  private secondTickOrigin = 0
  private _secondTicking = false

  // Per schedule, keyed on [name, key], the cursor value this instance's own last successful
  // statement moved it to. Never ahead of the row, since the cursor only moves forward, so
  // occurrences at or before it need not be sent again. The statement trims anything at or before
  // the live cursor, so a schedule with no hint is read from the due window.
  private cursorHint = new Map<string, number>()

  // Schedules whose statement failed on its own, warned about once until one succeeds.
  private sendWarned = new Set<string>()

  clockSkew = 0
  events = EVENTS

  constructor (db: types.IDatabase, manager: Manager, config: types.ResolvedConstructorOptions) {
    super()

    this.db = db
    this.config = config
    this.manager = manager
  }

  get checkingSkew (): boolean {
    return this._checkingSkew
  }

  get timekeeping (): boolean {
    return !!this._timekeeping
  }

  // The instance's reading of the database clock. previewSchedule() promises the reference point the
  // cron pass evaluates against, so both read it here rather than each repeating the arithmetic.
  // Zero skew until cacheClockSkew() has run, which start() only reaches when the instance was
  // configured with scheduling enabled.
  private get databaseTime (): number {
    return this.config.clock.now() + this.clockSkew
  }

  private get warningContext (): WarningContext {
    return {
      emitter: this,
      db: this.db,
      schema: this.config.schema,
      persistWarnings: this.config.persistWarnings,
      warningEvent: this.events.warning,
      errorEvent: this.events.error
    }
  }

  async start () {
    // As bam and the navigator do. Without it a second start takes a second reading and arms a
    // second cron timer and a second skew chain over the fields holding the first, which stop()
    // then cannot reach. The flag is set before the first await below, which keeps two concurrent
    // calls from both getting through. A start that fails resets it through stop().
    if (!this.stopped) return

    this.stopped = false
    // A restart should re-surface a row nobody has fixed yet
    this.warnedSchedules.clear()
    this.sendWarned.clear()
    this.cursorHint.clear()

    try {
      await this.cacheClockSkew()

      // Releases before 12.40 queue occurrences here during a rolling upgrade.
      // Keep the queue until v13. The cron pass drains it without a worker.
      await this.manager.createQueue(QUEUES.SEND_IT)

      this.cronMonitorTimer = new ClaimTimer(this.config.clock, this.config.cronMonitorIntervalSeconds!, () => this.onCron())
      this.cronMonitorTimer.start()
      this.scheduleSkewMonitor()

      // The grid the per-second evaluation ticks on, armed by a won claim.
      this.secondTickOrigin = this.config.clock.now()
      setImmediate(() => this.onCron())
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  async stop () {
    if (this.stopped) {
      return
    }

    this.stopped = true

    if (this.skewMonitorTimer) {
      this.config.clock.clearTimeout(this.skewMonitorTimer)
      this.skewMonitorTimer = null
    }

    if (this.cronMonitorTimer) {
      this.cronMonitorTimer.stop()
      this.cronMonitorTimer = null
    }

    if (this.secondTickTimer) {
      this.config.clock.clearTimeout(this.secondTickTimer)
      this.secondTickTimer = null
    }

    while (this._timekeeping || this._checkingSkew || this._secondTicking) {
      await delay(10)
    }
  }

  // A tick on a one-second grid measured from start(), chained like the skew monitor so a slow
  // evaluation delays the next one instead of overlapping it. Armed by a won claim and left to lapse
  // once the lease has run out or nothing is cached, so an instance that does not hold the claim,
  // or holds it with nothing cached, does not wake every second. Arming while a tick is pending
  // does nothing, so a claim renewed beside a tick keeps one chain.
  private scheduleSecondTick () {
    if (this.stopped || this.secondTickTimer) return

    const wait = 1000 - ((this.config.clock.now() - this.secondTickOrigin) % 1000)

    this.secondTickTimer = this.config.clock.setTimeout(async () => {
      this.secondTickTimer = null

      try {
        await this.onSecond()
      } finally {
        if (this.config.clock.now() < this.leaseUntil && this.secondCronCache.length > 0) this.scheduleSecondTick()
      }
    }, wait)
  }

  // Files every occurrence of the cached schedules since this instance last evaluated them, while
  // the lease lasts.
  async onSecond () {
    // Outside the try, as in onCron().
    if (this.stopped || this._secondTicking) return

    this._secondTicking = true

    try {
      // A lapsed lease evaluates nothing. The next won claim runs a pass that reads on from where
      // this instance left off, or from the claim of whoever held it last.
      if (this.config.clock.now() >= this.leaseUntil || this.secondCronCache.length === 0) {
        return
      }

      const databaseTime = this.databaseTime
      const sends: CursorSend[] = []

      for (const entry of this.secondCronCache) {
        let send: CursorSend | null

        try {
          send = this.secondSend(entry, databaseTime, null)
        } catch {
          // The pass that cached the row read it the same way and warned about it.
          continue
        }

        if (send !== null) {
          sends.push(send)
        }
      }

      if (sends.length > 0 && !this.stopped) {
        await this.sendCursors(sends)
      }
    } catch (err) {
      this.emit(this.events.error, err)
    } finally {
      this._secondTicking = false
    }
  }

  // The next check is scheduled when the last one has finished, rather than repeating on a fixed
  // period. This is a round trip to the database on a timer nobody is waiting for, so the polite
  // shape is a full interval of quiet between two of them: on an interval, a check that runs long -
  // a stalled connection, a server under load, the conditions that make a skew reading worth having
  // in the first place - has the next one fire on top of it and every one after that queue up
  // behind, which is load arriving exactly when there is least room for it. Chained, a slow check
  // costs its own duration and nothing else.
  //
  // Unlike the interval claims this is not about when the check lands. Nothing is measured against
  // the period, the reading is local to this instance, and a check a few milliseconds either side
  // of ten minutes is the same reading. See ClaimTimer for the timers where the landing matters.
  private scheduleSkewMonitor () {
    this.skewMonitorTimer = this.config.clock.setTimeout(async () => {
      try {
        await this.cacheClockSkew()
      } finally {
        if (!this.stopped) this.scheduleSkewMonitor()
      }
    }, this.config.clockMonitorIntervalSeconds! * 1000)
  }

  async cacheClockSkew () {
    // One at a time. The timer above cannot overlap two of these now that it chains, but this is a
    // public method as well, and stop() waits on the flag below: with two in flight the first to
    // finish would clear it and let stop() return while the second still held a connection.
    if (this._checkingSkew) return

    let skew = 0

    this._checkingSkew = true

    try {
      if (this.config.__test__force_clock_monitoring_error) {
        throw new Error(this.config.__test__force_clock_monitoring_error)
      }

      if (this.config.__test__delay_clock_skew_ms) {
        await delay(this.config.__test__delay_clock_skew_ms)
      }

      const { rows } = await this.db.executeSql(plans.getTime(this.config.schema))

      const local = this.config.clock.now()

      const dbTime = parseFloat(rows[0].time)

      skew = dbTime - local

      const skewSeconds = Math.abs(skew) / 1000

      if (skewSeconds >= 60 || this.config.__test__force_clock_skew_warning) {
        await emitAndPersistWarning(
          this.warningContext,
          WARNING_TYPES.CLOCK_SKEW,
          WARNINGS.CLOCK_SKEW.message,
          { seconds: skewSeconds, direction: skew > 0 ? 'slower' : 'faster' }
        )
      }

      this.clockSkew = skew
    } catch (err) {
      this.emit(this.events.error, err)
    } finally {
      this._checkingSkew = false
    }
  }

  async onCron () {
    // Outside the try: the pass that is running owns the flag, and finally runs for every path
    // through it, so an attempt that skips inside would clear the flag that pass is holding and let
    // stop() return while it is still going. Same shape as Bam.#onPoll and cacheClockSkew above.
    if (this.stopped || this._timekeeping) return

    this._timekeeping = true

    try {
      if (this.config.__test__force_cron_monitoring_error) {
        throw new Error(this.config.__test__force_cron_monitoring_error)
      }

      if (this.config.__test__delay_cron_ms) {
        await delay(this.config.__test__delay_cron_ms)
      }

      const skipLocked = plans.claimSkipLocked(this.config.backend, this.config.noSkipLocked)
      const sql = plans.trySetCronTime(this.config.schema, this.config.cronMonitorIntervalSeconds!, skipLocked)

      if (!this.stopped) {
        const { rows } = await claimInterval(
          () => this.db.executeSql(sql),
          result => claimTaken(result.rows[0]?.claimed),
          result => skipLocked && (result.rows[0]?.elapsed == null || Number(result.rows[0].elapsed) >= this.config.cronMonitorIntervalSeconds!)
        )

        // The claim answers on both outcomes now, so `claimed` says which one this was. Before it
        // did, the answer was the row count, and an instance that lost learned nothing else.
        const claimed = claimTaken(rows[0]?.claimed)

        if (claimed) {
          // cron_on is stamped; the next attempt is measured from here rather than from the tick
          // that started this one, which is what keeps two passes an interval apart instead of
          // letting one land a few milliseconds short and lose the claim for a whole interval. See
          // ClaimTimer.
          this.cronMonitorTimer?.anchor()
        } else {
          // Another instance holds the claim, and the next attempt is measured from the row it
          // stamped. Measured from this failure, which came partway into the interval, the next
          // attempt would land an interval later. When the holder stops, the deployment's next pass
          // would then come up to two intervals after its last one. Two intervals are wider than the
          // 60-second due window, and no pass would send the occurrences in between.
          this.cronMonitorTimer?.anchor(this.claimRetryDelay(rows[0]?.elapsed))
        }

        if (!this.stopped && claimed) {
          // The claim answers with the timestamp it replaced, which is when an instance last ran a
          // pass. Anything older than the due window between then and now is a gap no pass covered,
          // and a schedule's `missed` policy decides what it sends for it.
          //
          // The rows are read once for the lease: the pass evaluates them, and the per-second tick
          // keeps evaluating the ones isSecondCron() accepts until the lease runs out.
          const schedules = await this.getSchedules()

          // From the stamp the claim wrote rather than from when its answer arrived, so the lease
          // ends when another instance can claim, whatever the round trip took. In this instance's
          // clock, which is what the tick reads.
          const claimedOn = toTime(rows[0].claimedOn) ?? this.databaseTime
          this.leaseUntil = claimedOn - this.clockSkew + this.config.cronMonitorIntervalSeconds! * 1000

          try {
            await this.cron(rows[0].priorCronOn, schedules)
          } finally {
            // Armed whatever the pass did after its sends, so a failed write after them does not
            // leave the schedules sent every second silent for the lease.
            if (this.secondCronCache.length > 0) {
              this.scheduleSecondTick()
            }
          }
        }
      }
    } catch (err) {
      this.emit(this.events.error, err)
    } finally {
      this._timekeeping = false
    }
  }

  /**
   * How long an instance whose claim was refused waits before trying again: until the row it lost
   * to comes due, plus a beat.
   *
   * The beat keeps the retry off the due instant itself, where the holder's own attempt lands and
   * where the row can still be a microsecond short of the interval. A quarter of the interval,
   * capped at a second, so it stays a beat at every configurable interval instead of doubling the
   * smallest one.
   *
   * No jitter. What it would buy is a spread the retries already have: each is measured from its
   * own statement's snapshot and its own round trip, so several instances do not land on one
   * instant, and a refused claim is a single-row UPDATE whose predicate fails. What it would cost
   * is the one thing in this path a TestClock cannot drive to a known instant, which is what the
   * regression test for this needs.
   *
   * `elapsed` is how old the row was in the snapshot the claim read, so a winner that commits
   * between that snapshot and this statement's UPDATE leaves it measured against the previous
   * stamp: the retry then comes back early, is refused, and measures again. Self-correcting, and it
   * costs one extra statement in a race that has to happen inside a round trip. A null reads as a
   * full interval, which is the row a pass has never stamped - a state no claim is refused in.
   */
  private claimRetryDelay (elapsed: unknown): number {
    const interval = this.config.cronMonitorIntervalSeconds! * 1000
    const age = Number(elapsed)
    const remaining = Number.isFinite(age) && age > 0 ? Math.max(0, interval - age * 1000) : interval

    return remaining + Math.min(1000, interval / 4)
  }

  /**
   * `priorCronOn` is when an instance last ran a pass, as the claim in onCron() read it off the row
   * it advanced. Null on a database no pass has run against, and left null by a caller that does
   * not know: either way no schedule has a gap to catch up on and the pass sends the due window,
   * which is what every release before catch-up sent.
   *
   * `cached` is the rows onCron() read for the lease, and the pass reads them itself without it.
   */
  async cron (priorCronOn: unknown = null, cached?: types.Schedule[]) {
    const schedules: types.Schedule[] = cached ?? await this.getSchedules()

    const stillBroken = new Set<string>()

    // Rows whose stored kind disagrees with the expression on them, as found out by reading the
    // expression the other way. Relabelled once the pass has sent its jobs, and each carries
    // the expression the label was read off, since a schedule() upsert landing between this pass's
    // read and its write would otherwise be stamped with the previous expression's kind.
    const relabelled: Array<Pick<types.Schedule, 'name' | 'key' | 'kind' | 'cron'>> = []

    // One instant for the whole pass, so every schedule is judged against the same clock and the
    // throttle slot of a forwarded job is measured from the same place its occurrence was.
    const databaseTime = this.databaseTime

    // Where the due window opens, and with it where a gap ends: an occurrence inside the window is
    // due now, and one older than it came due while nothing was looking.
    const windowStart = databaseTime - OCCURRENCE_WINDOW_SECONDS * 1000

    const lastPass = toTime(priorCronOn)

    // No pass ran for longer than the due window. A schedule's `missed` policy decides what it sends
    // for that gap.
    const gapSince = lastPass !== null && lastPass < windowStart ? lastPass : null

    // Every schedule cached for the lease, with the ones sent every second kept for the tick, and
    // what this pass sends for them.
    const entries = await this.cacheSchedules(schedules)
    const sends: CursorSend[] = []

    for (const schedule of schedules) {
      const { name, key, kind, cron, timezone } = schedule

      // Reports a row the pass could not read, once per (name, key, expression, zone) rather than
      // once per pass: an unusable schedule never heals on its own, so warning every pass would
      // persist a row every cronMonitorIntervalSeconds forever.
      const warned = JSON.stringify([name, key, cron, timezone])

      const warn = async (message: string) => {
        stillBroken.add(warned)

        if (!this.warnedSchedules.has(warned)) {
          await emitAndPersistWarning(this.warningContext, WARNING_TYPES.INVALID_SCHEDULE, message, { queue: name, key, cron, timezone })
        }
      }

      // A row whose job fields could not be resolved was warned about when it was cached.
      const entry = entries.get(JSON.stringify([name, key]))

      if (entry === undefined) {
        continue
      }

      if (entry.second) {
        try {
          const send = this.secondSend(entry, databaseTime, gapSince)

          if (send !== null) {
            sends.push(send)
          }
        } catch (err) {
          await warn(`Warning: schedule for queue "${name}" (key "${key}") could not be evaluated and was skipped: ${(err as Error).message}`)
        }

        continue
      }

      let due: DueOccurrences

      try {
        due = this.dueOccurrences(cron, kind, timezone, databaseTime)
      } catch (err) {
        // Evaluating one row must not decide the fate of the others. schedule() now rejects an
        // unusable time zone, but a row written by an earlier release, or straight into the table,
        // still throws here. This was a single filter() over every schedule, so one such row
        // propagated out of cron() and silently stopped scheduling for every queue in the
        // deployment, on every pass, until someone found the row. Skip it and warn instead, naming
        // the schedule so it is actually fixable.
        await warn(`Warning: schedule for queue "${name}" (key "${key}") could not be evaluated and was skipped: ${(err as Error).message}`)

        continue
      }

      let missed: Date | null = null

      try {
        missed = this.missedOccurrence(schedule, due.kind, lastPass, windowStart)
      } catch (err) {
        // Its own try, so a catch-up that cannot be read does not cost the occurrence that is due
        // now. The two reads are hard to make diverge: the backwards one narrows its steps until
        // they are no wider than an hour, and an expression rrule-temporal refuses at an hour it
        // refuses over a minute too, which the read above catches and skips the whole row for. They
        // stay split anyway, because sharing the try was a real defect once and nothing about two
        // separate calls over different ranges makes it safe to couple them again. If a catch-up
        // does fail on its own the gap still closes, since the claim has already moved, so the
        // occurrence is gone rather than deferred and the operator is told.
        await warn(`Warning: schedule for queue "${name}" (key "${key}") could not be caught up on the gap since the last cron pass: ${(err as Error).message}`)
      }

      if (due.kind !== kind) {
        relabelled.push({ name, key, kind: due.kind, cron })
      }

      try {
        const send = this.minuteSend(entry, due.kind, due.occurrences, missed, gapSince)

        if (send !== null) {
          sends.push(send)
        }
      } catch (err) {
        await warn(`Warning: schedule for queue "${name}" (key "${key}") could not be evaluated and was skipped: ${(err as Error).message}`)
      }
    }

    this.warnedSchedules = stillBroken

    if (sends.length > 0 && !this.stopped) {
      await this.sendCursors(sends)
    }

    // After the sends, so the occurrences older instances queued are forwarded once their own are
    // skipped by the statement above. A failure here is reported as an error event, because the pass
    // has already sent its jobs and the next pass drains again.
    if (!this.stopped) {
      try {
        await this.drainSendIt()
      } catch (err) {
        this.reportSendItError(err)
      }
    }

    // After the sends, so a failed relabel cannot cost an occurrence. Nothing depends on the write:
    // the fallback in dueOccurrences fires the row either way. What it buys is getSchedules() no
    // longer reporting a format the expression is not in, and the row leaving that fallback path.
    if (relabelled.length > 0 && !this.stopped) {
      await this.db.executeSql(plans.setScheduleKinds(this.config.schema), [JSON.stringify(relabelled)])
    }
  }

  /**
   * Forwards the occurrences an instance on a release before 12.40 queued on send-it and left
   * there, which no worker on this release fetches. Run by the claim holder once a pass, a batch at
   * a time, and bounded so a backlog cannot hold the pass.
   */
  private async drainSendIt (): Promise<void> {
    for (let batch = 0; batch < SEND_IT_DRAIN_BATCHES && !this.stopped; batch++) {
      const jobs = await this.manager.fetch<ScheduledRequest>(QUEUES.SEND_IT, { batchSize: SEND_IT_DRAIN_BATCH_SIZE })

      if (jobs.length === 0) {
        return
      }

      await this.onSendIt(jobs)
      await this.manager.complete(QUEUES.SEND_IT, jobs)

      if (jobs.length < SEND_IT_DRAIN_BATCH_SIZE) {
        return
      }
    }
  }

  /**
   * Caches every schedule for the lease, each with its job fields resolved once, and for one sent
   * every second its expression parsed once. A row whose fields cannot be resolved, written by an
   * earlier release or straight into the table, is warned about and left out. `replace` false
   * answers with the entries and leaves the per-second cache to the caller.
   */
  private async cacheSchedules (schedules: types.Schedule[], replace = true): Promise<Map<string, CursorSchedule>> {
    const entries = new Map<string, CursorSchedule>()

    for (const schedule of schedules) {
      const { name, key, data, options, kind, cron, timezone } = schedule
      const id = JSON.stringify([name, key])

      try {
        const { db, missed, precision, ...sendOptions }: types.ScheduleOptions = options ?? {}
        const second = kind === plans.SCHEDULE_KINDS.cron && isSecondCron(cron, options)
        const interval = second ? CronExpressionParser.parse(cron, { tz: timezone || 'UTC', strict: false }) : null
        const job = this.manager.scheduledJobFields(name, data, sendOptions)
        const { notify, policy } = await this.manager.getQueueCache(name)

        // send() refuses the job up front, where the cron statement would fail on the CHECK.
        assert(policy !== plans.QUEUE_POLICIES.key_strict_fifo || job.singletonKey, `${plans.QUEUE_POLICIES.key_strict_fifo} queues require a singletonKey`)

        entries.set(id, { schedule, id, second, interval, job, notify: !!notify && !this.config.noListenNotify, nextSlot: !!sendOptions.singletonNextSlot })
      } catch (err) {
        await this.warnSend(schedule, `Warning: schedule for queue "${name}" (key "${key}") could not be evaluated and was skipped: ${(err as Error).message}`)
      }
    }

    if (replace) {
      this.secondCronCache = [...entries.values()].filter(entry => entry.second)
    }

    return entries
  }

  /**
   * The jobs a schedule sent every second sends at `databaseTime`, or null when it sends none.
   *
   * Without a gap, every occurrence in the due window after this instance's hint. The statement
   * trims what the live cursor has already passed, so a holder that stopped partway through its
   * lease leaves the rest to the next, each occurrence a job of its own.
   *
   * After a gap, `missed` decides. `skip` sends nothing and moves the cursor to now, because the
   * gap's occurrences get no job. `once` sends the latest occurrence since the gap began, however
   * many came due, where sending the window as well would be up to 60 more.
   */
  private secondSend (entry: CursorSchedule, databaseTime: number, gapSince: number | null): CursorSend | null {
    const { schedule, interval } = entry
    const tz = schedule.timezone || 'UTC'
    const windowStart = databaseTime - OCCURRENCE_WINDOW_SECONDS * 1000

    if (gapSince !== null) {
      if (missedPolicy(schedule.options) === plans.SCHEDULE_MISSED_POLICIES.skip) {
        return { entry, jobs: [], through: databaseTime }
      }

      const from = Math.max(gapSince, toTime(schedule.createdOn) ?? gapSince)
      const latest = this.latestOccurrenceBefore(schedule.cron, plans.SCHEDULE_KINDS.cron, tz, new Date(from), new Date(databaseTime))

      return latest === null ? null : { entry, jobs: [{ occurrence: latest, slot: null }], through: latest.getTime() }
    }

    const after = Math.max(this.cursorHint.get(entry.id) ?? windowStart, windowStart)
    const occurrences = cronOccurrencesBetween(interval!, tz, after, databaseTime)

    return occurrences.length === 0
      ? null
      : { entry, jobs: occurrences.map(occurrence => ({ occurrence, slot: null })), through: occurrences[occurrences.length - 1].getTime() }
  }

  /**
   * The jobs a minute-precision schedule sends from the pass, or null when it sends nothing new.
   *
   * One job per minute an occurrence falls in, which is the resolution the docs promise. The job is
   * compared with the cursor by the first occurrence of its minute. A cursor at or past that first
   * occurrence means the minute's job was sent, or the minute came before the definition, so a
   * later occurrence of the same minute sends nothing more. The cursor moves to the newest
   * occurrence the jobs cover.
   *
   * After a gap under `once`, the missed occurrence and the due ones merge into a single job for the
   * latest of them. `skip` sends the due window as before.
   */
  private minuteSend (entry: CursorSchedule, kind: types.ScheduleKind, due: Date[], missed: Date | null, gapSince: number | null): CursorSend | null {
    const { schedule } = entry
    const tz = schedule.timezone || 'UTC'
    const all = missed !== null ? [missed, ...due] : [...due]

    all.sort((a, b) => a.getTime() - b.getTime())

    const sent = gapSince !== null && missedPolicy(schedule.options) === plans.SCHEDULE_MISSED_POLICIES.once ? all.slice(-1) : all

    if (sent.length === 0) {
      return null
    }

    const through = sent[sent.length - 1].getTime()

    // Already sent by this instance's own last statement.
    if (through <= (this.cursorHint.get(entry.id) ?? Number.NEGATIVE_INFINITY)) {
      return null
    }

    const minutes = new Map<number, Date>()

    for (const occurrence of sent) {
      const minute = Math.floor(occurrence.getTime() / MINUTE_MS) * MINUTE_MS

      if (!minutes.has(minute)) {
        minutes.set(minute, this.firstOccurrenceOfMinute(schedule.cron, kind, tz, minute) ?? occurrence)
      }
    }

    const jobs = [...minutes.entries()].map(([minute, first]) => ({ occurrence: first, slot: throttleSlot(new Date(minute)) }))

    return { entry, jobs, through }
  }

  // The first occurrence of an expression inside the UTC minute starting at `minute`, or null when
  // the read finds none there.
  private firstOccurrenceOfMinute (expression: string, kind: types.ScheduleKind, tz: string, minute: number): Date | null {
    if (kind === plans.SCHEDULE_KINDS.rrule) {
      return occurrencesInWindow(expression, new Date(minute - 1), new Date(minute + MINUTE_MS - 1), tz)[0] ?? null
    }

    const interval = CronExpressionParser.parse(expression, { tz, strict: false, currentDate: new Date(minute - 1) })
    const next = interval.next().toDate()

    return next.getTime() < minute + MINUTE_MS ? next : null
  }

  /**
   * Sends schedules' jobs with the cron statement, in chunks. A chunk that fails is sent again a
   * schedule at a time, so one bad row costs only its own jobs, and that row is warned about. A
   * failed send moves nothing, and the next pass or tick sends the same occurrences while they are
   * due.
   */
  private async sendCursors (sends: CursorSend[]): Promise<void> {
    for (let i = 0; i < sends.length; i += SEND_CHUNK) {
      const chunk = sends.slice(i, i + SEND_CHUNK)

      try {
        await this.sendCursorChunk(chunk)
      } catch {
        // Each schedule again, after a lost race as well: the race was on one of the chunk's rows,
        // and the others have still sent nothing.
        for (const send of chunk) {
          try {
            await this.sendCursorChunk([send])
          } catch (err) {
            if (lostRace(err)) continue

            const { name, key } = send.entry.schedule
            await this.warnSend(send.entry.schedule, `Warning: schedule for queue "${name}" (key "${key}") could not be sent: ${(err as Error).message}`)
          }
        }
      }
    }
  }

  private async sendCursorChunk (unsorted: CursorSend[]): Promise<void> {
    // In key order, so two statements at a lease handoff take the schedules' row locks the same way.
    const sends = [...unsorted].sort((a, b) => a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0)
    const jobsOf = new Map<string, { entry: CursorSchedule, occurrence: number }>()
    const data = new Map<string, unknown>()
    const notify = new Set<string>()
    const count = sends.reduce((sum, send) => sum + send.jobs.length, 0)
    const nextSlot = sends.some(({ entry, jobs }) => entry.nextSlot && jobs.length > 0)

    for (const { entry } of sends) {
      if (entry.notify) {
        notify.add(entry.schedule.name)
      }
    }

    const rows = await this.manager.sendScheduled(count, traceContext => {
      const jobs: unknown[] = []

      const payload = sends.map(({ entry, jobs: due, through }) => {
        const { name, key, cron, timezone, data: scheduleData, options } = entry.schedule

        for (const { occurrence, slot } of due) {
          const id = randomUUID()
          const at = occurrence.toISOString()

          jobsOf.set(id, { entry, occurrence: occurrence.getTime() })
          data.set(id, entry.job.data ?? {})

          if (slot === null) {
            jobs.push({ ...entry.job, id, name, scheduleKey: key, occurrence: at, nextSlot: entry.nextSlot, __traceContext: traceContext })
            continue
          }

          const bridgeKey = occurrenceKey(name, key)

          jobs.push({ ...entry.job, id, name, scheduleKey: key, occurrence: at, slot, bridgeKey, nextSlot: entry.nextSlot, __traceContext: traceContext })

          // Completed on insert, so a release before 12.40 that files the same occurrence through
          // send-it conflicts with it and drops its own.
          jobs.push({ name: QUEUES.SEND_IT, scheduleName: name, scheduleKey: key, occurrence: at, singletonKey: bridgeKey, bridgeSlot: slot, state: plans.JOB_STATES.completed, data: { name, key, slot } })
        }

        return {
          name,
          key,
          cron,
          timezone: timezone || 'UTC',
          data: scheduleData ?? null,
          options: options ?? null,
          through: new Date(through).toISOString()
        }
      })

      return { text: plans.sendScheduledJobs(this.config.schema, [...notify], { nextSlot }), values: [JSON.stringify(payload), JSON.stringify(jobs)], data }
    })

    const byId = new Map(sends.map(send => [send.entry.id, send]))
    const matched = new Set<string>()
    const latest = new Map<string, { name: string, key: string, jobId: string, occurrence: number }>()
    const inserted = new Set<string>()
    const dropped: string[] = []

    for (const row of rows) {
      if (row.id) {
        if (row.inserted === false) {
          dropped.push(row.id)
          continue
        }

        inserted.add(row.id)

        const job = jobsOf.get(row.id)

        if (job !== undefined) {
          const { name, key } = job.entry.schedule
          const newest = latest.get(job.entry.id)

          if (newest === undefined || newest.occurrence < job.occurrence) {
            latest.set(job.entry.id, { name, key, jobId: row.id, occurrence: job.occurrence })
          }
        }

        continue
      }

      const id = JSON.stringify([row.name, row.key])
      const send = byId.get(id)

      if (send === undefined) continue

      matched.add(id)
      this.sendWarned.delete(id)

      // Claimed, or already past by a cursor someone else moved: either way every occurrence up to
      // `through` has been sent. A race lost to a cursor still short of it leaves the hint, and the
      // next tick sends the rest.
      const prev = toTime(row.prev)

      if (claimTaken(row.claimed) || (prev !== null && prev >= send.through)) {
        this.cursorHint.set(id, Math.max(this.cursorHint.get(id) ?? send.through, send.through))
      }
    }

    // A job asking for singletonNextSlot that its slot's conflict dropped goes to the next slot, as
    // send() sends it, which takes another statement.
    for (const id of dropped) {
      if (inserted.has(id) || this.stopped) continue

      const job = jobsOf.get(id)

      if (job === undefined) continue

      const { name, key, data: scheduleData, options } = job.entry.schedule
      const { db, missed, precision, ...sendOptions }: types.ScheduleOptions = options ?? {}

      try {
        const jobId = await this.manager.send(name, (scheduleData ?? null) as object, sendOptions)

        if (jobId !== null) {
          const newest = latest.get(job.entry.id)

          if (newest === undefined || newest.occurrence <= job.occurrence) {
            latest.set(job.entry.id, { name, key, jobId, occurrence: job.occurrence })
          }
        }
      } catch (err) {
        this.emit(this.events.error, err)
      }
    }

    // A schedule removed or changed since the lease read it matches nothing. Its row is read again,
    // so the next tick sends a changed one under its new definition and nothing for a removed one.
    const unmatched = sends.filter(({ entry }) => !matched.has(entry.id)).map(({ entry }) => entry)

    if (unmatched.length > 0 && !this.stopped) {
      const reread: types.Schedule[] = []

      for (const { schedule } of unmatched) {
        reread.push(...await this.getSchedules(schedule.name, schedule.key))
      }

      const refreshed = await this.cacheSchedules(reread, false)
      const gone = new Set(unmatched.map(entry => entry.id))

      this.secondCronCache = [
        ...this.secondCronCache.filter(entry => !gone.has(entry.id)),
        ...[...refreshed.values()].filter(entry => entry.second)
      ]
    }

    if (latest.size > 0 && !this.stopped) {
      const fired: FiredSchedule[] = [...latest.values()].map(({ name, key, jobId }) => ({ name, key, jobId }))

      // Caught here, since the jobs are sent: a throw would send the chunk again a schedule at a
      // time, and each of those statements inserts nothing.
      try {
        await this.db.executeSql(plans.setScheduleLastJobIds(this.config.schema), [JSON.stringify(fired)])
      } catch (err) {
        const schedules = fired.map(({ name, key }) => `"${name}" (key "${key}")`).join(', ')

        this.emit(this.events.error, new Error(`Warning: schedules fired but their last job id could not be recorded for ${schedules}: ${(err as Error).message}`, { cause: err }))
      }
    }
  }

  // Warned once per schedule until one of its sends succeeds, since a row that cannot be sent fails
  // the same way every second.
  private async warnSend (schedule: types.Schedule, message: string): Promise<void> {
    const { name, key, cron, timezone } = schedule
    const id = JSON.stringify([name, key])

    if (this.sendWarned.has(id)) return

    this.sendWarned.add(id)

    await emitAndPersistWarning(this.warningContext, WARNING_TYPES.INVALID_SCHEDULE, message, { queue: name, key, cron, timezone })
  }

  shouldSendIt (expression: string, tz: string, kind: types.ScheduleKind = plans.SCHEDULE_KINDS.cron) {
    return this.dueOccurrences(expression, kind, tz).occurrences.length > 0
  }

  /**
   * The occurrences a schedule has come due for, and the format they were read in.
   *
   * `kind` says how to read the expression, and comes off the schedule row: the format was settled
   * when the schedule was written, so a pass reads the expression the one way its author meant it
   * rather than guessing again every 30 seconds.
   *
   * The column is a hint rather than a verdict, though, because two ordinary upgrade paths leave it
   * disagreeing with the expression beside it. A 12.30.x instance's `schedule()` does not name the
   * column, so an upsert from one during a rolling upgrade replaces the expression and leaves
   * whatever kind a newer instance last wrote; a v41 rollback drops the column, and the re-upgrade
   * labels every row from its default. Either way the row reads fine and never fires again. So when
   * an expression cannot be read the way the column says, and is written the other way, it is read
   * the way it is written: one regex, on a path that was already about to give up.
   *
   * An empty expression is refused first, as schedule() refuses it. cron-parser would read one as
   * every minute, and a row stored before schedule() checked for it would keep firing that often.
   */
  private dueOccurrences (expression: string, kind: types.ScheduleKind, tz: string, databaseTime = this.databaseTime): DueOccurrences {
    assertExpression(expression)

    try {
      return { kind, occurrences: this.readOccurrences(expression, kind, tz, databaseTime) }
    } catch (err) {
      const detected: types.ScheduleKind = isRrule(expression) ? plans.SCHEDULE_KINDS.rrule : plans.SCHEDULE_KINDS.cron

      // The column and the expression agree, so the expression itself is what is wrong with the row,
      // and the caller names it in a warning.
      if (detected === kind) {
        throw err
      }

      return { kind: detected, occurrences: this.readOccurrences(expression, detected, tz, databaseTime) }
    }
  }

  /**
   * The occurrence in the gap since the last pass that a schedule sends a job for, or null when it
   * sends none. Null for every schedule under the default policy, and for every schedule at all in a
   * deployment whose passes keep running.
   *
   * The gap is (lastPass, windowStart]: older than the due window, so no pass has sent it, and
   * newer than the moment an instance last ran a pass, so no pass has skipped it either. A pass
   * claims `cronMonitorIntervalSeconds` after the one before it plus the round trip the claim
   * itself cost and the beat a refused instance waits past the due moment, 46 seconds and change at
   * the configurable ceiling, against a 60-second window, so the range is empty while passes keep
   * running and fills up when they stop: a deployment that is down, between deploys, or running
   * with scheduling switched off.
   *
   * That the spacing is an interval and not two of them takes both halves of onCron()'s answer. The
   * claim timer schedules a winner's next attempt from the moment its claim stamped the row rather
   * than on a grid, so a statement that lands quickly cannot measure the row short of the interval
   * and lose the claim for a whole one. A loser schedules its next attempt for when the row it lost
   * to comes due rather than an interval after its own failure, so the deployment keeps the spacing
   * when the instance holding the claim stops rather than waiting out that instance's phase as
   * well. See ClaimTimer and claimRetryDelay().
   *
   * The most recent occurrence rather than all of them, which is the whole of what `once` promises:
   * a job carries the schedule's `data` and nothing else, so a job per missed occurrence would be
   * twelve identical jobs after a twelve-hour outage with no way for a handler to tell which hour
   * each was for. One job whose meaning is "catch up to now" needs no such identity.
   *
   * Bounded below by the row's own `created_on` as well, so a schedule written during the gap sends
   * no job for an occurrence from before its expression was in the table. Not by
   * `updated_on`, which a deployment calling schedule() on every boot rewrites on the way up: that
   * would leave the policy with nothing to catch up on in precisely the case it exists for.
   */
  private missedOccurrence (schedule: types.Schedule, kind: types.ScheduleKind, lastPass: number | null, windowStart: number): Date | null {
    const { cron, timezone, options, createdOn } = schedule

    if (missedPolicy(options) === plans.SCHEDULE_MISSED_POLICIES.skip || lastPass === null) {
      return null
    }

    const from = Math.max(lastPass, toTime(createdOn) ?? lastPass)

    if (from >= windowStart) {
      return null
    }

    return this.latestOccurrenceBefore(cron, kind, timezone, new Date(from), new Date(windowStart))
  }

  /**
   * The most recent occurrence an expression produces in (after, until], read as `kind` says to
   * read it, or null when the range holds none.
   *
   * Backwards from the window rather than forwards from the gap's start: the range is as wide as
   * the outage it covers, the read is synchronous like the rest of the pass, and what it costs has
   * to follow the one job it will send rather than the length of the outage.
   */
  private latestOccurrenceBefore (expression: string, kind: types.ScheduleKind, tz: string, after: Date, until: Date): Date | null {
    if (kind === plans.SCHEDULE_KINDS.rrule) {
      return latestOccurrenceBefore(expression, after, until, tz)
    }

    // cron-parser's prev() answers strictly before its reference date, so the reference is a
    // millisecond past `until` to leave the upper bound included. That is where the due window's
    // own lower bound leaves off, and an occurrence exactly on it belongs to one range or the
    // other, never both.
    //
    // prev() throws for up to a day after a time the clocks skipped, as `30 30 0 * * *` has in
    // America/Havana, since it looks past the skipped occurrence for one that does not exist. That
    // day is read forwards instead, and each day before it the same way, as far back as `after`.
    for (let reference = until.getTime(); reference > after.getTime(); reference -= DAY_MS) {
      const interval = CronExpressionParser.parse(expression, { tz, strict: false, currentDate: new Date(reference + 1) })

      try {
        const occurrence = previousOccurrence(interval, tz, reference + 1)

        return occurrence.getTime() > after.getTime() ? occurrence : null
      } catch {
        const latest = latestOccurrenceForward(expression, tz, Math.max(after.getTime(), reference - DAY_MS), reference)

        if (latest !== null) return latest
      }
    }

    return null
  }

  /**
   * Every occurrence of an expression inside the due window, read as `kind` says to read it.
   *
   * Due means "an occurrence in the last minute", whatever the pass interval: a pass runs every
   * `cronMonitorIntervalSeconds` (30 by default), so the window has to be wide enough that an
   * occurrence is still due when the next pass reaches it, and the throttle slot of the forwarded
   * job is what keeps the passes that follow from sending it a second time.
   *
   * The window rather than its most recent point, since a rule can put two occurrences inside it
   * and a read that answers with one of them drops the other. A cron expression needs only the
   * most recent one, although two of its occurrences either side of a minute fall in slots of
   * their own: the minutes an expression matches are a minute apart at the closest, and passes run
   * closer together than the window is wide, so one lands while a matching minute's first
   * occurrence is still due and before any later minute has come round. It reads an occurrence of
   * that minute and files the job under it. An occurrence this read passes over falls in a minute
   * a pass before it answered for.
   */
  private readOccurrences (expression: string, kind: types.ScheduleKind, tz: string, databaseTime: number): Date[] {
    const window = new Date(databaseTime - OCCURRENCE_WINDOW_SECONDS * 1000)

    if (kind === plans.SCHEDULE_KINDS.rrule) {
      return occurrencesInWindow(expression, window, new Date(databaseTime), tz)
    }

    // cron-parser's prev() answers strictly before its reference date, so the reference is a
    // millisecond past the window's upper bound to leave that bound included, exactly as
    // latestOccurrenceBefore does. Without it an occurrence landing on databaseTime falls out of
    // both ends at once: prev() steps back past it to the one 60 seconds earlier, which is the
    // window's excluded lower bound, and the pass sends nothing at all. A pass whose clock reads a
    // whole minute is rare (`databaseTime % 60000 === 0`) and entirely real.
    const interval = CronExpressionParser.parse(expression, { tz, strict: false, currentDate: new Date(databaseTime + 1) })

    const previous = previousOccurrence(interval, tz, databaseTime + 1)

    return previous.getTime() > window.getTime() ? [previous] : []
  }

  // Reports a problem the send-it handler must survive. Node treats an `error` event with no
  // listener as a throw, and index.ts re-promotes this one onto the PgBoss instance, so a plain
  // emit() here could escape the handler, fail the send-it job and replay the whole batch, sending
  // every occurrence in it a second time.
  private reportSendItError (err: unknown): void {
    try {
      this.emit(this.events.error, err)
    } catch {
      // nothing left to report it to
    }
  }

  private async onSendIt (jobs: types.Job<ScheduledRequest>[]): Promise<void> {
    // async so a malformed payload rejects its own settlement rather than throwing synchronously
    // out of map() and taking the whole batch with it
    const results = await Promise.allSettled(jobs.map(async ({ data }) => {
      // key and slot are the pass's own bookkeeping, read below rather than sent: send() takes the
      // request the schedule row described and nothing else.
      const { key, slot, ...request } = data
      // A row written before 12.37.0 may still carry `db` from schedule(). It, `missed` and
      // `precision` are never send options here.
      const { db, missed, precision, ...options }: types.ScheduleOptions = request.options ?? {}
      return await this.manager.send({ ...request, options })
    }))

    // Keyed on (name, key) so a batch holding more than one occurrence of the same schedule
    // resolves to its latest. Feeding several to the UPDATE would let postgres pick any of the
    // source rows, and last_job_id could end up naming an older job. A batch holds more than one
    // whenever it spans two minute buckets, and a pass catching a schedule up puts two in at once,
    // the missed occurrence and the one due now, which the fetch hands over in no particular order:
    // the slot each occurrence was filed in is what orders them here.
    const fired = new Map<string, { record: FiredSchedule, slot: string }>()

    // Surface any failed forward so a lost cron tick isn't silent
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        this.reportSendItError(result.reason)
        continue
      }

      const { name, key, slot } = jobs[index].data

      // send() resolves null when a throttle or queue policy dropped the job, so there is nothing
      // to point last_job_id at. `key` is absent on a payload written by an older instance.
      if (result.value === null || key === undefined) {
        continue
      }

      const id = JSON.stringify([name, key])

      // A cron occurrence in the due window written by an older instance names no slot, since that
      // insert filed it from its own clock. That slot is the one the pass was running in, which is
      // later than every slot a catch-up occurrence can name, so the current one stands in for it.
      const filed = slot ?? throttleSlot(new Date(this.databaseTime))

      const latest = fired.get(id)

      if (latest === undefined || latest.slot <= filed) {
        fired.set(id, { record: { name, key, jobId: result.value }, slot: filed })
      }
    }

    if (fired.size > 0) {
      await this.setLastJobIds([...fired.values()].map(({ record }) => record))
    }
  }

  // Best effort: the schedule fired and the job exists, so failing to annotate the schedule row
  // must not fail the send-it job and replay the occurrence. Reported through `error` instead.
  private async setLastJobIds (fired: FiredSchedule[]): Promise<void> {
    try {
      const sql = plans.setScheduleLastJobIds(this.config.schema)
      await this.db.executeSql(sql, [JSON.stringify(fired)])
    } catch (err) {
      // Named, because a bare driver error here is indistinguishable from the forwarding failures
      // emitted above, and the two call for different responses: this one leaves the jobs created
      // and only the bookkeeping behind.
      const schedules = fired.map(({ name, key }) => `"${name}" (key "${key}")`).join(', ')
      const message = `Warning: schedules fired but their last job id could not be recorded for ${schedules}: ${(err as Error).message}`

      this.reportSendItError(new Error(message, { cause: err }))
    }
  }

  // Every schedule unless `limit` is passed: the public getSchedules() passes its limit and `after`,
  // and the cron pass reads them all. A name and key read one row by the primary key, so it needs
  // neither.
  async getSchedules (name?: string, key?: string, limit?: number, after?: Pick<types.Schedule, 'name' | 'key'>): Promise<types.Schedule[]> {
    const limited = limit !== undefined
    const paging = [...(after ? [after.name, after.key] : []), ...(limited ? [limit] : [])]
    let sql = plans.getSchedules(this.config.schema, limited, !!after)
    let params: unknown[] = paging

    if (name && key !== undefined) {
      sql = plans.getSchedulesByQueueAndKey(this.config.schema)
      params = [name, key]
    } else if (name) {
      sql = plans.getSchedulesByQueue(this.config.schema, limited, !!after)
      params = [name, ...paging]
    }

    const { rows } = await this.db.executeSql(sql, params)

    return rows
  }

  async getSchedule (name: string, key = ''): Promise<types.Schedule | null> {
    // Only that a name is present, and only because getSchedules() reads a falsy one as "every
    // schedule" and would hand back an arbitrary row as though it belonged to this key. Neither the
    // name nor the key is checked against the rules schedule() enforces on the way in: a value
    // those rules reject cannot have a row either, so `null` is the honest answer, and this stays a
    // drop-in for the `const [schedule] = await getSchedules(name, key)` it replaces rather than
    // throwing where that returns nothing.
    assert(name, 'Name is required')
    assert(typeof name === 'string', 'Name must be a string')

    const [schedule] = await this.getSchedules(name, key)

    return schedule ?? null
  }

  /**
   * A walk of an expression's occurrences after `from`, one call at a time, answering null once a
   * finite rule has run out.
   *
   * Validating is part of it, since neither format can be walked without being parsed: cron-parser
   * carries its own cursor from the reference date it was built with, and a rule is asked for the
   * occurrence after the last one handed back.
   */
  private occurrenceWalker (expression: string, tz: string, from: Date): () => Date | null {
    assertExpression(expression)

    if (isRrule(expression)) {
      assertRrule(expression, tz)

      return rruleWalker(expression, tz, from)
    }

    const interval = parseRecurrence(expression, tz, from)

    return () => interval.next().toDate()
  }

  /**
   * The occurrences an expression produces, in either format, computed in process without touching
   * the database or the schedule table.
   *
   * `from` defaults to database time: this instance's clock plus the skew cached against the
   * database, the same reading the cron pass evaluates against, so a preview taken from an instance
   * that runs schedules lines up with what that instance will send. Skew is cached by the
   * timekeeper, which start() only runs when the instance was configured with scheduling enabled,
   * so anywhere else (a never-started instance, or the proxy, which defaults `schedule` to false)
   * it is zero and the default is this process's plain local clock. Pass `from` to be certain.
   *
   * Occurrences are strictly after `from`, so paging is a matter of passing the last one back in.
   *
   * The result describes the expression, not the delivery. The cron pass runs every
   * `cronMonitorIntervalSeconds` and matches an occurrence within the preceding 60 seconds, so a
   * job lands at or shortly after each listed time.
   */
  previewSchedule (cron: string, options: types.PreviewScheduleOptions = {}): Date[] {
    const { count = PREVIEW_DEFAULT_COUNT } = options

    // Falsy is UTC here for the reason it is in schedule(), and for one more: the documented recipe
    // for previewing a stored schedule passes `schedule.timezone` straight in, and that column is
    // nullable, so a row written before schedule() validated zones would otherwise throw on the
    // read path rather than preview the zone the pass evaluates it in.
    const tz = options.tz || 'UTC'

    const from = options.from ?? new Date(this.databaseTime)

    assert(from instanceof Date && !Number.isNaN(from.getTime()), 'from must be a valid Date')

    // The expression before the count, so an out-of-range count cannot mask an expression that
    // could never be stored. `from` has to precede both: the walk reads it.
    const next = this.occurrenceWalker(cron, tz, from)

    assert(Number.isInteger(count) && count >= 1 && count <= PREVIEW_MAX_COUNT,
      `count must be an integer between 1 and ${PREVIEW_MAX_COUNT}`)

    const deadline = Date.now() + PREVIEW_TIME_BUDGET_MS
    const occurrences: Date[] = []

    while (occurrences.length < count) {
      const occurrence = next()

      // A finite rule runs out, and a list shorter than `count` is the honest answer for one that
      // has. schedule() is where a rule with nothing left to send is refused instead.
      if (occurrence === null) {
        break
      }

      occurrences.push(occurrence)

      if (occurrences.length < count && Date.now() > deadline) {
        throw new Error(`Gave up after ${PREVIEW_TIME_BUDGET_MS}ms with ${occurrences.length} of ${count} occurrences of "${cron}". Ask for fewer and page with \`from\`.`)
      }
    }

    return occurrences
  }

  async schedule (name: string, cron: string, data?: unknown, options: types.ScheduleOptions = {}): Promise<void> {
    // `db` is how this call runs, not part of the schedule: it comes out first so the options blob
    // stored on the row, and later handed to send() by the cron pass, never carries a connection.
    const { db, ...persisted } = options

    // `missed` and `precision` come out with tz and key: they tell the pass what to do about a gap
    // and how finely to send, and are no more send options than they are, so the send-option check
    // below is not handed them.
    const { tz: requestedTz, key = '', missed, precision, ...rest } = persisted

    // Any falsy zone is "none specified", not a zone to be judged: a destructuring default only
    // covers `undefined`, and a value threaded out of a config object or read back off the nullable
    // timezone column arrives as null. Coalescing it here is what keeps the two engines from
    // disagreeing about what it meant, since cron-parser reads a non-string zone as unset and
    // evaluates in the host's local zone while rrule-temporal refuses it outright. A truthy zone
    // the parser rejects still throws.
    const tz = requestedTz || 'UTC'

    // The one place the format of an expression is decided. Every reader takes it from the stored
    // kind instead, so a schedule cannot be validated as one format and later evaluated as the
    // other, and a row can say what it is without anyone parsing it.
    const kind: types.ScheduleKind = isRrule(cron) ? plans.SCHEDULE_KINDS.rrule : plans.SCHEDULE_KINDS.cron

    assertRecurrence(cron, tz, new Date(this.config.clock.now()))

    // A rule, unlike a cron expression, can have nothing left to send, which is the one failure a
    // caller cannot see: the row sits in the table, every pass evaluates it, and no job is ever
    // sent. Judged from the database's clock, since that is the one the pass reads, so a rule
    // expiring inside the skew window is judged the way it will be evaluated. previewSchedule()
    // makes no such demand, since an empty list is the honest answer for a rule that has finished.
    if (kind === plans.SCHEDULE_KINDS.rrule) {
      assertRruleSends(cron, tz, new Date(this.databaseTime))
    }

    Attorney.checkSendArgs([name, data, { ...rest }])
    Attorney.assertKey(key)
    assertMissedPolicy(missed)
    assertPrecision(precision)

    // The cron statement inserts each occurrence once, where send() would try the next slot.
    assert(!(precision === plans.SCHEDULE_PRECISIONS.second && rest.singletonNextSlot), "singletonNextSlot is not supported with precision: 'second'")

    try {
      const sql = plans.schedule(this.config.schema)
      await (db || this.db).executeSql(sql, [name, key, kind, cron, tz, toJsonText(data), persisted])
    } catch (err: any) {
      if (err.message.includes('foreign key')) {
        err.message = `Queue ${name} not found`
      }

      throw err
    }
  }

  async unschedule (name: string, key = '', options: types.ConnectionOptions = {}): Promise<void> {
    const sql = plans.unschedule(this.config.schema)
    await (options.db || this.db).executeSql(sql, [name, key])
  }
}

export default Timekeeper
