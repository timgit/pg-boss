import { describe, it, beforeEach, afterEach, expect } from 'vitest'
import { execFile, spawnSync, type ExecFileException } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { writeFileSync, unlinkSync, existsSync } from 'node:fs'
import { getConfig, getConnectionString, getDb, itPostgresOnly, describePglite, isCockroachDb } from './testHelper.ts'
import { ctx } from './hooks.ts'
import { isDistributedBackend, distributedTimeout } from './timeouts.ts'
import * as plans from '../src/plans.ts'
import { rollback } from '../src/migrationStore.ts'
import packageJson from '../package.json' with { type: 'json' }

const cliFile = resolve(import.meta.dirname, '../src/cli.ts')
const execFileAsync = promisify(execFile)

// The backend the suite runs against, as an operator would declare it to the CLI, for the commands
// that reach a database. Without it the CLI emits stock-PostgreSQL schema, which CockroachDB rejects.
// Offline commands keep the default, since some of them test it.
const backendEnv = (args: string[]): NodeJS.ProcessEnv =>
  isCockroachDb && args.includes('--connection-string') ? { PGBOSS_BACKEND: 'cockroachdb' } : {}

// Pass paths and options as arguments so the shell cannot split or expand them.
async function execCli (args: string[], options: {
  expectedOutput?: string
  expectedErrorMessage?: string
  env?: NodeJS.ProcessEnv
} = {}) {
  const result = await execFileAsync(process.execPath, ['--import=tsx', cliFile, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...backendEnv(args), ...options.env }
  }).then(
    result => ({ ...result, code: 0 }),
    (error: ExecFileException & { stdout: string, stderr: string }) => {
      if (!options.expectedErrorMessage) throw error
      return { stdout: error.stdout, stderr: error.stderr, code: error.code }
    }
  )

  if (options.expectedErrorMessage) {
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(options.expectedErrorMessage)
  }
  if (options.expectedOutput) {
    expect(result.stdout).toContain(options.expectedOutput)
  }
  return result
}

// Some commands report failure on stdout. Keep the exit code available for their assertions.
function runCli (args: string[]): { stdout: string, stderr: string, code: number | null } {
  const result = spawnSync(process.execPath, ['--import=tsx', cliFile, ...args], { encoding: 'utf-8', env: { ...process.env, ...backendEnv(args) } })
  if (result.error) throw result.error
  return { stdout: result.stdout || '', stderr: result.stderr || '', code: result.status }
}
const currentSchemaVersion = packageJson.pgboss.schema

