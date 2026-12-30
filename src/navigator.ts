import EventEmitter from 'node:events'
import { claimTaken, ClaimTimer, versionClaimSkipLocked } from './claimTimer.ts'
import { VersionRowLock } from './versionRowLock.ts'
import type Manager from './manager.ts'
import * as plans from './plans.ts'
import { delay } from './tools.ts'
import * as types from './types.ts'

const events = {
  error: 'error',
  flow: 'flow'
}

// Cap audit batches per resolve pass so a large backlog can't monopolize the loop; whatever is
// left over is picked up on the next poll.
const MAX_BATCHES_PER_PASS = 100

// Background flow resolver. Completion is kept on a join-free hot path (see issue #824); the
// dependency bookkeeping that used to run inline now happens here, out of band. Modeled on the
// Bam poller: on each tick it claims the cluster-wide cadence gate (version.flow_on) and, if it
// wins, audits for completed "blocking" parents via the job_i9 partial index, decrements their
// children, unblocks those reaching zero, and clears the parents' blocking flag so they are not
// reprocessed. The Guild Navigator that keeps the spice flowing.
// Tables per idle probe. Each table and its indexes take a lock in the statement that reads it.
const PROBE_TABLES = 100

function groupByTable (queues: Array<{ name: string, table: string }>): Record<string, { table: string, names: string[] }> {
  return queues.reduce<Record<string, { table: string, names: string[] }>>((acc, q) => {
    acc[q.table] = acc[q.table] || { table: q.table, names: [] }
    acc[q.table].names.push(q.name)
    return acc
  }, {})
}

class Navigator extends EventEmitter implements types.EventsMixin {
  #stopped: boolean
  #stopping: boolean
  #working: boolean
  #pollTimer: ClaimTimer | undefined
  #db: types.IDatabase
  #manager: Manager
  #config: types.ResolvedConstructorOptions
  #versionRow: VersionRowLock

  events = events

  constructor (
    db: types.IDatabase,
    manager: Manager,
    config: types.ResolvedConstructorOptions,
    versionRow: VersionRowLock = new VersionRowLock(db, config)
  ) {
    super()

    this.#db = db
    this.#manager = manager
    this.#config = config
    this.#versionRow = versionRow
    this.#stopped = true
    this.#stopping = false
    this.#working = false
  }

  get working (): boolean {
    return this.#working
  }

