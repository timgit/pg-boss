# pg-boss versions

Each Pro release is built with one pg-boss release, and makes changes only in a schema on that release's schema version. Pro checks the version of each schema it serves first, because pg-boss itself refuses to start on any other version. Pro's behavior depends on that version:

- **On the schema Pro is built for,** everything works.
- **On another schema,** every page keeps working. A banner on each page names the schema's version and the version this Pro is built for. Changes are off: sending, retrying, cancelling, resuming and deleting jobs, [Operations](./operations.md), creating and deleting queues and schedules, and every pg-boss method called through [the Pro API](./api.md), reads included. The Pro API answers those calls with 409. Its alert calls keep working. Pro hides the controls for these changes and refuses any request for them with the same reason. An operation confirmed before pg-boss was upgraded fails with that reason when it runs. To make the two match, upgrade pg-boss in the application or upgrade Pro.
- **Before schema version 44,** the banner asks for an upgrade of pg-boss, because 44 is the oldest schema this Pro reads. Pages still open, but leave out what that schema doesn't store, such as the instance registry and wait and run times.

A Pro release follows each pg-boss release with a new schema version. Upgrade the two together. Pro installs the exact pg-boss release it is built with, whatever the application runs. A release's `package.json` holds its range, where `min` is the oldest schema it reads and `max` is the schema it makes changes on.

```bash
node -p "require('./node_modules/@pg-boss/pro/package.json').pgBoss.schema"
# { min: 44, max: 49 }
```

| Pro | pg-boss | Schemas read | Changes on |
| - | - | - | - |
| 1.0.1 to 1.1.1 | 12.42.x to 12.43.x | 44 to 49 | 49 |
| 1.0.0 | 12.41.x | 44 to 48 | 48 |