// The CLI runs in a subprocess that connects by connection string; PGlite is in-process only.
// Each CLI call starts node and loads the CLI through tsx, which takes about 400ms on an idle
// machine. With the suite's files running in parallel a call takes several times that. A test with a
// few calls then outgrows the 10s default. Lifting only, per the rule in test/timeouts.ts.
describePglite('cli', { timeout: isDistributedBackend ? distributedTimeout : 30000 }, function () {
  describe('help', function () {
    it('should show help with --help flag', async function () {
      await execCli(['--help'], {
        expectedOutput: 'pg-boss CLI'
      })
    })

    it('should show help with -h flag', async function () {
      await execCli(['-h'], {
        expectedOutput: 'Usage: pg-boss <command>'
      })
    })

    it('should show help when no command provided', async function () {
      await execCli([], {
        expectedOutput: 'Commands:'
      })
    })

    it('should list all available commands in help', async function () {
      await execCli(['--help'], {
        expectedOutput: 'migrate'
      })
      await execCli(['--help'], {
        expectedOutput: 'create'
      })
      await execCli(['--help'], {
        expectedOutput: 'version'
      })
      await execCli(['--help'], {
        expectedOutput: 'plans'
      })
      await execCli(['--help'], {
        expectedOutput: 'rollback'
      })
      await execCli(['--help'], {
        expectedOutput: 'doctor'
      })
    })

    it('should show environment variables documentation', async function () {
      await execCli(['--help'], {
        expectedOutput: 'PGBOSS_DATABASE_URL'
      })
      await execCli(['--help'], {
        expectedOutput: 'PGBOSS_HOST'
      })
    })
  })

  describe('plans', function () {
    it('should output create SQL plans', async function () {
      await execCli(['plans', 'create'], {
        expectedOutput: 'CREATE SCHEMA'
      })
    })

    it('should output migrate SQL plans', async function () {
      await execCli(['plans', 'migrate'], {
        expectedOutput: 'SQL to migrate'
      })
    })

    it('should inline async index builds in migrate plans (no BAM worker runs an exported script)', async function () {
      const result = await execCli(['plans', 'migrate'])
      expect(result.stdout).toContain('CONCURRENTLY IF NOT EXISTS')
      // the inert BAM enqueue must not appear in an exported script
      expect(result.stdout).not.toMatch(/SELECT\s+\S*job_table_run_async\(/)
    })

    it('should note the missing connection in migrate plans when none is provided', async function () {
      const result = await execCli(['plans', 'migrate'])
      expect(result.stdout).toContain('no database connection provided')
    })

    it('should output rollback SQL plans', async function () {
      await execCli(['plans', 'rollback'], {
        expectedOutput: 'SQL to rollback'
      })
    })

    it('should output uninstall SQL plans', async function () {
      const result = await execCli(['plans', 'uninstall', '--schema', 'custom_schema'])
      expect(result.stdout).toContain('DROP TABLE IF EXISTS custom_schema.')
      expect(result.stdout).toContain('custom_schema.job,')
      expect(result.stdout).toContain('DROP TYPE IF EXISTS custom_schema.job_state')
    })

    it('should use custom schema in plans', async function () {
      await execCli(['plans', 'create', '--schema', 'custom_schema'], {
        expectedOutput: 'custom_schema'
      })
    })

    it('should shape plans for the declared backend, not for stock postgres', async function () {
      // The CLI takes a connection string, which says nothing about which engine answers it. Without
      // --backend it emits stock-PostgreSQL schema, and a CockroachDB target then fails partway
      // through a migration on partitioning, advisory locks or a column written in the transaction
      // that added it. Asserted on printed SQL so it needs no cluster.
      const postgres = await execCli(['plans', 'create'])
      const cockroach = await execCli(['plans', 'create', '--backend', 'cockroachdb'])

      expect(postgres.stdout).toContain('PARTITION BY LIST')
      expect(cockroach.stdout).not.toContain('PARTITION BY LIST')

      const migratePostgres = await execCli(['plans', 'migrate'])
      const migrateCockroach = await execCli(['plans', 'migrate', '--backend', 'cockroachdb'])

      expect(migratePostgres.stdout).toContain('pg_advisory_xact_lock')
      expect(migrateCockroach.stdout).not.toContain('pg_advisory_xact_lock')

      // and the same-transaction backfill, which is the statement that blocked the upgrade outright
      expect(migratePostgres.stdout).toMatch(/UPDATE \S+\.queue SET monitor_claim_on/)
      expect(migrateCockroach.stdout).not.toMatch(/UPDATE \S+\.queue SET monitor_claim_on/)
    })

    it('should reject an unknown backend and the library-only one', async function () {
      await execCli(['plans', 'create', '--backend', 'oracle'], {
        expectedErrorMessage: 'backend must be one of'
      })

      await execCli(['plans', 'create', '--backend', 'pglite'], {
        expectedErrorMessage: 'cannot be used from the CLI'
      })
    })

    it('should error on unknown plans subcommand', async function () {
      await execCli(['plans', 'unknown'], {
        expectedErrorMessage: 'Unknown plans subcommand'
      })
    })
  })

  describe('error handling', function () {
    it('should error when no database connection configured', async function () {
      await execCli(['migrate'], {
        expectedErrorMessage: 'No database connection configured'
      })
    })

    it('should error on unknown command', async function () {
      // Use plans command context since unknown command check happens before connection
      await execCli(['unknowncommand'], {
        expectedErrorMessage: 'Unknown command'
      })
    })

    it.each(['abc', '5432abc', '0', '65536', ''])('should error on an invalid --port (%j)', async function (port) {
      await execCli(['version', '--host=127.0.0.1', `--port=${port}`], {
        expectedErrorMessage: `--port must be a port number from 1 to 65535. Received: "${port}"`
      })
    })

    it('should error on an invalid PGBOSS_PORT', async function () {
      // Kubernetes sets this value for a service named pgboss.
      const env = { PGBOSS_PORT: 'tcp://10.0.0.1:5432' }

      await execCli(['version', '--host=127.0.0.1'], {
        env,
        expectedErrorMessage: 'PGBOSS_PORT must be a port number'
      })

      // --port takes precedence over the variable. Nothing listens on port 1.
      await execCli(['version', '--host=127.0.0.1', '--port=1'], {
        env,
        expectedErrorMessage: 'ECONNREFUSED 127.0.0.1:1'
      })

      // A connection string overrides both.
      await execCli(['version', '--connection-string', 'postgres://postgres@127.0.0.1:1/pgboss'], {
        env,
        expectedErrorMessage: 'ECONNREFUSED 127.0.0.1:1'
      })
    })

    it.each([
      { args: ['--shcema', 'app'], message: "Unknown option '--shcema'" },
      { args: ['--schema'], message: "Option '-s, --schema <value>' argument missing" },
      { args: ['--ssl=true'], message: "Option '--ssl' does not take an argument" }
    ])('should error on an invalid option without a stack trace ($args)', async function ({ args, message }) {
      const result = await execCli(['migrate', ...args], {
        expectedErrorMessage: `Error: ${message}\nRun "pg-boss --help" for more information.\n`
      })
      expect(result.stderr).not.toMatch(/^\s+at /m)
    })
  })

  describe('config file', function () {
    const configPath = resolve(import.meta.dirname, 'test-pgboss config.json')

    afterEach(function () {
      if (existsSync(configPath)) {
        unlinkSync(configPath)
      }
    })

    it.each(['create', 'migrate'])('should print only SQL for plans %s with a config file', async function (subCommand) {
      writeFileSync(configPath, JSON.stringify({ schema: 'test_config_schema' }))

      const result = await execCli(['plans', subCommand, '--config', configPath], {
        expectedOutput: 'test_config_schema.'
      })
      expect(result.stdout.startsWith('-- SQL to ')).toBe(true)
      expect(result.stderr).not.toContain('Loaded config from')
    })

    it('should error when the specified config file does not exist', async function () {
      const missingPath = resolve(import.meta.dirname, 'missing-pgboss-config.json')

      await execCli(['plans', 'create', '--config', missingPath], {
        expectedErrorMessage: `Config file not found: ${missingPath}`
      })
    })

    it('should error when the specified config file is empty', async function () {
      await execCli(['plans', 'create', '--config='], {
        expectedErrorMessage: 'Config file not found'
      })
    })

    it('should check the port in the config file', async function () {
      writeFileSync(configPath, JSON.stringify({ host: '127.0.0.1', port: 'abc' }))
      await execCli(['version', '--config', configPath], {
        expectedErrorMessage: 'port in the config file must be a port number'
      })

      writeFileSync(configPath, JSON.stringify({ host: '127.0.0.1', port: 1 }))
      await execCli(['version', '--config', configPath], {
        expectedErrorMessage: 'ECONNREFUSED 127.0.0.1:1'
      })
    })

    it.each([
      'postgres://user:secret@localhost/db',
      ' postgres://user:secret@localhost/db'
    ])('should error without printing it when --config is given a connection string (%j)', async function (value) {
      const result = await execCli(['plans', 'create', '-c', value], {
        expectedErrorMessage: 'Pass a connection string with --connection-string'
      })

      expect(result.stderr).not.toContain('secret')
    })
  })

  // Every test gets its own schema from hooks.ts, hashed from the test's own name, so no two tests
  // (or a timed-out test still running) ever share one.
  describe('database operations', function () {
    const connectionString = getConnectionString()

    describe('version', function () {
      let schema = ''

      beforeEach(function () {
        schema = ctx.schema
      })

      it('should report when pg-boss is not installed (version)', async function () {
        await execCli(
          ['version', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'not installed' }
        )
      })

      it('should report current version after installation', async function () {
        // First create the schema
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        // Then check version
        await execCli(
          ['version', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Current schema version' }
        )
      })
    })

    describe('create', function () {
      let schema = ''

      beforeEach(function () {
        schema = ctx.schema
      })

      it('should create pg-boss schema', async function () {
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )
      })

      it('should report if schema already exists', async function () {
        // Create first time
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        // Try to create again
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'already installed' }
        )
      })

      it('should support dry-run mode (create)', async function () {
        const result = await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema, '--dry-run']
        )
        expect(result.stdout).toContain('SQL to create')

        // Verify schema was not actually created
        await execCli(
          ['version', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'not installed' }
        )
      })
    })

    describe('migrate', function () {
      let schema = ''

      beforeEach(function () {
        schema = ctx.schema
      })

      it('should create schema if not exists during migrate', async function () {
        await execCli(
          ['migrate', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )
      })

      it('should report when already at latest version', async function () {
        // First create the schema
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        // Then try to migrate
        await execCli(
          ['migrate', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'already at version' }
        )
      })

      it('should support dry-run mode (migrate)', async function () {
        const result = await execCli(
          ['migrate', '--connection-string', connectionString, '--schema', schema, '--dry-run']
        )
        expect(result.stdout).toContain('SQL to migrate')
      })

      it('should inline async index builds in migrate dry-run output', async function () {
        const result = await execCli(
          ['migrate', '--connection-string', connectionString, '--schema', schema, '--dry-run']
        )
        expect(result.stdout).toContain('CONCURRENTLY IF NOT EXISTS')
      })

      it('dry-run reads the actual installed version instead of always assuming 0', async function () {
        // install the latest schema first
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        // a dry-run must now detect the DB is already current rather than printing a bogus
        // "from version 0 to latest" script
        const result = await execCli(
          ['migrate', '--connection-string', connectionString, '--schema', schema, '--dry-run']
        )
        expect(result.stdout).toContain('already at version')
        expect(result.stdout).not.toContain('from version 0')
      })
    })

    describe('inline async migration', function () {
      let schema = ''

      beforeEach(function () {
        schema = ctx.schema
      })

      it('should omit the missing-connection note in migrate plans when a connection is provided', async function () {
        const result = await execCli(
          ['plans', 'migrate', '--connection-string', connectionString, '--schema', schema]
        )
        expect(result.stdout).toContain('CONCURRENTLY IF NOT EXISTS')
        expect(result.stdout).not.toContain('no database connection provided')
      })

      itPostgresOnly('should build i7/i8 indexes via the CLI apply path with no BAM worker', async function () {
        // Install the latest schema, then roll back below the versions that add i7 (v27) and i8
        // (v28) so both async indexes are dropped. That simulates a database where the BAM builds
        // never ran (#766). The rollbacks run in-process, because a CLI process per version spends
        // most of the test's budget starting node.
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        const db = await getDb()
        for (let v = currentSchemaVersion; v > 26; v--) {
          await db.executeSql(rollback(schema, v))
        }
        await db.close()

        const indexNames = async () => {
          const db = await getDb()
          const result = await db.executeSql(
            `SELECT indexname FROM pg_indexes WHERE schemaname = '${schema}' AND indexname IN ('job_common_i7', 'job_common_i8')`
          )
          await db.close()
          return result.rows.map((row: { indexname: string }) => row.indexname).sort()
        }

        expect(await indexNames()).toHaveLength(0)

        // `pg-boss migrate` re-applies v27..latest, running the inlined CONCURRENTLY builds
        // one at a time after the migration transaction. No BAM worker involved
        await execCli(
          ['migrate', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully migrated' }
        )

        expect(await indexNames()).toEqual(['job_common_i7', 'job_common_i8'])
      }, 30_000)

      // The builds run after the version commits, so a failed one is handed to the operator rather
      // than left for a BAM worker that has no row for it.
      itPostgresOnly('should print the index builds left to run when one fails after the version commits', async function () {
        runCli(['create', '--connection-string', connectionString, '--schema', schema])

        // roll back below v46, which adds i15, i16 and i17
        for (let v = currentSchemaVersion; v > 45; v--) {
          runCli(['rollback', '--connection-string', connectionString, '--schema', schema])
        }

        const db = await getDb()
        const trigger = `${schema}_fail_i16`

        try {
          await db.executeSql(`
            CREATE FUNCTION ${schema}.fail_i16() RETURNS event_trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF current_query() LIKE '%i16 ON ${schema}.%' THEN
                RAISE EXCEPTION 'job_i16 refused';
              END IF;
            END $$`)
          await db.executeSql(`CREATE EVENT TRIGGER ${trigger} ON ddl_command_start WHEN TAG IN ('CREATE INDEX') EXECUTE FUNCTION ${schema}.fail_i16()`)

          const result = runCli(['migrate', '--connection-string', connectionString, '--schema', schema])

          expect(result.code).toBe(1)
          expect(result.stderr).toContain(`is at version ${currentSchemaVersion}, but a background migration command failed: job_i16 refused`)
          expect(result.stderr).toMatch(/i16 ON/)
          expect(result.stderr).toMatch(/i17 ON/)
          expect(result.stderr).not.toMatch(/i15 ON/)
        } finally {
          await db.executeSql(`DROP EVENT TRIGGER IF EXISTS ${trigger}`)
          await db.close()
        }
      }, 30_000)
    })

    describe('rollback', function () {
      let schema = ''

      beforeEach(function () {
        schema = ctx.schema
      })

      it('should report when pg-boss is not installed (rollback)', async function () {
        await execCli(
          ['rollback', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'not installed' }
        )
      })

      it('should rollback last migration', async function () {
        // First create the schema
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        // Then rollback
        await execCli(
          ['rollback', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully rolled back' }
        )
      })

      it('should support dry-run mode for rollback', async function () {
        // First create the schema
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        // Get version before
        const db = await getDb()
        const beforeResult = await db.executeSql(`SELECT version FROM ${schema}.version`)
        const versionBefore = Number(beforeResult.rows[0].version)

        // Dry run rollback
        const result = await execCli(
          ['rollback', '--connection-string', connectionString, '--schema', schema, '--dry-run']
        )
        expect(result.stdout).toContain('SQL to rollback')

        // Verify version unchanged
        const afterResult = await db.executeSql(`SELECT version FROM ${schema}.version`)
        const versionAfter = Number(afterResult.rows[0].version)
        await db.close()

        expect(versionBefore).toBe(versionAfter)
      })
    })

    describe('reindex', function () {
      let schema = ''

      beforeEach(function () {
        schema = ctx.schema
      })

      const createSchema = () => execCli(
        ['create', '--connection-string', connectionString, '--schema', schema],
        { expectedOutput: 'Successfully created' }
      )

      // Drains a 30k-job backlog so job_common_i11 and job_common_pkey keep the pages they grew.
      async function bloatIndexes () {
        const db = await getDb()
        await db.executeSql(`SELECT ${schema}.create_queue('churn', '{"policy":"standard"}'::jsonb)`)
        await db.executeSql(`
          INSERT INTO ${schema}.job (id, name, data, start_after, keep_until, policy)
          SELECT gen_random_uuid(), 'churn', '{}'::jsonb, now() + (random() * interval '1 day'), now() + interval '14 days', 'standard'
          FROM generate_series(1, 30000)
        `)
        await db.executeSql(`DELETE FROM ${schema}.job WHERE name = 'churn'`)
        await db.executeSql(`VACUUM (ANALYZE) ${schema}.job_common`)
        await db.close()
      }

      it('should report when pg-boss is not installed (reindex)', function () {
        const { stdout, code } = runCli(['reindex', '--connection-string', connectionString, '--schema', schema])
        expect(stdout).toContain('not installed')
        expect(code).toBe(1)
      })

      it('should report nothing to do on a fresh schema', async function () {
        await createSchema()

        const { stdout, stderr, code } = runCli(['reindex', '--connection-string', connectionString, '--schema', schema])

        // CockroachDB rejects REINDEX, which the declared backend answers without a round trip.
        if (isCockroachDb) {
          expect(stderr).toContain('Reindexing is not supported on the cockroachdb backend')
          expect(code).toBe(1)
          return
        }

        expect(stdout).toContain('No bloated indexes found')
        expect(code).toBe(0)
      })

      itPostgresOnly('should print the statements with --dry-run without running them', async function () {
        await createSchema()
        await bloatIndexes()

        const { stdout, code } = runCli(['reindex', '--connection-string', connectionString, '--schema', schema, '--dry-run'])
        expect(stdout).toContain('REINDEX INDEX CONCURRENTLY')
        expect(stdout).toContain('job_common_i11')
        expect(code).toBe(0)

        const db = await getDb()
        const { rows } = await db.executeSql(`SELECT pg_relation_size('${schema}.job_common_i11')::bigint as bytes`)
        await db.close()
        expect(Number(rows[0].bytes)).toBeGreaterThan(1024 * 1024)
      })

      itPostgresOnly('should rebuild the bloated indexes', async function () {
        await createSchema()
        await bloatIndexes()

        const { stdout, code } = runCli(['reindex', '--connection-string', connectionString, '--schema', schema])
        expect(stdout).toContain('Done')
        expect(code).toBe(0)

        const db = await getDb()
        const { rows } = await db.executeSql(`SELECT pg_relation_size('${schema}.job_common_i11')::bigint as bytes`)
        await db.close()
        expect(Number(rows[0].bytes)).toBeLessThan(64 * 1024)
      })

      itPostgresOnly('should skip an index the connected role does not own', async function () {
        await createSchema()
        await bloatIndexes()

        const role = `pgboss_cli_nonowner_${process.pid}`
        const db = await getDb()

        try {
          await db.executeSql(`DROP ROLE IF EXISTS ${role}`)
          await db.executeSql(`CREATE ROLE ${role} LOGIN PASSWORD 'nonowner'`)
          await db.executeSql(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`)
          await db.executeSql(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role}`)

          const guestString = connectionString.replace(/\/\/[^@]+@/, `//${role}:nonowner@`)

          // REINDEX needs ownership, so the command says so up front instead of letting each
          // statement come back refused, and exits non-zero because nothing was rebuilt.
          const { stdout, stderr, code } = runCli(['reindex', '--connection-string', guestString, '--schema', schema])
          expect(stderr).toContain('does not own this index')
          expect(stderr).not.toContain('Could not read index statistics')
          expect(stdout).not.toContain('Rebuilding')
          expect(code).toBe(1)

          // Printing is not executing: --dry-run still lists every statement, for an operator who
          // may run them as the owner.
          const dry = runCli(['reindex', '--connection-string', guestString, '--schema', schema, '--dry-run'])
          expect(dry.stdout).toContain('REINDEX INDEX CONCURRENTLY')
          expect(dry.stdout).toContain('needs a role that can REINDEX it')
          expect(dry.code).toBe(0)
        } finally {
          await db.executeSql(`REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${role}`).catch(() => {})
          await db.executeSql(`REVOKE USAGE ON SCHEMA ${schema} FROM ${role}`).catch(() => {})
          await db.executeSql(`DROP ROLE IF EXISTS ${role}`).catch(() => {})
          await db.close()
        }
      })

      itPostgresOnly('should report bloat in the doctor output', async function () {
        await createSchema()
        await bloatIndexes()

        const { stdout } = runCli(['doctor', '--connection-string', connectionString, '--schema', schema])
        expect(stdout).toContain('INDEX BLOAT')
        expect(stdout).toContain('job_common_i11')
      })
    })

    describe('doctor', function () {
      let schema = ''

      beforeEach(function () {
        schema = ctx.schema
      })

      const createSchema = () => execCli(
        ['create', '--connection-string', connectionString, '--schema', schema],
        { expectedOutput: 'Successfully created' }
      )

      it('should report when pg-boss is not installed (doctor)', function () {
        const { stdout, code } = runCli(['doctor', '--connection-string', connectionString, '--schema', schema])
        expect(stdout).toContain('not installed')
        expect(code).toBe(1)
      })

      it('should report no drift for a freshly created schema', async function () {
        await createSchema()

        const { stdout, code } = runCli(['doctor', '--connection-string', connectionString, '--schema', schema])
        expect(stdout).toContain('No drift detected')
        expect(code).toBe(0)
      })

      itPostgresOnly('should report a dropped index as missing', async function () {
        await createSchema()

        const db = await getDb()
        await db.executeSql(`DROP INDEX ${schema}.job_common_i11`)
        await db.close()

        const { stdout, code } = runCli(['doctor', '--connection-string', connectionString, '--schema', schema])
        expect(stdout).toContain('MISSING')
        expect(stdout).toContain('job_common_i11')
        expect(code).toBe(1)
      })

      // A TestClock restores job_now() when its handle is disposed, so a run killed first leaves the
      // override installed. Correct, but no longer inlined - and indistinguishable from an override a
      // peer instance is holding right now, which is why --fix is the operator's call and not a
      // startup repair.
      const installClockOverride = async () => {
        const db = await getDb()
        // The clock table too: the override body reads it, so the function will not create without
        // it - and a killed run leaves both behind exactly like this.
        await db.executeSql(`
          DROP TABLE IF EXISTS ${plans.clockTable(schema)};
          CREATE TABLE ${plans.clockTable(schema)} (now timestamp with time zone NOT NULL);
          ${plans.createClockFunction(schema, { replace: true, body: plans.clockOverrideBody(schema) })}
        `)
        await db.close()
      }

      itPostgresOnly('should name a leftover TestClock override and point at --fix', async function () {
        await createSchema()
        await installClockOverride()

        const { stdout, code } = runCli(['doctor', '--connection-string', connectionString, '--schema', schema])
        expect(stdout).toContain('job_now() carries a TestClock override')
        expect(stdout).toContain('doctor --fix')
        expect(code).toBe(1)
      })

      itPostgresOnly('should restore a leftover TestClock override with --fix', async function () {
        await createSchema()
        await installClockOverride()

        const { stdout, code } = runCli(['doctor', '--fix', '--connection-string', connectionString, '--schema', schema])
        expect(stdout).toContain('restored')
        expect(stdout).toContain('No drift detected')
        expect(code).toBe(0)

        // The repair is what the report describes, so a second run has nothing left to say.
        const second = runCli(['doctor', '--connection-string', connectionString, '--schema', schema])
        expect(second.stdout).toContain('No drift detected')
        expect(second.code).toBe(0)

        // The clock table goes with the function body - it is the only thing that read from it, and
        // once the body no longer does, it is a table nobody owns. Nothing else would trip over it
        // (attach() drops before it creates), so leaving it behind is just litter the repair missed.
        const db = await getDb()
        const { rows } = await db.executeSql('SELECT to_regclass($1) AS oid', [plans.clockTable(schema)])
        await db.close()
        expect(rows[0].oid).toBe(null)
      })

      itPostgresOnly('should say when --fix has nothing to repair', async function () {
        await createSchema()

        const { stdout, code } = runCli(['doctor', '--fix', '--connection-string', connectionString, '--schema', schema])
        expect(stdout).toContain('Nothing for --fix to repair')
        expect(code).toBe(0)
      })

      itPostgresOnly('should report an index with a changed predicate as mismatched', async function () {
        await createSchema()

        const db = await getDb()
        await db.executeSql(`DROP INDEX ${schema}.job_common_i9`)
        await db.executeSql(`CREATE INDEX job_common_i9 ON ${schema}.job_common (name, id) WHERE blocking AND state = 'active'`)
        await db.close()

        const { stdout, code } = runCli(['doctor', '--connection-string', connectionString, '--schema', schema])
        expect(stdout).toContain('MISMATCHED')
        expect(stdout).toContain('[predicate]')
        expect(code).toBe(1)
      })
    })

    describe('environment variables', function () {
      let schema = ''

      beforeEach(function () {
        schema = ctx.schema
      })

      it('should read connection from PGBOSS_DATABASE_URL env var', async function () {
        await execCli(['version'], {
          env: { PGBOSS_DATABASE_URL: connectionString, PGBOSS_SCHEMA: schema },
          expectedOutput: 'not installed'
        })
      })

      it('should read schema from PGBOSS_SCHEMA env var', async function () {
        await execCli(['plans', 'create'], {
          env: { PGBOSS_DATABASE_URL: connectionString, PGBOSS_SCHEMA: 'env_test_schema' },
          expectedOutput: 'env_test_schema'
        })
      })
    })

    describe('connection options', function () {
      let schema = ''

      beforeEach(function () {
        schema = ctx.schema
      })

      it('should connect using individual connection parameters', async function () {
        const { host, port, database, user, password } = getConfig()

        await execCli(
          ['version', `--host=${host}`, `--port=${port}`, `--database=${database}`, `--user=${user}`, `--password=${password}`, '--schema', schema],
          { expectedOutput: 'not installed' }
        )
      })

      it('should connect using short options', async function () {
        const { host, port, database, user, password } = getConfig()

        await execCli(
          ['version', `--host=${host}`, `--port=${port}`, '-d', `${database}`, '-u', `${user}`, '-p', `${password}`, '-s', schema],
          { expectedOutput: 'not installed' }
        )
      })
    })

    describe('connection errors', function () {
      const unreachable = 'postgres://postgres:postgres@127.0.0.1:1/pgboss'

      for (const command of ['version', 'rollback', 'doctor', 'reindex']) {
        it(`should report a connection error (${command})`, async function () {
          const { stdout } = await execCli(
            [command, '--connection-string', unreachable],
            { expectedErrorMessage: 'ECONNREFUSED' }
          )

          expect(stdout).not.toContain('not installed')
        })
      }
    })

    describe('schema structure validation', function () {
      let schema = ''

      beforeEach(function () {
        schema = ctx.schema
      })

      it('should create all required tables and types', async function () {
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        const db = await getDb()

        // Check tables exist
        const tablesResult = await db.executeSql(`
          SELECT table_name
          FROM information_schema.tables
          WHERE table_schema = '${schema}'
        `)
        const tables = tablesResult.rows.map((r: { table_name: string }) => r.table_name)
        expect(tables).toContain('version')
        expect(tables).toContain('queue')
        expect(tables).toContain('job')
        // CockroachDB has no table partitioning, so its job table holds every queue itself.
        if (!isCockroachDb) expect(tables).toContain('job_common')

        // Check job_state enum exists with expected values
        const enumResult = await db.executeSql(`
          SELECT enumlabel
          FROM pg_enum e
          JOIN pg_type t ON e.enumtypid = t.oid
          WHERE t.typname = 'job_state'
            AND t.typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${schema}')
          ORDER BY e.enumsortorder
        `)
        const enumValues = enumResult.rows.map((r: { enumlabel: string }) => r.enumlabel)
        expect(enumValues).toEqual(['created', 'retry', 'active', 'completed', 'cancelled', 'failed'])

        // Check functions exist
        const functionsResult = await db.executeSql(`
          SELECT routine_name
          FROM information_schema.routines
          WHERE routine_schema = '${schema}'
        `)
        const functions = functionsResult.rows.map((r: { routine_name: string }) => r.routine_name)
        expect(functions).toContain('create_queue')
        expect(functions).toContain('delete_queue')

        await db.close()
      })

      it('should set correct schema version', async function () {
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        const db = await getDb()
        const result = await db.executeSql(`SELECT version FROM ${schema}.version`)
        await db.close()

        // CockroachDB hands an integer column back as a string.
        expect(Number(result.rows[0].version)).toBe(currentSchemaVersion)
      })

      it('should decrement schema version after rollback', async function () {
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        const db = await getDb()
        const beforeResult = await db.executeSql(`SELECT version FROM ${schema}.version`)
        const versionBefore = Number(beforeResult.rows[0].version)

        await execCli(
          ['rollback', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully rolled back' }
        )

        const afterResult = await db.executeSql(`SELECT version FROM ${schema}.version`)
        const versionAfter = Number(afterResult.rows[0].version)
        await db.close()

        expect(versionAfter).toBe(versionBefore - 1)
      })

      itPostgresOnly('should create job table as partitioned with job_common as default partition', async function () {
        await execCli(
          ['create', '--connection-string', connectionString, '--schema', schema],
          { expectedOutput: 'Successfully created' }
        )

        const db = await getDb()

        // Check job is a partitioned table
        const partitionResult = await db.executeSql(`
          SELECT c.relkind
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = '${schema}' AND c.relname = 'job'
        `)
        expect(partitionResult.rows[0].relkind).toBe('p')

        // Check job_common is attached as partition
        const inheritResult = await db.executeSql(`
          SELECT child.relname
          FROM pg_inherits
          JOIN pg_class parent ON pg_inherits.inhparent = parent.oid
          JOIN pg_class child ON pg_inherits.inhrelid = child.oid
          JOIN pg_namespace n ON parent.relnamespace = n.oid
          WHERE n.nspname = '${schema}' AND parent.relname = 'job'
        `)
        expect(inheritResult.rows.map((r: { relname: string }) => r.relname)).toContain('job_common')

        await db.close()
      })
    })
  })
})