  // Started with supervise disabled too, which only leaves the poll unarmed, so stop() still
  // reaches a resolveNow() call on an instance that drives flows itself.
  async start () {
    if (!this.#stopped) return
    this.#stopped = false
    this.#stopping = false

    if (!this.#config.supervise) return

    this.#versionRow.clear('flow')
    this.#pollTimer = new ClaimTimer(
      this.#config.clock,
      this.#config.flowIntervalSeconds,
      () => this.#onPoll()
    )

    setImmediate(() => this.#onPoll())
    this.#pollTimer.start()
  }

  async stop () {
    if (this.#stopped) return
    this.#stopping = true
    this.#stopped = true

    if (this.#pollTimer) {
      this.#pollTimer.stop()
      this.#pollTimer = undefined
    }

    while (this.#working) {
      await delay(10)
    }
  }

  async #onPoll () {
    if (this.#stopped || this.#working) return

    this.#working = true

    try {
      if (this.#config.__test__throw_flow) {
        throw new Error(this.#config.__test__throw_flow)
      }

      if (this.#config.__test__delay_flow_ms) {
        await delay(this.#config.__test__delay_flow_ms)
      }

      const skipLocked = versionClaimSkipLocked(this.#config)
      const gate = plans.trySetFlowTime(this.#config.schema, this.#config.flowIntervalSeconds, skipLocked)
      const { rows } = await this.#db.executeSql(gate)
      const claimed = claimTaken(rows[0]?.claimed)

      // The next attempt is measured from here and not from the tick that started this one. A claim
      // that was due and found the row locked comes back sooner. See ClaimTimer.
      if (!claimed && claimTaken(rows[0]?.due)) {
        this.#pollTimer?.retry()
        const locked = await this.#versionRow.blocked('flow', this.#config.flowIntervalSeconds)
        if (locked && !this.#stopped) this.emit(events.error, locked)
      } else {
        this.#versionRow.clear('flow')
        this.#pollTimer?.anchor()
      }

      if (claimed) {
        await this.#resolve()
      }
    } catch (err) {
      this.emit(events.error, err)
    } finally {
      this.#working = false
    }
  }

  // On-demand, ungated resolution pass. Like boss.supervise(), it is callable whether or not the
  // background poll is running, so tests and apps can resolve flows deterministically. It skips
  // the version-table cadence gate but still serializes against an in-flight poll via #working.
  // Resolves with how many completed parents the pass resolved.
  async resolveNow (): Promise<number> {
    while (this.#working) {
      await delay(10)
    }

    if (this.#stopping) return 0

    this.#working = true

    try {
      return await this.#resolve()
    } finally {
      this.#working = false
    }
  }

  async #resolve (): Promise<number> {
    // Only queues with flow parents are read, and only through their own tables. A statement over job
    // is planned across every partition, which costs locks and cache on each pass when nothing waits.
    const { rows: parents } = await this.#db.executeSql(plans.getFlowParentQueues(this.#config.schema))
    if (parents.length === 0) return 0

    const candidates = await this.#manager.getQueues(parents.map((row: { name: string }) => row.name))
    // Each queue with a completed parent waiting, and the queues of that parent's children.
    const waiting = new Map<string, Set<string>>()
    const tables = Object.values(groupByTable(candidates))

    // A chunk of tables per probe bounds the locks one statement takes.
    for (let i = 0; i < tables.length; i += PROBE_TABLES) {
      const query = plans.getQueuesToResolve(this.#config.schema, tables.slice(i, i + PROBE_TABLES))
      const { rows } = await this.#db.executeSql(query.text, query.values)
      for (const row of rows) {
        const children = waiting.get(row.name) ?? new Set<string>()
        children.add(row.childName)
        waiting.set(row.name, children)
      }
    }

    if (waiting.size === 0) return 0

    // Group queues by partition table so each audit statement targets a single table and prunes to
    // the chunk's queue names (mirrors boss.supervise()'s grouping).
    const queueGroups = groupByTable(candidates.filter(q => waiting.has(q.name)))
    let total = 0

    for (const group of Object.values(queueGroups)) {
      if (this.#stopping) return total

      const { table } = group
      const names = [...group.names]

      while (names.length) {
        if (this.#stopping) return total

        const chunk = names.splice(0, 100)
        // The audit reads only these children's tables.
        const childNames = [...new Set(chunk.flatMap(name => [...waiting.get(name)!]))]

        let batches = 0
        let resolved = 0

        do {
          if (this.#stopping) return total

          resolved = this.#config.noMultiMutationCte
            ? await this.#manager.resolveFlowJobsDistributed(table, chunk, childNames)
            : await this.#resolveStandard(table, chunk, childNames)

          total += resolved

          if (resolved > 0) {
            this.emit(events.flow, { table, resolved })
          }
        } while (resolved >= plans.FLOW_BATCH_SIZE && ++batches < MAX_BATCHES_PER_PASS && !this.#stopping)
      }
    }

    return total
  }

  async #resolveStandard (table: string, names: string[], childNames: string[]): Promise<number> {
    const query = plans.resolveFlowJobs(this.#config.schema, table, names, childNames)
    const { rows } = await this.#db.executeSql(query.text, query.values)
    // CockroachDB returns integer columns as strings; coerce so the drain-loop comparison is numeric.
    return Number(rows[0]?.resolved ?? 0)
  }
}

export default Navigator
