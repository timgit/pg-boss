import { it } from 'vitest'
import { ctx, expect } from './hooks.ts'
import * as helper from './testHelper.ts'
import HalfOpenProxy from './halfOpenProxy.ts'
import { PgBoss } from '../src/index.ts'
import Registrar from '../src/registrar.ts'
import { TestClock } from '../src/clock.ts'
import type Manager from '../src/manager.ts'
import * as plans from '../src/plans.ts'
import type * as types from '../src/types.ts'

// The registrar against a database that answers each of its statements as a test says, for the
// failures and races a real one does not produce on demand.
const schema = 'registrar_test'
const HEARTBEAT_SECONDS = 10

type Statement = 'register' | 'countCrashRestarts' | 'crashRecountAt' | 'prune' | 'heartbeat' | 'stop' | 'getInstances'
type Handler = (values?: unknown[]) => Promise<{ rows: any[] }>

const statements: Record<Statement, string> = {
  register: plans.registerInstance(schema),
  countCrashRestarts: plans.countCrashRestarts(schema),
  crashRecountAt: plans.crashRecountAt(schema),
  prune: plans.pruneInstanceLives(schema, plans.INSTANCE_DEAD_KEPT_PER_NAME),
  heartbeat: plans.heartbeatInstance(schema),
  stop: plans.stopInstance(schema),
  getInstances: plans.getInstances(schema)
}

function setup (handlersFor: (clock: TestClock) => Partial<Record<Statement, Handler>> = () => ({})) {
  const clock = new TestClock()
  // A registration returns the row's started_on, which every heartbeat after it sends.
  const handlers = { register: async () => ({ rows: [{ startedOn: new Date() }] }), ...handlersFor(clock) }
  const calls: Statement[] = []
  const db: types.IDatabase = {
    async executeSql (text: string, values?: unknown[]) {
      const statement = (Object.keys(statements) as Statement[]).find(s => statements[s] === text)
      if (!statement) throw new Error(`unexpected statement: ${text}`)
      calls.push(statement)
      return handlers[statement] ? await handlers[statement](values) : { rows: [] }
    }
  }

  const manager = { getWipData: () => [] } as unknown as Manager
  const config = {
    schema,
    clock,
    registerInstance: true,
    instanceHeartbeatSeconds: HEARTBEAT_SECONDS
  } as unknown as types.ResolvedConstructorOptions

  const registrar = new Registrar('00000000-0000-0000-0000-000000000001', db, manager, config)
  const errors: Error[] = []
  registrar.on('error', err => errors.push(err))

  const count = (statement: Statement) => calls.filter(c => c === statement).length

  return { registrar, clock, errors, count }
}

