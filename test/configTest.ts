import { expect } from 'vitest'
import Db, { TRANSACTION_ROLLBACK_TIMEOUT_MS } from '../src/db.ts'
import { PgBoss, systemClock } from '../src/index.ts'
import * as Attorney from '../src/attorney.ts'
import * as helper from './testHelper.ts'
import { assertTruthy } from './testHelper.ts'
import packageJson from '../package.json' with { type: 'json' }
import { ctx } from './hooks.ts'

describe('config', function () {
  describe('backend profiles', function () {
    const flags = ['noSkipLocked', 'noMultiMutationCte', 'noTablePartitioning', 'noDeferrableConstraints', 'noAdvisoryLocks', 'noCoveringIndexes'] as const

    const trueFlags = (config: any) => flags.filter(f => config[f] === true)

    it('postgres (default) leaves all flags off', function () {
      const resolved = Attorney.getConfig({ connectionString: 'postgres://localhost/db' })
      expect(resolved.backend).toBe('postgres')
      expect(trueFlags(resolved)).toEqual([])
    })

    it('cockroachdb enables both runtime toggles and all four no* schema gates', function () {
      const resolved = Attorney.getConfig({ connectionString: 'postgres://localhost/db', backend: 'cockroachdb' })
      expect(trueFlags(resolved).sort()).toEqual([...flags].sort())
    })

    it('yugabytedb enables only noAdvisoryLocks + noTablePartitioning', function () {
      const resolved = Attorney.getConfig({ connectionString: 'postgres://localhost/db', backend: 'yugabytedb' })
      expect(trueFlags(resolved).sort()).toEqual(['noAdvisoryLocks', 'noTablePartitioning'].sort())
    })

    it('citus and pglite leave all flags off', function () {
      for (const backend of ['citus', 'pglite'] as const) {
        const resolved = Attorney.getConfig({ connectionString: 'postgres://localhost/db', backend })
        expect(trueFlags(resolved)).toEqual([])
      }
    })

    it('rejects an unknown backend', function () {
      expect(() => Attorney.getConfig({ connectionString: 'postgres://localhost/db', backend: 'nope' as any })).toThrow('backend must be one of')
    })
    describe('yugabytedb deprecation', function () {
      // process.emitWarning delivers on the next tick, so a warning from an earlier test is let through
      // before listening.
      async function deprecations (backend: any) {
        await new Promise(resolve => setImmediate(resolve))

        const seen: NodeJS.ErrnoException[] = []
        const listener = (w: Error) => seen.push(w as NodeJS.ErrnoException)

        process.on('warning', listener)

        try {
          Attorney.getConfig({ connectionString: 'postgres://localhost/db', backend })
          await new Promise(resolve => setImmediate(resolve))
        } finally {
          process.off('warning', listener)
        }

        return seen.filter(w => w.name === 'DeprecationWarning' && w.code === 'PGBOSS_DEP_YUGABYTEDB')
      }

      it('emits a DeprecationWarning for yugabytedb', async function () {
        const warnings = await deprecations('yugabytedb')
        expect(warnings).toHaveLength(1)
        expect(warnings[0].message).toContain('next major')
      })

      it('emits none for the other backends', async function () {
        for (const backend of ['postgres', 'cockroachdb', 'citus', 'pglite']) {
          expect(await deprecations(backend)).toHaveLength(0)
        }
      })
    })
  })

  describe('cronWorkerIntervalSeconds deprecation', function () {
    async function deprecations (options: object) {
      await new Promise(resolve => setImmediate(resolve))

      const seen: NodeJS.ErrnoException[] = []
      const listener = (w: Error) => seen.push(w as NodeJS.ErrnoException)

      process.on('warning', listener)

      try {
        Attorney.getConfig({ connectionString: 'postgres://localhost/db', ...options })
        await new Promise(resolve => setImmediate(resolve))
      } finally {
        process.off('warning', listener)
      }

      return seen.filter(w => w.name === 'DeprecationWarning' && w.code === 'PGBOSS_DEP_CRON_WORKER_INTERVAL')
    }

    // One test, because the warning is emitted once per process and the order of the checks matters.
    it('warns once when the option is set, and never for a config resolved without it', async function () {
      const resolved = Attorney.getConfig({ connectionString: 'postgres://localhost/db' })
      expect(resolved).not.toHaveProperty('cronWorkerIntervalSeconds')
      expect(await deprecations(resolved)).toHaveLength(0)

      expect(await deprecations({ cronWorkerIntervalSeconds: 5 })).toHaveLength(1)
      expect(await deprecations({ cronWorkerIntervalSeconds: 5 })).toHaveLength(0)
      expect(() => Attorney.getConfig({ connectionString: 'postgres://localhost/db', cronWorkerIntervalSeconds: 46 })).toThrow('cronWorkerIntervalSeconds must be between 1 and 45 seconds')
    })
  })

  describe('options set to undefined', function () {
    const options = {
      priority: undefined,
      retryLimit: undefined,
      expireInSeconds: undefined,
      retentionSeconds: undefined,
      deleteAfterSeconds: undefined
    }

    it('send() treats them as not set', function () {
      const { options: resolved } = Attorney.checkSendArgs(['queue', null, options])
      assertTruthy(resolved)
      expect(resolved.priority).toBe(0)
      expect('retryLimit' in resolved).toBe(false)
    })

    it('update() treats them as not set', function () {
      const { options: resolved } = Attorney.checkUpdateArgs(['queue', null, { id: 'a', ...options }])
      assertTruthy(resolved)
      expect(Object.keys(resolved)).toEqual(['id'])
    })

    it('send() treats a group tier set to undefined as not set', function () {
      const { options: resolved } = Attorney.checkSendArgs(['queue', null, { group: { id: 'tenant', tier: undefined } }])
      assertTruthy(resolved)
      expect(resolved.group).toEqual({ id: 'tenant', tier: undefined })
    })

    it('work() treats them as not set', function () {
      const { options: resolved } = Attorney.checkWorkArgs('queue', [{ batchSize: undefined, pollingIntervalSeconds: undefined, localConcurrency: undefined }, async () => {}])
      expect('batchSize' in resolved).toBe(false)
      expect('localConcurrency' in resolved).toBe(false)
      expect(resolved.pollingInterval).toBe(Attorney.checkWorkArgs('queue', [async () => {}]).options.pollingInterval)
    })

    it('fetch() treats them as not set', function () {
      expect(Attorney.checkFetchArgs('queue', { batchSize: undefined, ignoreStartAfter: undefined })).toEqual({})
    })

    it('the constructor treats them as not set', function () {
      const connectionString = 'postgres://localhost/db'
      const resolved = Attorney.getConfig({ connectionString, maintenanceIntervalSeconds: undefined, monitorIntervalSeconds: undefined })
      const defaults = Attorney.getConfig({ connectionString })
      expect(resolved.maintenanceIntervalSeconds).toBe(defaults.maintenanceIntervalSeconds)
      expect(resolved.monitorIntervalSeconds).toBe(defaults.monitorIntervalSeconds)
    })
  })

  describe('expiration limit', function () {
    const MAX_EXPIRE_SECONDS = Attorney.POLICY.MAX_JOB_EXPIRATION_DAYS * 86400

    it('should accept an expiration of exactly the maximum', function () {
      expect(MAX_EXPIRE_SECONDS * 1000 + TRANSACTION_ROLLBACK_TIMEOUT_MS).toBeLessThan(2 ** 31)
      expect(() => Attorney.checkSendArgs(['queue', null, { expireInSeconds: MAX_EXPIRE_SECONDS }])).not.toThrow()
      expect(() => Attorney.validateQueueArgs({ expireInSeconds: MAX_EXPIRE_SECONDS })).not.toThrow()
    })

    it('should reject an expiration above the maximum', function () {
      const overLimit = MAX_EXPIRE_SECONDS + 1
      expect(() => Attorney.checkSendArgs(['queue', null, { expireInSeconds: overLimit }])).toThrow('cannot exceed')
      expect(() => Attorney.validateQueueArgs({ expireInSeconds: overLimit })).toThrow('cannot exceed')
    })

    it('should keep maintenance intervals bounded to one day', function () {
      const config = { connectionString: 'postgres://localhost/db' }
      const intervalLimit = 86400

      for (const option of ['superviseIntervalSeconds', 'maintenanceIntervalSeconds', 'monitorIntervalSeconds', 'queueCacheIntervalSeconds', 'reindexIntervalSeconds']) {
        expect(() => Attorney.getConfig({ ...config, [option]: intervalLimit })).not.toThrow()
        expect(() => Attorney.getConfig({ ...config, [option]: intervalLimit + 1 })).toThrow('cannot exceed')
      }

      expect(Attorney.getConfig(config).maintenanceIntervalSeconds).toBe(intervalLimit)
    })
  })

  describe('startAfter validation', function () {
    it('rejects an invalid Date through send() and update()', function () {
      expect(() => Attorney.checkSendArgs(['queue', null, { startAfter: new Date('nope') }])).toThrow('startAfter must be a valid Date')
      expect(() => Attorney.checkUpdateArgs(['queue', null, { id: 'a', startAfter: new Date('nope') }])).toThrow('startAfter must be a valid Date')
    })

    it('rejects a non-finite number of seconds', function () {
      for (const startAfter of [NaN, Infinity, -Infinity]) {
        expect(() => Attorney.checkSendArgs(['queue', null, { startAfter }])).toThrow('startAfter must be a finite number of seconds')
        expect(() => Attorney.checkUpdateArgs(['queue', null, { id: 'a', startAfter }])).toThrow('startAfter must be a finite number of seconds')
      }
    })

    it('rejects values that are not a number, string, or Date', function () {
      for (const startAfter of [true, {}, []]) {
        expect(() => Attorney.checkSendArgs(['queue', null, { startAfter }])).toThrow('startAfter must be a number, string, or Date')
        expect(() => Attorney.checkUpdateArgs(['queue', null, { id: 'a', startAfter }])).toThrow('startAfter must be a number, string, or Date')
      }
    })

    it('keeps the values that already worked', function () {
      const sendStartAfter = (startAfter: any) => Attorney.checkSendArgs(['queue', null, { startAfter }]).options?.startAfter
      const updateStartAfter = (startAfter: any) => Attorney.checkUpdateArgs(['queue', null, { id: 'a', startAfter }]).options?.startAfter

      expect(sendStartAfter(90)).toBe('90')
      expect(sendStartAfter(0)).toBeUndefined()
      expect(sendStartAfter('1 hour')).toBe('1 hour')
      expect(sendStartAfter(null)).toBeUndefined()
      expect(updateStartAfter(0)).toBe('0')
      expect(updateStartAfter(-5)).toBe('-5')
    })
  })

  describe('reindex', function () {
    const config = { connectionString: 'postgres://localhost/db' }
    const MAX_EXPIRE_SECONDS = Attorney.POLICY.MAX_EXPIRATION_HOURS * 60 * 60

    it('should default to enabled on a daily interval', function () {
      const resolved = Attorney.getConfig(config)
      expect(resolved.reindex).toBe(true)
      expect(resolved.reindexIntervalSeconds).toBe(MAX_EXPIRE_SECONDS)
    })

    it('should accept a boolean or a thresholds object', function () {
      expect(Attorney.getConfig({ ...config, reindex: false }).reindex).toBe(false)
      expect(() => Attorney.getConfig({ ...config, reindex: {} })).not.toThrow()
      expect(() => Attorney.getConfig({
        ...config,
        reindex: { minPages: 0, maxEntriesPerPage: 0.5, minSizeRatio: 0, maxIndexBytes: 1, force: false }
      })).not.toThrow()
      expect(() => Attorney.getConfig({ ...config, reindex: 'yes' as never }))
        .toThrow('reindex must be a boolean or an options object')
      expect(() => Attorney.getConfig({ ...config, reindex: null as never }))
        .toThrow('reindex must be a boolean or an options object')
    })

    it('should reject thresholds that are not positive numbers', function () {
      expect(() => Attorney.getConfig({ ...config, reindex: { minPages: -1 } }))
        .toThrow('reindex.minPages must be an integer >= 0')
      expect(() => Attorney.getConfig({ ...config, reindex: { minPages: 1.5 } }))
        .toThrow('reindex.minPages must be an integer >= 0')
      expect(() => Attorney.getConfig({ ...config, reindex: { maxEntriesPerPage: 0 } }))
        .toThrow('reindex.maxEntriesPerPage must be a number > 0')
      expect(() => Attorney.getConfig({ ...config, reindex: { minSizeRatio: -1 } }))
        .toThrow('reindex.minSizeRatio must be a number >= 0')
      expect(() => Attorney.getConfig({ ...config, reindex: { maxIndexBytes: 0 } }))
        .toThrow('reindex.maxIndexBytes must be an integer > 0')
    })

    // force means "run now, rebuild everything"; on the background timer that would rebuild every
    // job index on every interval, which is never the intent.
    it('should reject force in constructor options', function () {
      expect(() => Attorney.getConfig({ ...config, reindex: { force: true } }))
        .toThrow('reindex.force cannot be set in constructor options')
    })

    it('should bound the interval like the other maintenance intervals', function () {
      expect(() => Attorney.getConfig({ ...config, reindexIntervalSeconds: 0 }))
        .toThrow('reindexIntervalSeconds must be at least every second')
      expect(() => Attorney.getConfig({ ...config, reindexIntervalSeconds: MAX_EXPIRE_SECONDS + 1 }))
        .toThrow('reindexIntervalSeconds cannot exceed')
      expect(() => Attorney.getConfig({ ...config, reindexIntervalSeconds: MAX_EXPIRE_SECONDS })).not.toThrow()
    })
  })

  it('should allow a 50 character custom schema name', async function () {
    const config = ctx.bossConfig

    // 46 characters in ctx.schema
    config.schema = `${ctx.schema}1234`

    await helper.dropSchema(config.schema)

    expect(config.schema.length).toBe(50)

    ctx.boss = new PgBoss(config)

    await ctx.boss.start()

    await ctx.boss.stop()

    await helper.dropSchema(config.schema)
  })

  it('should not allow more than 50 characters in schema name', async function () {
    const config = ctx.bossConfig

    // 46 characters in ctx.schema
    config.schema = `${ctx.schema}12345`

    await helper.dropSchema(config.schema)

    expect(config.schema.length > 50).toBeTruthy()

    expect(() => new PgBoss(config)).toThrow()
  })

  it('treats options set to undefined as their defaults', function () {
    const resolved = Attorney.getConfig({
      connectionString: 'postgres://localhost/db',
      schedule: undefined,
      supervise: undefined,
      migrate: undefined,
      createSchema: undefined,
      useListenNotify: undefined,
      reindex: undefined
    })

    expect(resolved.schedule).toBe(true)
    expect(resolved.supervise).toBe(true)
    expect(resolved.migrate).toBe(true)
    expect(resolved.createSchema).toBe(true)
    expect(resolved.useListenNotify).toBe(false)
    expect(resolved.reindex).toBe(true)
  })

  describe('clock', function () {
    const stubClock = () => ({
      now: () => 0,
      setTimeout: () => null,
      clearTimeout: () => {},
      setInterval: () => null,
      clearInterval: () => {}
    })

    it('defaults to the system clock', function () {
      const resolved = Attorney.getConfig({ connectionString: 'postgres://localhost/db' })
      expect(resolved.clock).toBe(systemClock)
    })

    it('treats clock: undefined as the default', function () {
      const resolved = Attorney.getConfig({ connectionString: 'postgres://localhost/db', clock: undefined })
      expect(resolved.clock).toBe(systemClock)
    })

    it('accepts any object implementing the five clock methods', function () {
      const clock = stubClock()
      const resolved = Attorney.getConfig({ connectionString: 'postgres://localhost/db', clock })
      expect(resolved.clock).toBe(clock)
    })

    it('rejects a clock missing a method', function () {
      const { setInterval, ...partial } = stubClock()
      expect(() => Attorney.getConfig({ connectionString: 'postgres://localhost/db', clock: partial as any }))
        .toThrow('clock must implement setInterval()')
    })
  })

  it('compatibility flags are derived from the backend, not user-settable', function () {
    // The individual flags are internal; supplying them directly has no effect, only
    // `backend` determines them. (Passed through `as any` since they are not public options.)
    const resolved = Attorney.getConfig({ connectionString: 'postgres://localhost/db', noSkipLocked: true, noTablePartitioning: true } as any)
    expect(resolved.backend).toBe('postgres')
    expect((resolved as any).noSkipLocked).toBe(false)
    expect((resolved as any).noTablePartitioning).toBe(false)
  })

  // Both fake YugabyteDB's version() over a real database, which has to run what the default and
  // the yugabytedb profiles emit. CockroachDB runs neither.
  helper.itPostgresOnly('should warn when YugabyteDB is detected without the yugabytedb backend', async function () {
    const realDb = await helper.getDb()
    const warnings: any[] = []

    try {
      const boss = new PgBoss({
        ...ctx.bossConfig,
        db: {
          async executeSql (sql: string, values: any[]) {
            if (/^\s*SELECT version\(\)/i.test(sql)) {
              return { rows: [{ version: 'PostgreSQL 15.12-YB-2025.2.3.2-b0 on x86_64-pc-linux-gnu' }] }
            }
            return realDb.executeSql(sql, values)
          }
        }
      })

      boss.on('warning', (w: any) => warnings.push(w))

      await boss.start()
      await boss.stop({ close: false, graceful: false })

      const ybWarning = warnings.find(w => w.type === 'unsupported_backend')
      expect(ybWarning).toBeTruthy()
      expect(ybWarning.data).toEqual({ backend: 'yugabytedb' })
      expect(ybWarning.message).toContain("backend: 'yugabytedb'")
    } finally {
      await realDb.close()
    }
  })

  helper.itPostgresOnly('should not warn about YugabyteDB when the yugabytedb backend is selected', async function () {
    const realDb = await helper.getDb()
    const warnings: any[] = []

    try {
      const boss = new PgBoss({
        ...ctx.bossConfig,
        backend: 'yugabytedb',
        db: {
          async executeSql (sql: string, values: any[]) {
            if (/^\s*SELECT version\(\)/i.test(sql)) {
              return { rows: [{ version: 'PostgreSQL 15.12-YB-2025.2.3.2-b0 on x86_64-pc-linux-gnu' }] }
            }
            return realDb.executeSql(sql, values)
          }
        }
      })

      boss.on('warning', (w: any) => warnings.push(w))

      await boss.start()
      await boss.stop({ close: false, graceful: false })

      expect(warnings.find(w => w.type === 'unsupported_backend')).toBeUndefined()
    } finally {
      await realDb.close()
    }
  })

  helper.itPglite('should accept a connectionString property', async function () {
    const connectionString = helper.getConnectionString()
    ctx.boss = new PgBoss({ connectionString, schema: ctx.bossConfig.schema, backend: ctx.bossConfig.backend })

    await ctx.boss.start()
  })

  it('should not allow calling job instance functions if not started', async function () {
    const boss = new PgBoss(ctx.bossConfig)

    await expect(async () => {
      await boss.send('queue1')
    }).rejects.toThrow()
  })

  it('start() should return instance after', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const result2 = await ctx.boss.start()
    expect(result2).toBeTruthy()
  })

  it('should allow start() retry after a startup error', async function () {
    let calls = 0
    const db = {
      async executeSql () {
        calls += 1
        throw new Error('startup failed')
      }
    }
    const boss = new PgBoss({ db, migrate: false, supervise: false, schedule: false })

    await expect(boss.start()).rejects.toThrow('startup failed')
    const callsAfterFirst = calls

    await expect(boss.start()).rejects.toThrow('startup failed')

    // start() must re-attempt on retry (not get stuck), so the db is touched again
    expect(calls).toBeGreaterThan(callsAfterFirst)
  })

  helper.itPglite('isInstalled() should indicate whether db schema is installed', async function () {
    const db = new Db(ctx.bossConfig)
    await db.open()

    ctx.boss = new PgBoss({ ...ctx.bossConfig, db })
    expect(await ctx.boss.isInstalled()).toBe(false)
    await ctx.boss.start()
    expect(await ctx.boss.isInstalled()).toBe(true)
  })

  it('schemaVersion() should return current version', async function () {
    ctx.boss = await helper.start(ctx.bossConfig)
    const version = await ctx.boss.schemaVersion()
    expect(version).toBe(packageJson.pgboss.schema)
  })
})
