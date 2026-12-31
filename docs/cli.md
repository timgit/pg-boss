# CLI

pg-boss includes a command-line interface that runs some database operations without custom code against the API. Use it in CI/CD pipelines and database setup scripts, or to manage the schema by hand.

## Installation

When installed globally, the CLI is available as `pg-boss`:

```bash
npm install -g pg-boss
pg-boss --help
```

To run the CLI without a global install, use npx:

```bash
npx pg-boss --help
```

## Commands

| Command | Description |
|---------|-------------|
| `migrate` | Run pending migrations (creates schema if not exists) |
| `create` | Create initial pg-boss schema |
| `version` | Show current schema version |
| `doctor` | Check for schema drift (indexes, functions, enum) against the expected schema |
| `reindex` | Rebuild bloated job indexes with `REINDEX INDEX CONCURRENTLY` |
| `rollback` | Roll back the last migration |
| `plans <subcommand>` | Output SQL without executing (subcommands: `create` (alias `construct`), `migrate`, `rollback`, `uninstall`; defaults to `migrate`) |

Every command reads its connection from the same sources (see [Connection Configuration](#connection-configuration)). Commands that touch the database exit `1` on error. A failed connection or a missing permission is an error, and its message goes to stderr. A command reports pg-boss as not installed only when the schema or its `version` table does not exist.

### `migrate`

Brings the schema up to the latest version by running any pending migrations in order. If pg-boss is not yet installed, `migrate` creates the schema first (equivalent to `create`). On a schema that's already current, it reports the schema as current and changes nothing. `migrate` inlines the commands a migration leaves for the background worker, such as `CREATE INDEX CONCURRENTLY` builds, and fans them out across every partitioned queue table. A migration run needs no live worker. The inlined commands run after the migration commits. If one fails, `migrate` exits with an error that lists the commands left to run by hand. Pass `--dry-run` to print the SQL without executing it. The SQL is rendered from the database's actual current version.

```bash
pg-boss migrate --connection-string postgres://localhost/myapp
pg-boss migrate --connection-string postgres://localhost/myapp --dry-run
```

### `create`

Installs the pg-boss schema from scratch at the latest version. If pg-boss is already installed in the target schema, `create` reports the existing version and makes no changes (use `migrate` to upgrade). Pass `--dry-run` to print the `CREATE` SQL without executing it.

```bash
pg-boss create --connection-string postgres://localhost/myapp
```

### `version`

Prints the installed schema version, the latest version pg-boss ships, and the number of pending migrations (or that the schema is up to date). Reports if pg-boss is not installed in the schema.

```bash
pg-boss version --connection-string postgres://localhost/myapp
```

### `doctor`

Reports anything in the live schema that no longer matches what pg-boss expects. `doctor` is the CLI wrapper around [`detectSchemaDrift()`](api/ops#detectschemadrift), whose docs cover the check's comparisons and the checks each backend skips.

Exits `0` when the schema is clean and `1` when drift is found or pg-boss is not installed. A deploy can gate on that exit code, which extra-index warnings don't change.

```bash
pg-boss doctor --connection-string postgres://localhost/myapp
```

Every entry prints with the statement that repairs it. A `mismatched` index shows the expected statement beside the catalog's statement:

```
Schema "pgboss" version 37 (latest: 37)

MISMATCHED (definition differs) (1):
  job_common.job_common_i9 [predicate]
    expected: CREATE INDEX job_common_i9 ON pgboss.job_common (name, id) WHERE blocking AND (state = 'completed')
    actual:   CREATE INDEX job_common_i9 ON pgboss.job_common (name, id) WHERE blocking AND (state = 'active')

✗ Schema drift detected
```

Every other category prints under a heading of its own: `MISSING TABLES`, `MISSING FUNCTIONS`, `MISMATCHED FUNCTIONS`, `COLUMN DRIFT`, `CONSTRAINT DRIFT`, `ENUM DRIFT`, and `⚠ EXTRA INDEXES` for indexes pg-boss does not expect. Extra indexes are harmless and leave the exit code at `0`. A run that finds several kinds of drift prints:

```
⚠ EXTRA INDEXES (present on a managed table but not expected, harmless) (1):
  job_common.job_common_custom_idx

MISSING TABLES (expected but absent) (1):
  warning

COLUMN DRIFT (missing/unexpected columns, or default/type/nullability drift) (1):
  queue
    default notify: expected false, actual true
    type retry_limit: expected integer, actual bigint
    nullability policy: expected NOT NULL, actual nullable

CONSTRAINT DRIFT (missing or unexpected constraints) (1):
  queue
    missing:    CHECK ((dead_letter IS DISTINCT FROM name))
```

The only thing `doctor` repairs is a leftover clock override, and only when you pass `--fix` (below). A restart or `migrate` won't repair what `doctor` finds, because the schema it checks is already at the latest version. Run the printed statement yourself, and add `CONCURRENTLY` on a live table. [Remediation](api/ops#detectschemadrift) covers every category.

#### `doctor --fix`

Repairs exactly one thing: a `job_now()` left overridden by a [TestClock](api/testing) whose run was killed before it released the clock. The override keeps time correct, since the body falls through to real time for any session that didn't opt in. The overridden function no longer inlines, though. Every statement that reads the clock pays a per-row function call. `--fix` restores the canonical body and drops the clock table, then re-runs the scan so the summary and exit code describe the repaired schema.

```bash
pg-boss doctor --connection-string postgres://localhost/myapp --fix
```

> **Warning:** nothing repairs a leftover override automatically, because it looks the same as an override a live instance is holding right now. Only run `--fix` when no instance holds a live TestClock against this schema.

### `reindex`

Rebuilds bloated job indexes with `REINDEX INDEX CONCURRENTLY`, one at a time. It skips any index the connected role does not own. Without flags it rebuilds only the indexes the bloat check flags; `--force` rebuilds every job index. `--dry-run` prints the SQL instead of running it. `reindex` isn't supported on CockroachDB or YugabyteDB. Both reject `REINDEX`, and the catalog statistics the bloat check reads are missing or always zero there.

```bash
pg-boss reindex --connection-string postgres://localhost/myapp
pg-boss reindex --connection-string postgres://localhost/myapp --force --dry-run
```

### `rollback`

Moves the schema back one version by reverting the last migration. It refuses to go below the minimum version (prints `Cannot rollback: already at minimum version`) and reports if pg-boss is not installed. Pass `--dry-run` to print the rollback SQL without executing it.

```bash
pg-boss rollback --connection-string postgres://localhost/myapp
pg-boss rollback --connection-string postgres://localhost/myapp --dry-run
```

### `plans <subcommand>` {#plans}

Prints SQL to stdout without touching the database. Use the SQL for review, manual execution, or checking into version control. Subcommands:

| Subcommand | Output |
|------------|--------|
| `create` (alias `construct`) | SQL to install the schema at the latest version |
| `migrate` (default) | SQL to migrate from version 0 to the latest, with async commands inlined |
| `rollback` | SQL to roll back one version from the latest |
| `uninstall` | SQL to remove every pg-boss object, for a schema pg-boss shares with other objects |

A connection is **optional**. With a connection, `plans migrate` enumerates the partitioned queue tables so per-partition index builds are included. Without a connection, it emits a `job_common`-only script and prints a note. All other subcommands need no connection.

```bash
# Output install SQL for a custom schema (no connection needed)
pg-boss plans create --schema myapp_jobs

# Output migration SQL, including per-partition index builds
pg-boss plans migrate --connection-string postgres://localhost/myapp

# Output rollback SQL
pg-boss plans rollback --schema myapp_jobs

# Output SQL to remove pg-boss from a schema it shares
pg-boss plans uninstall --schema myapp
```

## Connection configuration

The CLI reads the database connection from these sources, in order of precedence:

1. **Command-line arguments**
   ```bash
   pg-boss migrate --connection-string postgres://user:pass@host/database
   # or individual options
   pg-boss migrate --host localhost --port 5432 --database mydb --user postgres --password secret
   ```

2. **Environment variables**
   ```bash
   PGBOSS_DATABASE_URL=postgres://user:pass@host/database pg-boss migrate
   # or individual variables
   PGBOSS_HOST=localhost PGBOSS_PORT=5432 PGBOSS_DATABASE=mydb PGBOSS_USER=postgres PGBOSS_PASSWORD=secret pg-boss migrate
   # schema name (default: pgboss)
   PGBOSS_SCHEMA=myapp_jobs pg-boss migrate
   ```

   Supported: `PGBOSS_DATABASE_URL`, `PGBOSS_HOST`, `PGBOSS_PORT`, `PGBOSS_DATABASE`, `PGBOSS_USER`, `PGBOSS_PASSWORD`, `PGBOSS_SCHEMA`, `PGBOSS_BACKEND`.

   The CLI exits with an error when the port is invalid. In Kubernetes, a service named `pgboss` sets `PGBOSS_PORT` to a `tcp://` URL in the pods of its namespace. Pass `--port` in those pods.

   With these variables, admin credentials for migrations sit beside the application's own database credentials (for example, `DATABASE_URL` for the app and `PGBOSS_DATABASE_URL` for migrations).

3. **Config file** (pgboss.json, .pgbossrc or .pgbossrc.json in current directory, or specify with `--config`)
   ```bash
   pg-boss migrate --config ./config/pgboss.json
   ```

   Config file format:
   ```json
   {
     "host": "localhost",
     "port": 5432,
     "database": "mydb",
     "user": "postgres",
     "password": "secret",
     "schema": "pgboss",
     "backend": "postgres"
   }
   ```

## Options

| Option | Short | Description |
|--------|-------|-------------|
| `--connection-string` | | PostgreSQL connection string |
| `--host` | | Database host |
| `--port` | | Database port, from 1 to 65535 |
| `--database` | `-d` | Database name |
| `--user` | `-u` | Database user |
| `--password` | `-p` | Database password |
| `--schema` | `-s` | pg-boss schema name (default: pgboss) |
| `--config` | `-c` | Path to config file (default: pgboss.json, .pgbossrc, .pgbossrc.json). A file named here must exist. |
| `--ssl` | | Enable SSL connection (`rejectUnauthorized: false`) |
| `--backend` | | Database backend profile: `postgres` (default), `cockroachdb`, `citus` |
| `--dry-run` | | Show SQL without executing (for `migrate`, `create`, `rollback`, `plans`, `reindex`) |
| `--force` | | Rebuild every job index, bloated or not (for `reindex`) |
| `--fix` | | Restore a `job_now()` left overridden by a killed TestClock run (for `doctor`) |
| `--help` | `-h` | Show help |

> **Note:** `-c` is the short form for `--config` (a config file path), **not** `--connection-string`. The connection string has no short form.

## Backends

A connection string does not say which engine is on the other end of it. The engines also don't accept the same schema. `--backend` (or `PGBOSS_BACKEND`, or `"backend"` in the config file) names the profile. Every command that writes or prints schema uses it to pick the statements the backend supports: `create`, `migrate`, `rollback`, `plans`, `doctor`, `reindex`. The CLI and a running `PgBoss` produce the same schema, because `--backend` takes the same profile as the library constructor.

Without `--backend` the CLI assumes stock PostgreSQL. On CockroachDB, the migration then fails partway through instead of up front, because it uses table partitioning, advisory locks, covering indexes and a write to a column in the transaction that added it.

```bash
# CockroachDB
pg-boss migrate --backend cockroachdb --connection-string postgres://root@localhost:26257/mydb
```

Because `pglite` is in-process and has no connection string, only the library can use it. The CLI rejects `pglite`.

## Examples

```bash
# Create schema in a new database
pg-boss create --connection-string postgres://localhost/myapp

# Run migrations in CI/CD pipeline
PGBOSS_DATABASE_URL=$PGBOSS_DATABASE_URL pg-boss migrate

# Preview migration SQL before running
pg-boss migrate --connection-string postgres://localhost/myapp --dry-run

# Check current schema version
pg-boss version --connection-string postgres://localhost/myapp

# Check for schema drift (exits 1 if drift is found)
pg-boss doctor --connection-string postgres://localhost/myapp

# Use a custom schema name
pg-boss migrate --connection-string postgres://localhost/myapp --schema myapp_jobs

# Load connection from a config file
pg-boss migrate -c ./config/pgboss.json

# Output SQL for creating schema (useful for review or manual execution)
pg-boss plans create --schema myapp_jobs
```
