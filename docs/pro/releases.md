# Release notes

## 1.1.1

December 17, 2026
{.release-date}

Built with pg-boss 12.43.0 and dashboard 2.1.

- Pro makes changes on pg-boss schema version 49, the schema of pg-boss 12.42 and 12.43, and reads 44 to 49. See [pg-boss versions](./versions.md).
- The Pro API's `findJobs` takes `where` and `orderBy` in a POST body, as `findJobs()` does in pg-boss 12.43. A GET takes `state`, `orderByField` and `orderByDirection`. See the [proxy's API usage](../proxy.md#api-usage).
- Security: the Pro API counts the bytes of each request body against its 1 MiB limit as they're read. A chunked request without `Content-Length` passed the limit and was read whole. Thanks @qedix. See [GHSA-8f7m-vxv5-8cwj](https://github.com/timgit/pg-boss/security/advisories/GHSA-8f7m-vxv5-8cwj).
- Security: a link with `?db=` is redirected to the same path with `?schema=`. A path that started with `//` made that redirect point at another host. The redirect now collapses leading slashes to one. Thanks @qedix. See [GHSA-p8h8-62hc-h2v8](https://github.com/timgit/pg-boss/security/advisories/GHSA-p8h8-62hc-h2v8).

## 1.1.0

December 16, 2026
{.release-date}

Built with pg-boss 12.42.1 and dashboard 2.1.

- Pro makes changes on pg-boss schema version 49, the schema of pg-boss 12.42, and reads 44 to 49. See [pg-boss versions](./versions.md).
- An admin pauses or resumes a queue from the **Actions** menu on its page. A paused queue shows a strip under its header with **Resume queue**. The audit log records each pause and resume. See [Jobs and queues](./changes.md).
- The **Actions** menu on a queue's page also holds Redrive, Purge and Delete queue, beside **Send job**.
- A queue's page shows the last hour against the hour before, with its Backlog, Throughput, Wait time and Run time charts. **View metrics** opens the queue's metrics page on the chart shown, for longer ranges. See [Queue detail](./queues.md#queue-detail).
- Without `persistQueueStats`, a queue's page shows its figures as dashes and its charts in gray, and its metrics page draws a gray chart, each with a note on how to record stats in place of a banner. The queue page's counts then open nothing.
- The metrics page shows the range's rates and p95 wait and run times above the charts, with Throughput, Wait time and Run time as tabs after Backlog. Its range switch runs from 1h to 30d, as on the queue list.
- The queue page's Ready, Active and Failed counts open their chart on the metrics page with that series in front and the chart's other series faded. A click in the chart brings them back.
- A queue's page over 7 or 30 days failed with "Error loading queue". The change marks under a chart cover any range the metrics page offers.
- A range with more than 2,000 changes marks the newest 2,000.
- The banner for stored secrets that don't decrypt after a key change names the settings pages to enter them again on.

## 1.0.1

December 14, 2026
{.release-date}

Built with pg-boss 12.42 and dashboard 2.0.

- Pro makes changes on pg-boss schema version 49, the schema of pg-boss 12.42, and reads 44 to 49. See [pg-boss versions](./versions.md).
- A new schema counts as behind on alerts once 3 minutes pass without an alert pass. Before its first pass, `/alertz` answered 503 and other pages showed the notice.
- `pg-boss-pro doctor` reads the license key as npm does. The first npm config that sets the registry's token decides, and the doctor names the environment variables that token reads when they are unset.

## 1.0.0

December 9, 2026
{.release-date}

The first release of pg-boss Pro, on pg-boss 12.41 and dashboard 2.0.

- Pro keeps its accounts, rules, alerts and audit log in a database of its own. A global admin adds the [schemas](./schemas.md) Pro monitors in the Pro Console.
- Alert rules set the conditions that open an alert: thresholds on a queue's counts, rates and waits, the built-in checks, pg-boss warnings and failed operations. Each rule is scoped to queues by name or pattern and edited in a builder or as JSON. Pro keeps every version of a rule, and every alert names its version.
- Alerts reach email, PagerDuty, or a webhook in Prometheus Alertmanager's format, with a link to the alert's page. Pro tells the destination when the alert closes.
- The Pro API for scripts, CI and other services: pg-boss's own methods on each schema, behind API tokens that belong to service accounts with roles like a person's, and Prometheus metrics.
- Each release states the pg-boss schemas it supports. On any other schema the Pro Console keeps showing everything and turns changes off.
- Accounts, groups and roles per schema, single sign-on, and an audit log of every change.
- Operations over every job a filter matches, health and throughput on every queue, ninety days of status, and the instances working each queue.
- `npm init @pg-boss/pro` sets up a project for Pro. It checks the license key, connects to a database or creates one, writes `.env` with a new secret key, installs the package and prints the address of the setup page. See [Install with the CLI](./install.md#install-with-the-cli).
- `pg-boss-pro` reads a `.env` file in the project, and `pg-boss-pro doctor` checks the settings and the database without starting the server. See [check the install](./install.md#check-the-install).

### Upgrading from the dashboard

- Pro's links name the schema with `?schema=`, as the dashboard's links do. Pro opens a link saved from dashboard 1.x at the same URL with `db` renamed `schema`.
- `DATABASE_URL` does nothing in Pro. Add each schema the dashboard showed under **Settings › Schemas**. See [Install and run](./install.md).