describe('registrar', function () {
  it('emits a failed registration, registers again on the next beat, and beats after that', async function () {
    let registrations = 0
    const { registrar, clock, errors, count } = setup(() => ({
      register: async () => {
        if (++registrations === 1) throw new Error('register boom')
        return { rows: [{ startedOn: new Date() }] }
      }
    }))

    await registrar.start()
    expect(errors.map(e => e.message)).toEqual(['register boom'])

    // A beat samples the process before it writes, so the statement goes out after the tick returns.
    // The heartbeat cannot insert the row without the started_on a registration returns (#1004).
    await clock.tick(HEARTBEAT_SECONDS * 1000)
    await helper.until(() => count('prune') === 1)
    expect(count('register')).toBe(2)
    expect(count('countCrashRestarts')).toBe(1)
    expect(count('heartbeat')).toBe(0)

    await clock.tick(HEARTBEAT_SECONDS * 1000)
    await helper.until(() => count('heartbeat') === 1)
    expect(count('register')).toBe(2)

    await registrar.stop()
    expect(errors).toHaveLength(1)
  })

  it('does not stack a heartbeat on one still running, and emits one that fails', async function () {
    let fail!: (err: Error) => void
    const { registrar, clock, errors, count } = setup(() => ({
      heartbeat: () => new Promise((resolve, reject) => { fail = reject })
    }))

    await registrar.start()
    await clock.tick(HEARTBEAT_SECONDS * 1000)
    await helper.until(() => count('heartbeat') === 1)

    // Long enough for a second beat to have sampled and written, had it started.
    await clock.tick(HEARTBEAT_SECONDS * 1000)
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(count('heartbeat')).toBe(1)

    fail(new Error('heartbeat boom'))
    await registrar.stop()
    expect(errors.map(e => e.message)).toEqual(['heartbeat boom'])
  })

  it('cancels a crash recount still waiting when it stops', async function () {
    const { registrar, clock, count } = setup(clock => ({
      crashRecountAt: async () => ({ rows: [{ recountAt: new Date(clock.now() + 5000) }] })
    }))

    await registrar.start()
    expect(count('countCrashRestarts')).toBe(1)

    await registrar.stop()
    await clock.tick(60_000)
    expect(count('countCrashRestarts')).toBe(1)
  })

  it.each([['on the first failure', 1], ['across repeated failures', 2]] as const)('cancels a pending recount %s', async function (_, attempts) {
    const { registrar, clock, count } = setup(clock => ({
      crashRecountAt: async () => ({ rows: [{ recountAt: new Date(clock.now() + 5000) }] }),
      prune: async () => { throw new Error('prune boom') }
    }))
    registrar.removeAllListeners('error')

    for (let attempt = 1; attempt <= attempts; attempt++) {
      await expect(registrar.start(attempt)).rejects.toThrow('prune boom')
      await clock.tick(6_000)
      expect(count('countCrashRestarts')).toBe(attempt)
    }

    await registrar.stop()
    await clock.tick(60_000)
    expect(count('countCrashRestarts')).toBe(attempts)
    expect(count('stop')).toBe(1)
  })

  it.each([['without stopping first', false], ['after stop()', true]] as const)('registers again after a failed start %s', async function (_, stopFirst) {
    let attempts = 0
    const { registrar, clock, count } = setup(clock => ({
      crashRecountAt: async () => ({ rows: [{ recountAt: new Date(clock.now() + 5000) }] }),
      prune: async () => {
        if (++attempts === 1) throw new Error('prune boom')
        return { rows: [] }
      }
    }))
    registrar.removeAllListeners('error')

    await expect(registrar.start()).rejects.toThrow('prune boom')
    if (stopFirst) await registrar.stop()
    await registrar.start(stopFirst ? 1 : 2)
    await clock.tick(6_000)
    expect(count('countCrashRestarts')).toBe(3)
    await registrar.stop()
    await registrar.stop()
    expect(count('stop')).toBe(stopFirst ? 2 : 1)
  })

  it('waits for a running recount before rejecting start', async function () {
    const pruning = Promise.withResolvers<void>()
    const recount = Promise.withResolvers<void>()
    let counts = 0
    const { registrar, clock, count } = setup(clock => ({
      countCrashRestarts: async () => {
        if (++counts === 2) await recount.promise
        return { rows: [] }
      },
      crashRecountAt: async () => ({ rows: [{ recountAt: new Date(clock.now() + 5000) }] }),
      prune: async () => {
        await clock.tick(6_000)
        pruning.resolve()
        throw new Error('prune boom')
      }
    }))
    registrar.removeAllListeners('error')

    let rejected = false
    const starting = registrar.start().catch(err => {
      rejected = true
      return err
    })
    await pruning.promise
    await clock.tick(0)
    expect(rejected).toBe(false)
    recount.resolve()
    expect(await starting).toMatchObject({ message: 'prune boom' })
    expect(count('crashRecountAt')).toBe(2)
    await clock.tick(6_000)
    expect(count('countCrashRestarts')).toBe(2)
    await registrar.stop()
  })

  it('waits for a crash recount already running when it stops', async function () {
    let recounts = 0
    let release!: () => void
    const { registrar, clock, errors, count } = setup(clock => ({
      countCrashRestarts: async () => {
        if (recounts++ > 0) await new Promise<void>(resolve => { release = resolve })
        return { rows: [] }
      },
      crashRecountAt: async () => ({ rows: [{ recountAt: new Date(clock.now() + 5000) }] })
    }))

    await registrar.start()
    await clock.tick(6_000)
    expect(count('countCrashRestarts')).toBe(2)
    expect(count('crashRecountAt')).toBe(1)

    const stopping = registrar.stop()
    await clock.tick(0)
    expect(count('stop')).toBe(0)

    // The recount sends its second query before stop() returns. It does not schedule another.
    release()
    await stopping
    expect(count('crashRecountAt')).toBe(2)
    expect(count('stop')).toBe(1)
    await clock.tick(60_000)
    expect(count('countCrashRestarts')).toBe(2)
    expect(errors).toEqual([])
  })

  it('stops when a running crash recount fails and nothing listens for errors', async function () {
    let recounts = 0
    let fail!: (err: Error) => void
    const { registrar, clock, count } = setup(clock => ({
      countCrashRestarts: async () => {
        if (recounts++ > 0) await new Promise<void>((resolve, reject) => { fail = reject })
        return { rows: [] }
      },
      crashRecountAt: async () => ({ rows: [{ recountAt: new Date(clock.now() + 5000) }] })
    }))
    registrar.removeAllListeners('error')

    await registrar.start()
    await clock.tick(6_000)
    expect(count('countCrashRestarts')).toBe(2)

    const stopping = registrar.stop()
    fail(new Error('recount boom'))
    await stopping
    expect(count('stop')).toBe(1)
  })

  it('stops when a running heartbeat fails and nothing listens for errors', async function () {
    let fail!: (err: Error) => void
    const { registrar, clock, count } = setup(() => ({
      heartbeat: () => new Promise((resolve, reject) => { fail = reject })
    }))
    registrar.removeAllListeners('error')

    await registrar.start()
    await clock.tick(HEARTBEAT_SECONDS * 1000)
    await helper.until(() => count('heartbeat') === 1)

    const stopping = registrar.stop()
    fail(new Error('heartbeat boom'))
    await stopping
    expect(count('stop')).toBe(1)
  })

  it('stops when an adapter never settles the stop update', async function () {
    const { registrar, errors, count } = setup(() => ({
      stop: () => new Promise(() => {})
    }))

    await registrar.start()
    await registrar.stop()
    expect(count('stop')).toBe(1)
    expect(errors).toEqual([])
  })

  it('emits a crash recount that fails', async function () {
    let recounts = 0
    const { registrar, clock, errors } = setup(clock => ({
      countCrashRestarts: async () => {
        if (recounts++ > 0) throw new Error('recount boom')
        return { rows: [] }
      },
      crashRecountAt: async () => ({ rows: [{ recountAt: new Date(clock.now() + 5000) }] })
    }))

    await registrar.start()
    await clock.tick(6_000)
    expect(errors.map(e => e.message)).toEqual(['recount boom'])

    await registrar.stop()
  })

  it('parses json and numbers an adapter returns as text', async function () {
    const { registrar } = setup(() => ({
      getInstances: async () => ({
        rows: [{
          pid: '42',
          heartbeatSeconds: '30',
          poolMax: '10',
          poolTotal: null,
          poolIdle: undefined,
          poolWaiting: '0',
          workers: '[{"queue":"q"}]',
          metrics: '{"cpu":0.5}',
          config: '{"adapter":"custom"}',
          crashRestarts: '2'
        }]
      })
    }))

    const [row] = await registrar.getInstances(1000)

    expect(row.pid).toBe(42)
    expect(row.poolMax).toBe(10)
    expect(row.poolTotal).toBeNull()
    expect(row.poolIdle).toBeNull()
    expect(row.poolWaiting).toBe(0)
    expect(row.workers).toEqual([{ queue: 'q' }])
    expect(row.metrics).toEqual({ cpu: 0.5 })
    expect(row.config).toEqual({ adapter: 'custom' })
    expect(row.crashRestarts).toBe(2)
  })
})

helper.describeMultiConnectionOnly('registrar on a connection that goes silent', function () {
  it('closes the pool when the stop update gets no answer', async function () {
    const config = helper.getConfig()
    if (!config.host || !config.port) throw new Error('Postgres host and port are required')

    const proxy = new HalfOpenProxy(config.host, config.port)
    const port = await proxy.start()

    try {
      ctx.boss = new PgBoss({ ...ctx.bossConfig, host: '127.0.0.1', port, supervise: false, schedule: false })
      await ctx.boss.start()

      proxy.blackholeAll()

      // A stop that never settles would run into the test timeout.
      await ctx.boss.stop()
      await expect(ctx.boss.getQueues()).rejects.toThrow('Database not opened')
    } finally {
      await proxy.close()
    }
  })
})
