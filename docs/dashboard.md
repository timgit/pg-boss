# Dashboard

The [`@pg-boss/dashboard`](https://www.npmjs.com/package/@pg-boss/dashboard) package is a web dashboard for monitoring queues and jobs. Users can also [send a job](#send-job), [retry or cancel it](#job-actions), [pause or resume a queue](#queues), and manage [schedules](#schedules) and [subscriptions](#subscriptions). The [pg-boss Pro Console](./pro/index.md) adds batch job operations and queue creation and deletion for authenticated users with assigned [roles](./pro/roles.md). The Pro Console also adds alerts and an audit log.

![A queue's waiting jobs over the last 24 hours](./images/dashboard-queue-waiting.webp){.light-only}
![A queue's waiting jobs over the last 24 hours](./images/dashboard-queue-waiting-dark.webp){.dark-only}

## Features

- **Overview**: Aggregate statistics, top queues, instances and recent warnings
- **Queues**: View all queues with cached statistics, and pause or resume a queue
- **Queue Metrics**: Chart a queue's counts over time from its recorded history
- **Schedules**: Each schedule with its queue, expression and next occurrence, and adding and removing a schedule
- **Subscriptions**: Each event and the queues subscribed to it, subscribing and unsubscribing a queue, and publishing an event
- **Instances**: The pg-boss instances registered in the schema, with their workers and options
- **Migrations**: The async migration commands, such as index builds, and their status
- **Job List**: View jobs with state and queue filtering
- **Job Details**: View full job payloads, output data, and metadata, and retry, cancel, resume or delete the job
- **Send Job**: Send a job to a queue, with its data and options
- **Warning History**: Browse the warnings pg-boss emitted earlier, when `persistWarnings` is enabled
- **Multi-Schema Support**: Monitor multiple pg-boss schemas from a single dashboard
- **Mobile Responsive**: Full functionality on mobile devices with collapsible sidebar
- **Shareable URLs**: A shared URL opens the same schema and filters

## Pages

### Overview

The landing page has one row of figures across all queues: jobs ready to run (with how many are queued in all, deferred or blocked), active, failed, and stored in total (with how many of those have completed or been cancelled). Below it are the five queues holding the most jobs, each with a ready-count trend sparkline and a status badge. The badge reads backlogged when the queue holds more queued jobs than its `warningQueueSize`, processing when it has active jobs, ready when it has ready jobs and none active, and idle otherwise. In a column beside the figures and the top queues, the **Instances** card shows how many [instances](#instances) are live and how many have gone quiet, the hosts they run on and the pg-boss versions they run. A bar shows the server's connections in use against its connection limit. The most recent warnings are under it.

![Overview page](./images/dashboard-overview.webp){.light-only}
![Overview page](./images/dashboard-overview-dark.webp){.dark-only}

### Jobs

Recently created jobs across all queues. Filter by job ID, queue, state and minimum retry count. The queue filter searches queue names as you type and lists the first 20 matches, with a note when more match. The state filter starts on unfinished (created, retry and active), and also offers all states or any single state. The advanced filters match on keys inside the job's `data` or `output` JSON. The list shows the newest created jobs first, or the newest finished first when you filter by completed, cancelled or failed. **Manage view** adds custom columns from job fields (for example `data.tenantId`). **Copy link** copies a URL with the current filters and columns. Clicking a job opens its detail page.

![Jobs page](./images/dashboard-jobs.webp){.light-only}
![Jobs page](./images/dashboard-jobs-dark.webp){.dark-only}

### Job detail

One job: its state, the reason it's waiting or stopped, and its data and output. A failed job leads with its error and the attempt it failed on. A sidebar beside the error shows the job's timeline, retries and configuration. A running job shows how long it has been running, its heartbeat, and a countdown to its expiration. The page picks up a new state without a reload. A completed job opens on its output.

![A failed job's page](./images/dashboard-job.webp){.light-only}
![A failed job's page](./images/dashboard-job-dark.webp){.dark-only}

The timeline shows the times the job's row keeps. Earlier attempts appear only as a count, because a retry overwrites the start time and output. The last entry is when [retention](./api/queues.md#createqueue-name-queue) deletes the job, which is `deleteAfterSeconds` after it finished, or at `keepUntil` if it didn't run.

#### Job actions

A failed job has **Retry job**, a cancelled job has **Resume job**, and a job that hasn't finished has **Cancel job**, which asks first. A job that isn't active has **Delete**, which also asks first and then opens the job's queue. Each calls pg-boss's own [`retry()`, `cancel()`, `resume()` or `deleteJob()`](./api/jobs.md) on that one job. Anyone who can open the dashboard can make these changes. The dashboard doesn't record who made them.

The dashboard's copy of `pg-boss` must be on the schema's version, because pg-boss makes the change. On any other version, pages still read. A refused change shows the reason on the page. Set `PGBOSS_DASHBOARD_READ_ONLY=true` to hide the buttons and refuse every change.

### Send job

**Send job** on the overview, the Jobs page and a queue's page opens a form that sends one job with pg-boss's own [`send()`](./api/jobs.md). Opened from a queue's page, the form starts on that queue. The queue field searches queue names as you type. The data is a JSON object. Priority, start after, singleton key, retry limit and expire in seconds are optional. An empty field leaves pg-boss's default, which for retry limit and expire in seconds is the queue's own setting. Start after takes an ISO 8601 date or a number of seconds.

A sent job opens its queue's page. When the queue's policy or a singleton key keeps the job from being created, the form says so. Sending has the same version requirement as the job actions, and `PGBOSS_DASHBOARD_READ_ONLY=true` turns it off too.

A job copied into a dead letter queue shows the reason it's there (taken from the original job's output) and a lineage chain from the first job to this job. The job records only the first job (the root) and the job it was copied from (the source). Any hops between them show as a gap. Select the root or the source to see that job's timeline. The dashboard reads the timeline from that job's row while the row still exists, or from what was copied onto this job after the row is deleted. A root redriven into a different queue shows as not found, because the dashboard looks up the root in the queue a redrive returns jobs to.

### Queues

Every queue in the schema with its policy and cached counts (queued, deferred, ready, active, failed, total), a trend sparkline and storage mode (shared or partitioned). pg-boss's own queues, such as `__pgboss__send-it` for cron, are left out. Sort by any column but the trend, search by name, or show only the queues needing attention or the partitioned queues. Clicking a queue opens its detail page. The detail page shows the queue's counts in one card, as the overview does. The ready count and a sparkline sit above the rest of what's queued. Under the counts, a **Backlog** chart shows the last hour of the queue's [Waiting chart](#queue-metrics). Without [stats](#empty-queue-metrics) the card draws the chart in gray and says how to record them. Next, the queue's newest 10 jobs in the chosen state sit beside the queue's settings. **View all** opens the [Jobs](#jobs) page filtered to the queue and that state. The page marks a queue that other queues send failed jobs to as a dead letter queue. With stats, **View metrics** on the Backlog chart, the chart itself and each count open the queue's [metrics page](#queue-metrics).

On a queue's page, **Pause queue** in the **Actions** menu asks for confirmation, then calls [`pauseQueue()`](./api/queues.md#pausequeue-name). Active jobs finish. Workers fetch no new jobs from the queue until it resumes. Instances on a pg-boss release before 12.40 keep fetching from a paused queue. A paused queue has a Paused badge in the queue list, on its page and on its metrics page. Its page also has a banner with the time the queue was paused, its ready jobs and **Resume queue**. Resume queue, in the banner or the Actions menu, asks for confirmation, then calls [`resumeQueue()`](./api/queues.md#resumequeue-name). The confirmation shows the number of ready jobs when the queue holds any.

Pausing and resuming have the same version requirement as the [job actions](#job-actions). `PGBOSS_DASHBOARD_READ_ONLY=true` turns them off too.

![Queues page](./images/dashboard-queues.webp){.light-only}
![Queues page](./images/dashboard-queues-dark.webp){.dark-only}

![A queue's page](./images/dashboard-queue.webp){.light-only}
![A queue's page](./images/dashboard-queue-dark.webp){.dark-only}

### Queue metrics

One queue's counts over time. Two charts plot what pg-boss records in `queue_stats`:

- **Waiting**: every job not started yet, stacked by why it waits (ready, blocked by a flow parent, or deferred). Together they are the queue's queued count. The dashboard works out Blocked as queued less ready and deferred, from the counts pg-boss records.
- **Active and failed**: jobs being worked, and failures still stored. **Show total stored** adds every job the queue holds.

Choose whether each point is the highest, lowest or average of the samples in its bucket. Pick a range from the last hour to the last 30 days (24 hours by default), or set your own start and end. The queue page's counts open this page at the chart that holds them. Ready, Active and Failed fade that chart's other series until a click in the chart. Total Jobs turns on **Show total stored**. The queue page's Backlog chart is this page's Waiting chart over the last hour, with each point the highest of its minute.

![A queue's metrics page](./images/dashboard-queue-metrics.webp){.light-only}
![A queue's metrics page](./images/dashboard-queue-metrics-dark.webp){.dark-only}

**Requirements.** The chart needs [`persistQueueStats: true`](./api/constructor.md#persistqueuestats) on the pg-boss instances that run the monitor. Without it `queue_stats` stays empty and the page says so. See [Empty queue metrics](#empty-queue-metrics).

### Schedules

Schedules registered with `boss.schedule()`. The list shows the target queue, optional key, expression, a human-readable frequency, the next occurrence and timezone. The dashboard reads both schedule kinds through pg-boss itself. It badges a schedule stored as an [RRULE](./api/scheduling.md#rrule-expressions) and shows the same next occurrence the scheduling pass will use. Each schedule's detail page shows its data, options and the last job it created.

**New schedule** on the Schedules page opens a form that adds a schedule with pg-boss's own [`schedule()`](./api/scheduling.md). The queue field searches queue names as you type. The expression is a cron expression of five parts or an RRULE. Key, timezone, data, missed occurrences, priority, retry limit and expire in seconds are optional. A new schedule with the same queue and key as an existing one replaces it. **Unschedule** on a schedule's page asks first, then removes the schedule with [`unschedule()`](./api/scheduling.md). Jobs the schedule already sent stay in the queue. Both have the same version requirement as the [job actions](#job-actions), and `PGBOSS_DASHBOARD_READ_ONLY=true` turns them off too.

![Schedules page](./images/dashboard-schedules.webp){.light-only}
![Schedules page](./images/dashboard-schedules-dark.webp){.dark-only}

### Subscriptions

Events registered with [`boss.subscribe()`](./api/pubsub.md). Each row is an event with every queue subscribed to it. Sort by event, queue count or the time a queue last subscribed. A queue's page shows how many events it is subscribed to and links to this page filtered to those events.

**New subscription** on the Subscriptions page opens a form that subscribes a queue to an event with pg-boss's own [`subscribe()`](./api/pubsub.md#subscribe-event-name). **Subscribe queue** on an event's page opens the same form with the event filled in. Subscribing a queue that is already subscribed changes only its updated time. **Unsubscribe** on a queue's row of an event's page asks first, then removes that queue's subscription with [`unsubscribe()`](./api/pubsub.md#unsubscribe-event-name). Jobs already in the queue stay there.

**Publish** on an event's page opens a form that publishes the event with [`publish()`](./api/pubsub.md#publish-event-data-options), which sends one job to each queue subscribed to it. The data and options are the same as [Send job](#send-job)'s. The dashboard refuses an event no queue is subscribed to. After publishing, the dashboard opens the Jobs page filtered to the queues the event was sent to. When a send fails, the form names each failed queue with its reason. Jobs sent to the other queues stay.

Subscribing, unsubscribing and publishing have the same version requirement as the [job actions](#job-actions). `PGBOSS_DASHBOARD_READ_ONLY=true` turns them off too.

![Subscriptions page](./images/dashboard-subscriptions.webp){.light-only}
![Subscriptions page](./images/dashboard-subscriptions-dark.webp){.dark-only}

![An event's page, with Subscribe queue, Publish and Unsubscribe](./images/dashboard-subscription.webp){.light-only}
![An event's page, with Subscribe queue, Publish and Unsubscribe](./images/dashboard-subscription-dark.webp){.dark-only}

### Instances

Every pg-boss instance registered in the schema's [instance registry](./api/ops.md#getinstances-options). Each row shows an instance's status (live, quiet or stopped), the pg-boss version it runs, which of `supervise` and `schedule` it has on, and the queues it works. Filter by status, or by **Recent** for the instances that started, stopped or went quiet in the last 24 hours. An instance's page shows its pool, CPU, memory and event loop at its last heartbeat against the limits it read. Its workers and options follow, with non-default options listed first. Beside those cards, a process card shows the instance's id, connection name, start and last heartbeat, and any crash restarts (instances with the same name on the same host that ended without `stop()` in a row before this instance started). The registry needs pg-boss 12.36 or later (schema 44). On an older schema the page says so.

Three tiles sit above the list:

- **Live** counts the live instances and their hosts, and how many went quiet or stopped cleanly in the last 24 hours.
- **Database connections** counts the server's connections in use out of `max_connections`, a pooler's included.
- **Versions and options** lists the pg-boss versions live and which live instances have `supervise` and `schedule` on.

![Instances page](./images/dashboard-instances.webp){.light-only}
![Instances page](./images/dashboard-instances-dark.webp){.dark-only}

### Migrations

Status of boss async migrations (BAM), the commands such as concurrent index builds and data migrations that pg-boss runs outside the install transaction. The page lists each command's version, target table and status, and filters by status. Each command's page shows the SQL that was (or will be) executed, any error message, and the times the command was queued, started and ended.

![Migrations page](./images/dashboard-migrations.webp){.light-only}
![Migrations page](./images/dashboard-migrations-dark.webp){.dark-only}

### Warnings

Every warning pg-boss emitted while [`persistWarnings`](#enabling-warning-persistence) was enabled, newest first. Examples are slow queries, queue backlogs and clock skew. Each entry shows its type, message, key details (for example the queue and its size, or the query duration) and time. You can filter the list by warning type. Each entry's page shows its full message, its queue and every detail it recorded.

![Warnings page](./images/dashboard-warnings.webp){.light-only}
![Warnings page](./images/dashboard-warnings-dark.webp){.dark-only}

## Requirements

- Node.js 22.12+
- PostgreSQL database with pg-boss schema
- A database on pg-boss schema version 32 or later, which is pg-boss 12.21 (see below)

### Matching pg-boss versions

Dashboard 2.x reads a database on pg-boss schema version 32 or later (pg-boss 12.21 or later). Its version doesn't have to match the pg-boss your application runs.

To make changes, such as retrying a job or adding a schedule, the `pg-boss` installed with the dashboard must be on the database's schema version. Each 2.x release accepts a range of `pg-boss` versions:

| Dashboard | `pg-boss` range | Schema versions it can change |
| - | - | - |
| 2.1.2 | `^12.44.0` | 49 |
| 2.0.0 to 2.1.1 | `^12.40.0` | 49 with pg-boss 12.42 to 12.44, 48 with 12.40 or 12.41 |

npm installs the newest `pg-boss` in the range, unless the same project already has an older one that fits.

The dashboard does not migrate your schema. It doesn't appear in [`getInstances()`](./api/ops.md#getinstances-options), because it starts no pg-boss instance of its own.

Releases before 2.0 were each built for one schema version. Through 1.15.x, a release works only against a database on that version. Opening a job on another version fails with `pg-boss database requires migrations`. From 1.16.0, a 1.x release also works against a newer schema, without showing what the newer schema adds. Each release's versions:

| Dashboard | pg-boss | Schema version |
| - | - | - |
| 1.16.x | 12.41.x | 48 |
| 1.15.x | 12.40.x | 48 |
| 1.14.x | 12.39.x | 47 |
| 1.13.x | 12.38.x | 46 |
| 1.12.x | 12.38.x | 46 |
| 1.11.x | 12.37.x | 45 |
| 1.10.x | 12.35.x | 43 |
| 1.9.x | 12.33.x to 12.34.x | 42 |
| 1.8.x | 12.31.x to 12.32.x | 41 |
| 1.7.x | 12.30.x | 40 |

No 1.x release matches pg-boss 12.36.x (schema 44). 2.x reads schema 44.

## Installation

```bash
npm install @pg-boss/dashboard
```

## Quick start

To try the dashboard against a local database, run it with npx:

```bash
DATABASE_URL="postgres://user:password@localhost:5432/mydb" npx @pg-boss/dashboard
```

Open `http://localhost:3000` in your browser.

## Configuration

### Environment variables

Configure the dashboard with these environment variables.

| Variable | Default |
| - | - |
| [`DATABASE_URL`](#database-url) | `postgres://localhost/pgboss` |
| [`PGBOSS_SCHEMA`](#pgboss-schema) | `pgboss` |
| [`PORT`](#port) | `3000` |
| [`HOST`](#host) | `0.0.0.0` |
| [`PGBOSS_DASHBOARD_AUTH_USERNAME`](#pgboss-dashboard-auth-username) | |
| [`PGBOSS_DASHBOARD_AUTH_PASSWORD`](#pgboss-dashboard-auth-password) | |
| [`PGBOSS_DASHBOARD_BASE_PATH`](#pgboss-dashboard-base-path) | `/` |
| [`PGBOSS_DASHBOARD_READ_ONLY`](#pgboss-dashboard-read-only) | |
| [`PGBOSS_DASHBOARD_QUERY_TIMEOUT`](#pgboss-dashboard-query-timeout) | `60000` |
| [`PGBOSS_DASHBOARD_SITE_URL`](#pgboss-dashboard-site-url) | |

#### `DATABASE_URL`

PostgreSQL connection strings, each naming its pg-boss schema with `?schema=`. See [Multiple schemas](#multiple-schemas).

Default: `postgres://localhost/pgboss`

#### `PGBOSS_SCHEMA`

The pg-boss schema for each entry in `DATABASE_URL` that has no `?schema=`. An entry's own `?schema=` takes precedence. The pg-boss [CLI](./cli.md) reads the same variable. See [A DATABASE_URL the host sets](#a-database-url-the-host-sets).

Default: `pgboss`

#### `PORT`

The port the server listens on.

Default: `3000`

#### `HOST`

The interface to listen on.

Default: `0.0.0.0`

#### `PGBOSS_DASHBOARD_AUTH_USERNAME`

The basic auth username. Optional. See [Basic authentication](#basic-authentication).

#### `PGBOSS_DASHBOARD_AUTH_PASSWORD`

The basic auth password. Optional. See [Basic authentication](#basic-authentication).

#### `PGBOSS_DASHBOARD_BASE_PATH`

The sub-path to serve the dashboard under, such as `/pgboss`. See [Serving under a sub-path](#serving-under-a-sub-path).

Default: `/`

#### `PGBOSS_DASHBOARD_READ_ONLY`

`true` or `1` turns off sending jobs, retry, cancel, resume and delete on a job's page, pausing and resuming queues, adding and removing schedules, subscribing and unsubscribing queues, and publishing events. See [Job actions](#job-actions), [Send job](#send-job), [Queues](#queues), [Schedules](#schedules) and [Subscriptions](#subscriptions).

#### `PGBOSS_DASHBOARD_QUERY_TIMEOUT`

The maximum milliseconds a dashboard query runs before the server cancels it (`statement_timeout`). `0` leaves the timeout to the database. A change takes a restart. See [Connection poolers](#connection-poolers).

Default: `60000`

#### `PGBOSS_DASHBOARD_SITE_URL`

The public URL the dashboard is served at, as `https://host[:port]`. It's needed behind a proxy that ends HTTPS. See [Reverse proxy](#reverse-proxy).

### Basic authentication

To protect the dashboard with basic authentication, set `PGBOSS_DASHBOARD_AUTH_USERNAME` and `PGBOSS_DASHBOARD_AUTH_PASSWORD`:

```bash
PGBOSS_DASHBOARD_AUTH_USERNAME=admin \
PGBOSS_DASHBOARD_AUTH_PASSWORD=secret \
DATABASE_URL="postgres://localhost/mydb" \
npx @pg-boss/dashboard
```

Set both variables or neither. If only one is set, the dashboard throws an error on startup.

Without a credential or `PGBOSS_DASHBOARD_READ_ONLY`, the server logs a warning when it starts, because anyone who can reach the dashboard can send and change jobs, pause and resume queues, change schedules and subscriptions, and publish events. A [mounted dashboard](#mounting-inside-an-existing-application) doesn't warn, because its host handles authentication.

### Multiple schemas

Each entry in `DATABASE_URL` is one pg-boss schema. Name the schema on the connection string with `?schema=`. An entry without it reads the schema in [`PGBOSS_SCHEMA`](#pgboss-schema), or `pgboss` when that isn't set:

```bash
DATABASE_URL="postgres://localhost/mydb?schema=jobs" npx @pg-boss/dashboard
```

The dashboard takes `schema` off the connection string before it connects. Other parameters, such as `sslmode`, reach Postgres as written.

To monitor more than one schema, separate the entries with a pipe (`|`):

```bash
DATABASE_URL="postgres://host1/db1|postgres://host2/db2?schema=jobs" npx @pg-boss/dashboard
```

You can name each entry so you can tell them apart in the UI. An entry without a name is named after the database in its connection string:

```bash
DATABASE_URL="Production=postgres://prod/db?schema=jobs|Staging=postgres://stage/db" npx @pg-boss/dashboard
```

Two unnamed entries for the same database, such as two schemas in one database, would share a name. The later entry shows its schema, as in `app (jobs)`. Name each entry to choose what shows instead.

The top bar on every page starts with the name of the schema being shown, and a colored dot that marks its place in the configuration. When you configure more than one schema, the name opens a menu to switch between them. Switching keeps you on the same page. From a page about one item, such as a queue or a job, switching opens the list that page sits under instead (Queues, for both), since the other schema may not have that item. A shared link opens the same schema, because the URL's `schema` query parameter holds the selected schema (a URL without it opens the first schema). Dashboard 1.x named the schema with `db` in its links. The dashboard opens such a link at the same URL with `schema` in its place.

#### A DATABASE_URL the host sets

A host such as Heroku, Render or Railway sets `DATABASE_URL` itself for an attached database, and may replace it when it rotates the database's credentials. An edit to the variable can then be lost. Leave `DATABASE_URL` as the host sets it, and name the schema with `PGBOSS_SCHEMA`:

```bash
PGBOSS_SCHEMA=jobs npx @pg-boss/dashboard
```

To keep more than one entry, or to name the entry, build `DATABASE_URL` in the start command from the variable the host sets. The shell reads the host's value each time the dashboard starts, which picks up rotated credentials on the next restart:

```bash
DATABASE_URL="Production=${DATABASE_URL}|Reporting=${REPORTING_DATABASE_URL}?schema=reports" npx @pg-boss/dashboard
```

When the host's connection string already has a query, such as `?sslmode=require`, add the schema with `&schema=` instead.

## Production deployment

### Option 1: Direct Node.js

```bash
npm install @pg-boss/dashboard

DATABASE_URL="postgres://user:pass@localhost:5432/db" \
  node node_modules/@pg-boss/dashboard/build/server.js
```

### Option 2: Docker

```dockerfile
FROM node:24
WORKDIR /app
RUN npm install -g @pg-boss/dashboard
ENV PORT=3000
EXPOSE 3000
CMD ["pg-boss-dashboard"]
```

```bash
docker build -t pgboss-dashboard .
docker run -d \
  -e DATABASE_URL="postgres://user:pass@host:5432/db" \
  -p 3000:3000 \
  pgboss-dashboard
```

### Option 3: Docker Compose

```yaml
services:
  dashboard:
    image: node:24
    working_dir: /app
    command: sh -c "npm install -g @pg-boss/dashboard && exec pg-boss-dashboard"
    environment:
      DATABASE_URL: postgres://user:pass@db:5432/mydb?schema=pgboss
      PORT: 3000
    ports:
      - "3000:3000"
    depends_on:
      - db
```

### Reverse proxy

For production, place a reverse proxy in front of any of the above options. This Nginx configuration accepts HTTPS and forwards plain HTTP to the dashboard:

```nginx
server {
    listen 443 ssl;
    server_name pgboss.example.com;
    ssl_certificate /etc/ssl/certs/pgboss.example.com.pem;
    ssl_certificate_key /etc/ssl/private/pgboss.example.com.key;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
    }
}
```

Behind this proxy, pages load but every action fails with a 400 until you set the site URL. The browser sends `Origin: https://pgboss.example.com`. The dashboard sees a request for `http://pgboss.example.com`, because the proxy forwards plain HTTP. React Router rejects the action because the two origins differ. A proxy that rewrites `Host` causes the same 400 through a host mismatch. The server log has a warning for each refused action, with both origins. Set `PGBOSS_DASHBOARD_SITE_URL` to the URL your browser uses:

```bash
PGBOSS_DASHBOARD_SITE_URL=https://pgboss.example.com npx @pg-boss/dashboard
```

Every request then takes this scheme and host so that actions and redirects match what the browser sees. Give the origin only. A sub-path goes in `PGBOSS_DASHBOARD_BASE_PATH`. The dashboard stops at startup on a value with a path, a query or credentials.

While `PGBOSS_DASHBOARD_SITE_URL` is set, actions work only from that site. Unset it to use the dashboard directly, for example at `http://localhost:3000`. A 500 after the site URL is set means the action passed this check and then failed. The server log has its error.

### Connection poolers

The dashboard applies the `PGBOSS_DASHBOARD_QUERY_TIMEOUT` value with `SET statement_timeout` when it opens each connection. Behind a transaction pooler, such as PgBouncer in transaction mode or Supavisor on port 6543, the setting stays on the server connection after the dashboard's statement ends. A pg-boss worker or any other client that runs on that server connection later keeps the dashboard's timeout, which is 60 seconds by default. The server cancels any statement of that client's that takes longer.

Set `PGBOSS_DASHBOARD_QUERY_TIMEOUT=0` to keep the dashboard from setting a timeout. The database's own `statement_timeout` then applies. The dashboard waits for each query until the database ends it. To bound the dashboard's queries from the database, give the dashboard its own role and set the timeout on that role:

```sql
ALTER ROLE pgboss_dashboard SET statement_timeout = '60s';
```

Postgres applies a role's setting only to that role's sessions. A pooler keeps separate server connections for each role.

Behind RDS Proxy, the `SET` pins each dashboard connection to one database connection. The dashboard's pool holds at most 10 connections and closes idle ones.

### Serving under a sub-path

By default the dashboard serves from the root path (`/`). To serve it under a sub-path (for example behind a reverse proxy at `https://example.com/pgboss/`), set `PGBOSS_DASHBOARD_BASE_PATH` when you start it:

```bash
PGBOSS_DASHBOARD_BASE_PATH=/pgboss npx @pg-boss/dashboard
```

Assets, in-app navigation, and action redirects all stay under the prefix. The published npm package needs no rebuild, because the base path is a runtime setting. Have the reverse proxy forward the prefix unchanged, without stripping it. Match `/pgboss` with no trailing slash, because the home page fetches its data at `/pgboss.data`.

```nginx
location /pgboss {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
}
```

> Setting `PGBOSS_DASHBOARD_BASE_PATH` at build time also works and bakes the prefix into the build. A value set at runtime takes precedence.

> The dev server (`npm run dev`) serves its pages under `PGBOSS_DASHBOARD_BASE_PATH` too, but its assets stay at the root path. Test a reverse proxy against the built dashboard.

### Mounting inside an existing application

If you already run a Node.js server, you can mount the dashboard in it instead of running a separate process. `createDashboardHandler()` returns a standard [Fetch API](https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API) handler, `(request: Request) => Promise<Response>`.

A framework built on `Request`/`Response`, such as Hono, passes requests straight to the handler:

```ts
import { Hono } from 'hono'
import { createDashboardHandler } from '@pg-boss/dashboard/handler'

const dashboard = createDashboardHandler({
  schemas: [{ url: process.env.DATABASE_URL!, schema: 'pgboss' }],
  basePath: '/admin/queues',
})

const app = new Hono()

app.use('/admin/*', requireAdmin) // your own authentication middleware
app.all('/admin/queues', (c) => dashboard(c.req.raw))
app.all('/admin/queues.data', (c) => dashboard(c.req.raw)) // the home page's data request
app.all('/admin/queues/*', (c) => dashboard(c.req.raw))
```

With Express, Fastify or plain `node:http`, convert the request first. `@hono/node-server` ships an adapter that does the conversion:

```ts
import express from 'express'
import { getRequestListener } from '@hono/node-server'

const app = express()

app.use(['/admin/queues', '/admin/queues.data'], requireAdmin, (req, res) => {
  req.url = req.originalUrl // Express strips the mount path; the handler needs it
  return getRequestListener(dashboard)(req, res)
})
```

| Option | Description |
|--------|-------------|
| `schemas` | One or more `{ url, name?, schema? }` entries, each a connection string and the pg-boss schema in it. The first is selected by default. Give each a distinct `name` when two connection strings end in the same database name. Dashboard 1.x named this option `databases`. |
| `basePath` | The path you mount the handler under. Requests must reach the handler with this prefix still in the URL. Defaults to `/`. |
| `siteUrl` | The public URL the dashboard is served at, as `https://host[:port]`. Needed behind a proxy (see below). |
| `auth` | Puts the `PGBOSS_DASHBOARD_AUTH_*` Basic credential in front of the mounted dashboard. Defaults to `false`, because the host app normally handles authentication. |

When you mount the handler:

- **Authentication is yours.** The handler adds none of its own. Without a guard in front of the handler, any visitor can read job payloads. Place the handler behind whatever already protects your admin routes.
- **It's lazy.** The handler imports nothing and opens no database connection until the first request arrives. Its connection pool drains again when the dashboard is idle.
- **It doesn't depend on the working directory.** It resolves static assets relative to the installed package.
- **Route the home page's data request too.** React Router fetches it at `<basePath>.data`, which sits beside the mount path instead of under it. With only a `/admin/queues/*` pattern, the Home link shows a 404 because the pattern misses that request. Anything else outside the base path gets a plain 404 from the handler.
- **Call `close()` when your server shuts down.** The standalone server exits on `SIGTERM`/`SIGINT`. The handler leaves signals to you. `await dashboard.close()` ends its database pools. A closed handler answers 503.
- **Behind a reverse proxy, pass the public URL.** React Router rejects a form submission whose `Origin` doesn't match the request URL. When your server sees an internal address such as `http://127.0.0.1:3000`, pages render but every action fails with a 400. Pass `siteUrl: 'https://admin.example.com'`, which works like [`PGBOSS_DASHBOARD_SITE_URL`](#reverse-proxy), or pass the handler a `Request` with the public URL.
- **Environment variables.** `PGBOSS_DASHBOARD_QUERY_TIMEOUT` and `PGBOSS_DASHBOARD_READ_ONLY` apply. `DATABASE_URL`, `PORT`, `HOST`, `PGBOSS_DASHBOARD_BASE_PATH` and `PGBOSS_DASHBOARD_SITE_URL` don't, because the options replace them. `PGBOSS_DASHBOARD_AUTH_*` is off unless you pass `auth: true`. If `PGBOSS_DASHBOARD_AUTH_*` or `PGBOSS_DASHBOARD_SITE_URL` is set while the matching option is off, the dashboard says so when you construct the handler.

## Enabling warning persistence

To capture warnings in the dashboard, enable warning persistence in your pg-boss configuration:

```javascript
const { PgBoss } = require('pg-boss');

const boss = new PgBoss({
  connectionString: 'postgres://localhost/mydb',
  persistWarnings: true  // Enable warning persistence
});
```

Each warning matches a [`warning`](./api/events.md#warning) event that pg-boss emits:
- `slow_query`: Queries taking longer than expected
- `queue_backlog`: Queues exceeding their warning threshold
- `queue_paused`: A paused queue holds jobs
- `clock_skew`: Database clock drift detection
- `listen_notify_unavailable`: `useListenNotify` is on but no listener could be established
- `invalid_schedule`: A stored schedule could not be evaluated and was skipped
- `index_bloat`: A job index holds far more pages than its live entries need and was not rebuilt
- `xmin_horizon`: Vacuum reclaims nothing because something is pinning the MVCC horizon
- `autovacuum_disabled`: Nothing is vacuuming a job table at all
- `monitor_backoff`: The queue-stats aggregate was deferred to keep autovacuum moving
- `handler_overrun`: A `work()` handler ran past `expireInSeconds` and was still running after its batch failed

The dashboard shows a warning type written by a newer pg-boss core under its raw name.

## Tech stack

- **Framework**: [React Router 8](https://reactrouter.com/) (framework mode)
- **Server**: [Hono](https://hono.dev/)
- **Styling**: [Tailwind CSS v4](https://tailwindcss.com/)
- **Components**: [Base UI](https://base-ui.com/)
- **Database**: [pg](https://node-postgres.com/) (PostgreSQL client)
- **Testing**: [Vitest](https://vitest.dev/) + [Testing Library](https://testing-library.com/)

## Troubleshooting

### "Error loading dashboard"

- Check that `DATABASE_URL` is correct and the database is reachable
- Check PostgreSQL logs for connection errors
- The dashboard waits up to 10 seconds to open a connection. A firewall that drops the traffic to the database makes each page show this error after those 10 seconds.

### "pg-boss isn't installed in this schema"

The database has no pg-boss schema with the name in the entry's `?schema=` (`pgboss` without one). The application's pg-boss creates the schema when it first starts. The [CLI](./cli.md) can also create it ahead of time. The dashboard doesn't install pg-boss.

### Missing warnings

- Ensure `persistWarnings: true` is set in your pg-boss configuration
- pg-boss records warnings only after you turn this option on

### Stale queue stats

pg-boss's monitor caches queue statistics in the `queue` table. They update every [`monitorIntervalSeconds`](./api/constructor.md#monitorintervalseconds), which defaults to 60 seconds.

### Empty queue metrics

- Ensure `persistQueueStats: true` is set on the pg-boss instances that run the monitor. Without it `queue_stats` stays empty. The queue page then draws its Backlog chart in gray, and the metrics page draws a gray chart in place of its charts, each with a note on how to record stats.
- History starts with the first monitor pass after the option is turned on. A range that reaches back before then is empty for that stretch.

## Contributing

To work on the dashboard from source, see the [package README](https://github.com/timgit/pg-boss/blob/master/packages/dashboard/README.md#development).
