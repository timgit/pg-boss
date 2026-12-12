# Database install

pg-boss creates its own schema in the target database (`pgboss` by default). The database user it connects as needs the [CREATE](http://www.postgresql.org/docs/current/static/sql-grant.html) privilege.

```sql
GRANT CREATE ON DATABASE db1 TO leastprivuser;
```

If you can't or don't want to grant CREATE, you have two options:

1. **CLI (recommended).** Use the pg-boss CLI to create the schema and run migrations. The CLI can print the SQL without running it (`--dry-run` or the `plans` command) for a DBA to review and run by hand. See the [CLI documentation](./cli) for details.

2. **Static functions.** Use the included [utility functions](./api/utils) to get the SQL commands from code.

> [!NOTE]
> If you manage the schema by hand, watch future releases for schema changes.

> [!WARNING]
> pg-boss supports installing into an existing schema for advanced use cases, **but it's discouraged**. Creation can fail on an object name collision. Uninstalling also takes more steps.

## Runtime roles

A deployment can migrate the schema with one role and run the application with others. The role that migrates owns the schema and its objects. Run the instances that use a runtime role with [`migrate: false`](./api/constructor#migrate).

Don't grant a runtime role INSERT or UPDATE on the `bam` table. An instance with `migrate: true` runs the commands stored in `bam`, such as index builds and data migrations, with its own privileges. A runtime role needs DELETE on `bam` only when it calls [`deleteQueue()`](./api/queues#deletequeue-name) on a partitioned queue.

Runtime instances update four timestamp columns of the `version` table. On Postgres, grant UPDATE on those columns only:

```sql
GRANT UPDATE (cron_on, flow_on, reindex_on, monitor_backoff_on) ON pgboss.version TO approle;
```

## Upgrades

A release with a new schema version migrates the schema when its first instance with `migrate: true` starts, or when the [`pg-boss migrate`](./cli#migrate) command runs. An instance with `migrate: false` refuses to start on a schema older than its release's. Migrate the schema before deploying the new release to those instances.

Instances of an older release keep running on the newer schema, during a rolling upgrade and after a rollback of the application. Each one emits a [`schema_newer`](./api/events#startup-and-configuration-warnings) warning when it starts. With `migrate: false`, this holds for instances of 12.41.0 and later. An instance of an earlier release with `migrate: false` refuses to start on a newer schema.

An instance of an older release doesn't honor what the newer schema versions added. For example, a worker from a release without [`pauseQueue()`](./api/queues#pausequeue-name) keeps fetching from a paused queue. Upgrade every instance before using a feature that needs the new schema.

# Database uninstall

To remove pg-boss from a database, drop its schema:

```sql
DROP SCHEMA pgboss CASCADE
```

If you set a different schema name, use it in place of `pgboss`.

If pg-boss was installed into an existing schema that also holds other objects, dropping the schema would remove those too. Drop only pg-boss's own objects instead, with the SQL from [`pg-boss plans uninstall --schema <name>`](./cli#plans) or [`getUninstallPlans()`](./api/utils#getuninstallplans-schema-options).
