# Proxy

The [`@pg-boss/proxy`](https://www.npmjs.com/package/@pg-boss/proxy) package is an HTTP proxy that exposes pg-boss methods over a JSON API. Use it to call pg-boss from non-Node runtimes or serverless functions, or to pool connections as you scale.

By default the proxy is stateless. It only opens a database connection and serves requests, because it turns off job supervision, scheduling and migrations. `start()` starts its pg-boss instance, which opens the database connection.

## Features

- Call pg-boss methods (`send`, `fetch`, `complete`, `getQueue`, and more) over plain JSON.
- Run it on any runtime. It ships a runtime-neutral entry point and a Node server, with shutdown adapters for Node, Deno and Bun.
- Explore the API in the built-in Swagger UI, or read the OpenAPI spec served next to it.
- Allowlist or denylist specific pg-boss methods to control what's exposed.
- Turn on optional basic authentication and CORS.
- Configure everything from code options or environment variables.

## Quick start

```bash
npm install @pg-boss/proxy
DATABASE_URL="postgres://user:password@localhost:5432/mydb" npx @pg-boss/proxy
```

The command listens on every IPv4 interface, and [basic authentication](#authentication) is off until you configure it. Set [`HOST=localhost`](#env-host) to accept only local connections.

Then visit:

- `http://localhost:3000`: proxy home page with links to all endpoints
- `http://localhost:3000/docs`: interactive Swagger documentation
- `http://localhost:3000/openapi.json`: OpenAPI spec

To run the proxy inside an existing Node app, start it from code:

```ts
import { createProxyServerNode } from '@pg-boss/proxy/node'

const proxy = await createProxyServerNode()
await proxy.start()
// Reads DATABASE_URL from process.env, listens on PORT (default 3000)
```

## API usage

Once the proxy is running, call it from any HTTP client:

```bash
# Send a job to a queue
curl -X POST http://localhost:3000/api/send \
  -H "Content-Type: application/json" \
  -d '{"name": "my-queue", "data": {"key": "value"}}'

# Fetch jobs from a queue
curl -X POST http://localhost:3000/api/fetch \
  -H "Content-Type: application/json" \
  -d '{"name": "my-queue"}'

# Complete a fetched job. Passing the job (or its id and retryCount) instead of the id
# settles only the attempt you fetched. See /api/jobs#passing-jobs-instead-of-ids
curl -X POST http://localhost:3000/api/complete \
  -H "Content-Type: application/json" \
  -d '{"name": "my-queue", "id": {"id": "<job id>", "retryCount": 0}}'

# Get queue information
curl "http://localhost:3000/api/getQueue?name=my-queue"

# Get all queues
curl "http://localhost:3000/api/getQueues"
```

To get the latest started job in the `completed` state, send:

```bash
curl 'http://localhost:3000/api/findJobs?name=my-queue&state=completed&orderByField=startedOn&orderByDirection=desc&limit=1'
```

Send `orderByField` and `orderByDirection` together. `state` can't be combined with `queued`. See [findJobs](./api/jobs.md#findjobs-name-options) for the accepted values and pagination rules.

## Response format

Every endpoint returns the same JSON envelope:

```json
// Success
{ "ok": true, "result": <value | null> }

// Error
{ "ok": false, "error": { "message": "..." } }
```

The `result` field holds the return value of the pg-boss method. The proxy answers `200` for success, `400` for invalid input, `401` for missing or wrong credentials, `413` for a body that's too large, and `500` for a server error. A `4xx` thrown as an `HTTPException` by your middleware keeps its status and message, and so does Hono's own `415` for a wrong content type.

## Entry points

This package ships a runtime-neutral entry point and a Node-only entry point.

### Runtime-neutral (default)

This entry point runs on any runtime:

```ts
import { createProxyService } from '@pg-boss/proxy'

const { app, start, stop } = await createProxyService({
  options: {
    connectionString: 'postgres://user:pass@host/database'
  }
})

await start()
// later
await stop()
```

### Node convenience entry point

This entry point returns a Node server that's ready to listen and handles shutdown signals for you:

```ts
import { createProxyServerNode } from '@pg-boss/proxy/node'

const proxy = await createProxyServerNode()
await proxy.start()
```

## Lifecycle wiring by runtime

`createProxyServerNode` automatically attaches `SIGINT` and `SIGTERM` handlers. Set `attachSignals: false` to opt out and manage shutdown yourself.

With `createProxyService`, or on a runtime other than Node, wire up shutdown yourself with `attachShutdownListeners` and the adapter for your runtime:

### Node

```ts
import { attachShutdownListeners, createProxyService, nodeShutdownAdapter } from '@pg-boss/proxy'

const { app, start, stop } = await createProxyService({
  options: { connectionString: process.env.DATABASE_URL }
})

await start()

attachShutdownListeners(['SIGINT', 'SIGTERM'], nodeShutdownAdapter, stop)
```

### Deno

```ts
import { attachShutdownListeners, createDenoShutdownAdapter, createProxyService } from '@pg-boss/proxy'

const { start, stop } = await createProxyService({
  options: {
    connectionString: Deno.env.get('DATABASE_URL')
  }
})

await start()

attachShutdownListeners(['SIGINT', 'SIGTERM'], createDenoShutdownAdapter(), stop)
```

### Bun

```ts
import { attachShutdownListeners, createProxyService, bunShutdownAdapter } from '@pg-boss/proxy'

const { start, stop } = await createProxyService({
  options: { connectionString: process.env.DATABASE_URL }
})

await start()

attachShutdownListeners(['SIGINT', 'SIGTERM'], bunShutdownAdapter, stop)
```

## Configuration

Configure the proxy with **code options** or **environment variables**. When both set the same thing, the code option wins.

### Code options

The proxy accepts the following options:

```ts
import { createProxyService } from '@pg-boss/proxy'

const { app, boss } = await createProxyService({
  options: { connectionString: process.env.DATABASE_URL },
  prefix: '/api',
  requestLogger: true,
  logFormat: 'text', // 'text' or 'json'
  exposeErrors: false,
  bodyLimit: 1024 * 1024,
  routes: {
    allow: ['send', 'fetch'],
    deny: ['deleteQueue']
  },
  pages: {
    root: true,
    docs: true,
    openapi: true
  },
  auth: {
    username: 'admin',
    password: 'secret'
  },
  cors: {
    origin: 'https://example.com',
    methods: 'GET,POST',
    credentials: true
  }
})
```

| Option | Default |
| - | - |
| [`options`](#options) | |
| [`prefix`](#prefix) | `/api` |
| [`port`](#port) | `3000` |
| [`hostname`](#hostname) | `localhost` |
| [`env`](#env) | `process.env` |
| [`middleware`](#middleware) | |
| [`authorize`](#authorize) | |
| [`requestLogger`](#requestlogger) | `true` |
| [`logFormat`](#logformat) | `text` |
| [`exposeErrors`](#exposeerrors) | `false` |
| [`bodyLimit`](#bodylimit) | `1048576` (1MB) |
| [`routes.allow`](#routes-allow) | all |
| [`routes.deny`](#routes-deny) | none |
| [`pages.root`](#pages-root) | `true` |
| [`pages.docs`](#pages-docs) | `true` |
| [`pages.openapi`](#pages-openapi) | `true` |
| [`auth.username`](#auth-username) | |
| [`auth.password`](#auth-password) | |
| [`cors.origin`](#cors-origin) | |
| [`cors.methods`](#cors-methods) | `GET,POST,PUT,DELETE,PATCH,OPTIONS` |
| [`cors.headers`](#cors-headers) | `Content-Type,Authorization` |

#### `options`

`ConstructorOptions`

The PgBoss constructor options. See [PgBoss constructor options](#pgboss-constructor-options).

#### `prefix`

`string`, defaults to `/api`

The URL prefix for all API routes.

#### `port`

`number`, defaults to `3000`

The listening port.

#### `hostname`

`string`, defaults to `localhost`

The listening hostname.

#### `env`

`Record<string, string>`, defaults to `process.env`

The environment variables the proxy reads. See [Environment variables](#environment-variables).

#### `middleware`

`MiddlewareHandler | MiddlewareHandler[]`

Hono middleware to apply to API routes. See [Custom middleware](#custom-middleware).

#### `authorize`

`(context, method) => AuthorizeResult`

Decides each API request with the pg-boss method it calls. See [Authorizing each call](#authorizing-each-call).

#### `requestLogger`

`boolean`, defaults to `true`

Turns the default request logging middleware on or off.

#### `logFormat`

`'text' | 'json'`, defaults to `text`

The log output format.

#### `exposeErrors`

`boolean`, defaults to `false`

Returns actual error messages to clients.

#### `bodyLimit`

`number`, defaults to `1048576` (1MB)

The maximum request body size in bytes.

#### `routes.allow`

`string[]`, defaults to all

The pg-boss methods to expose. See [Route filtering](#route-filtering).

#### `routes.deny`

`string[]`, defaults to none

The pg-boss methods to exclude. See [Route filtering](#route-filtering).

#### `pages.root`

`boolean`, defaults to `true`

Turns the root page (`/`) on or off. See [Disabling pages](#disabling-pages).

#### `pages.docs`

`boolean`, defaults to `true`

Turns the Swagger docs (`/docs`) on or off.

#### `pages.openapi`

`boolean`, defaults to `true`

Turns the OpenAPI spec (`/openapi.json`) on or off.

#### `auth.username`

`string`

The basic auth username. See [Authentication](#authentication).

#### `auth.password`

`string`

The basic auth password.

#### `cors.origin`

`string`

The CORS allowed origins. See [CORS](#cors).

#### `cors.methods`

`string`, defaults to `GET,POST,PUT,DELETE,PATCH,OPTIONS`

The CORS allowed methods.

#### `cors.headers`

`string`, defaults to `Content-Type,Authorization`

The CORS allowed headers.

### Environment variables

The proxy also reads these environment variables.

| Variable | Default |
| - | - |
| [`DATABASE_URL`](#database-url) | |
| [`PORT`](#env-port) | `3000` |
| [`HOST`](#env-host) | `0.0.0.0` for the `pg-boss-proxy` command, otherwise `localhost` |
| [`PGBOSS_PROXY_INSTANCE_NAME`](#pgboss-proxy-instance-name) | `pg-boss-proxy` |
| [`PGBOSS_PROXY_PREFIX`](#pgboss-proxy-prefix) | `/api` |
| [`PGBOSS_PROXY_REQUEST_LOGGER`](#pgboss-proxy-request-logger) | `true` |
| [`PGBOSS_PROXY_LOG_FORMAT`](#pgboss-proxy-log-format) | `text` |
| [`PGBOSS_PROXY_EXPOSE_ERRORS`](#pgboss-proxy-expose-errors) | `false` |
| [`PGBOSS_PROXY_BODY_LIMIT`](#pgboss-proxy-body-limit) | `1048576` |
| [`PGBOSS_PROXY_ROUTES_ALLOW`](#pgboss-proxy-routes-allow) | all |
| [`PGBOSS_PROXY_ROUTES_DENY`](#pgboss-proxy-routes-deny) | none |
| [`PGBOSS_PROXY_PAGE_ROOT`](#pgboss-proxy-page-root) | `true` |
| [`PGBOSS_PROXY_PAGE_DOCS`](#pgboss-proxy-page-docs) | `true` |
| [`PGBOSS_PROXY_PAGE_OPENAPI`](#pgboss-proxy-page-openapi) | `true` |
| [`PGBOSS_PROXY_AUTH_USERNAME`](#pgboss-proxy-auth-username) | |
| [`PGBOSS_PROXY_AUTH_PASSWORD`](#pgboss-proxy-auth-password) | |
| [`PGBOSS_PROXY_CORS_ORIGIN`](#pgboss-proxy-cors-origin) | |
| [`PGBOSS_PROXY_CORS_METHODS`](#pgboss-proxy-cors-methods) | `GET,POST,PUT,DELETE,PATCH,OPTIONS` |
| [`PGBOSS_PROXY_CORS_HEADERS`](#pgboss-proxy-cors-headers) | `Content-Type,Authorization` |
| [`PGBOSS_PROXY_CORS_EXPOSE_HEADERS`](#pgboss-proxy-cors-expose-headers) | |
| [`PGBOSS_PROXY_CORS_CREDENTIALS`](#pgboss-proxy-cors-credentials) | `false` |
| [`PGBOSS_PROXY_CORS_MAX_AGE`](#pgboss-proxy-cors-max-age) | |

#### `DATABASE_URL`

The PostgreSQL connection string.

#### `PORT` {#env-port}

The listening port.

Default: `3000`

#### `HOST` {#env-host}

The listening hostname.

Default: `0.0.0.0`, every IPv4 interface, for the `pg-boss-proxy` command, which `npx @pg-boss/proxy` runs. A server started with `createProxyServerNode()` defaults to `localhost`.

In a container, leave `HOST` unset. To accept connections only from the Docker host, publish the port as `127.0.0.1:3000:3000`.

#### `PGBOSS_PROXY_INSTANCE_NAME`

The name in the instance registry, used when `instanceName` is not passed.

Default: `pg-boss-proxy`

#### `PGBOSS_PROXY_PREFIX`

The URL prefix for API routes.

Default: `/api`

#### `PGBOSS_PROXY_REQUEST_LOGGER`

Turns request logging on or off.

Default: `true`

#### `PGBOSS_PROXY_LOG_FORMAT`

The log format, `text` or `json`.

Default: `text`

#### `PGBOSS_PROXY_EXPOSE_ERRORS`

Returns actual error messages to clients.

Default: `false`

#### `PGBOSS_PROXY_BODY_LIMIT`

The maximum request body size in bytes.

Default: `1048576`

#### `PGBOSS_PROXY_ROUTES_ALLOW`

A comma-separated list of routes to expose.

Default: all

#### `PGBOSS_PROXY_ROUTES_DENY`

A comma-separated list of routes to exclude.

Default: none

#### `PGBOSS_PROXY_PAGE_ROOT`

Turns the root page on or off.

Default: `true`

#### `PGBOSS_PROXY_PAGE_DOCS`

Turns the Swagger docs on or off.

Default: `true`

#### `PGBOSS_PROXY_PAGE_OPENAPI`

Turns the OpenAPI spec on or off.

Default: `true`

#### `PGBOSS_PROXY_AUTH_USERNAME`

The basic auth username. It must be set with `PGBOSS_PROXY_AUTH_PASSWORD`.

#### `PGBOSS_PROXY_AUTH_PASSWORD`

The basic auth password. It must be set with `PGBOSS_PROXY_AUTH_USERNAME`.

#### `PGBOSS_PROXY_CORS_ORIGIN`

The CORS allowed origins, comma-separated or `*`.

#### `PGBOSS_PROXY_CORS_METHODS`

The CORS allowed methods.

Default: `GET,POST,PUT,DELETE,PATCH,OPTIONS`

#### `PGBOSS_PROXY_CORS_HEADERS`

The CORS allowed headers.

Default: `Content-Type,Authorization`

#### `PGBOSS_PROXY_CORS_EXPOSE_HEADERS`

The CORS exposed headers.

#### `PGBOSS_PROXY_CORS_CREDENTIALS`

Allows credentials in CORS requests.

Default: `false`

#### `PGBOSS_PROXY_CORS_MAX_AGE`

The CORS preflight cache duration in seconds.

### PgBoss constructor options

Pass any PgBoss constructor options in the `options` object:

```ts
const { app, boss } = await createProxyService({
  options: {
    connectionString: 'postgres://user:pass@host/database',
    schema: 'custom',
    supervise: true,    // enable job supervision (disabled by default)
    schedule: true,     // enable job creation by monitoring cron schedules (disabled by default)
    migrate: true       // run migrations on startup if needed (disabled by default)
  }
})
```

By default, the proxy sets `supervise`, `schedule` and `migrate` to `false` so it runs stateless. Set any of them to `true` to turn that feature on.

The proxy registers in the [instance registry](./api/ops.md#getinstances-options) as `pg-boss-proxy`. Pass `instanceName`, or set `PGBOSS_PROXY_INSTANCE_NAME`, to name each deployment.

### Authentication

Turn on basic auth with environment variables:

```bash
PGBOSS_PROXY_AUTH_USERNAME=admin
PGBOSS_PROXY_AUTH_PASSWORD=secret
```

Set both variables or neither. Auth then applies to every route under the prefix (`/api/*`, for example). A request without valid credentials gets a `401` and a `WWW-Authenticate` header. The root page (`/`), the Swagger docs (`/docs`) and the OpenAPI spec (`/openapi.json`) sit outside the prefix and stay public.

### CORS

Turn on CORS with environment variables:

```bash
# Required: comma-separated list of allowed origins (use "*" for any)
PGBOSS_PROXY_CORS_ORIGIN=https://example.com,https://app.example.com

# Optional: allowed HTTP methods (default: GET, POST, PUT, DELETE, PATCH, OPTIONS)
PGBOSS_PROXY_CORS_METHODS=GET,POST,PUT,DELETE

# Optional: allowed request headers (default: Content-Type, Authorization)
PGBOSS_PROXY_CORS_HEADERS=Content-Type,Authorization,X-Custom-Header

# Optional: headers exposed to the client (default: none)
PGBOSS_PROXY_CORS_EXPOSE_HEADERS=X-Request-Id

# Optional: allow credentials (default: false)
PGBOSS_PROXY_CORS_CREDENTIALS=true

# Optional: preflight cache duration in seconds (default: none)
PGBOSS_PROXY_CORS_MAX_AGE=3600
```

When `PGBOSS_PROXY_CORS_ORIGIN` is set, the proxy applies CORS middleware to every route under the prefix, but not to the root page or docs. CORS runs before auth. A browser preflight gets its answer without credentials.

### Custom middleware

Add your own Hono middleware to the API routes:

```ts
import { secureHeaders } from 'hono/secure-headers'

const { app, boss } = await createProxyService({
  options: { connectionString: 'postgres://user:pass@host/database' },
  middleware: [
    secureHeaders({
      xFrameOptions: false,
      xXssProtection: false
    })
  ]
})
```

### Authorizing each call

`middleware` runs before every route under the prefix and doesn't know which method was called. The proxy calls `authorize` for each API request with the pg-boss method name so that you can grant access by method and by caller:

```ts
const { app, boss } = await createProxyService({
  options: { connectionString: 'postgres://user:pass@host/database' },
  middleware: [identifyCaller],
  authorize: async (context, method) => {
    const caller = context.get('caller')
    if (!caller) {
      context.header('WWW-Authenticate', 'Bearer')
      return { status: 401, message: 'Missing or invalid token' }
    }
    return caller.methods.includes(method)
  }
})
```

- `authorize` runs after `middleware` and sees anything a middleware set on the context. It runs before the proxy validates the request body or query.
- Return `true` to let the call through. `false` refuses it with `403 Forbidden`. `{ status, message }` refuses it with that status. Anything else, including returning nothing, refuses the call with `403`.
- The refusal keeps any headers you set on the context before returning, such as `WWW-Authenticate`.
- `/meta` is authorized as the method `meta`. Requests for the root page, the docs and the OpenAPI spec don't reach `authorize`, because they aren't API routes.
- An `authorize` hook that throws answers `500`. The response includes the message only when `exposeErrors` is on. An `HTTPException` below `500` keeps its status and message whether or not `exposeErrors` is on.
- A request for a method removed by `routes.allow` or `routes.deny` answers `404` before `authorize` is called, because the method has no route.

### Mounting several services

`app` is a Hono app, which you can mount in another Hono app with `route()`. One parent app can serve several databases, because each service wraps its own `PgBoss` instance:

```ts
import { Hono } from 'hono'
import { createProxyService } from '@pg-boss/proxy'

const parent = new Hono()

for (const [name, connectionString] of Object.entries(databases)) {
  const { app, boss } = await createProxyService({
    options: { connectionString },
    prefix: '',
    env: {}
  })
  await boss.start()
  parent.route(`/db/${name}`, app)
}
```

- With `prefix: ''`, a database's methods are at `/db/<name>/send` and so on. With the default prefix they're at `/db/<name>/api/send`.
- The root page, the docs and the OpenAPI spec are served under the mount too (`/db/<name>/docs`) and link through it. The docs' **Try it out** calls the right database, because the spec lists the mount as its server.
- `env: {}` keeps every service from reading `PGBOSS_PROXY_*` variables and `DATABASE_URL` from the process, which would otherwise apply to every service.
- Call each service's `stop()` when the parent shuts down.

### Custom PgBoss factory

To wrap or change pg-boss behavior, pass a `bossFactory` function:

```ts
import { PgBoss } from 'pg-boss'

const { app, boss } = await createProxyService({
  bossFactory: (options) => {
    const instance = new PgBoss({
      ...options,
      // Custom configuration
    })

    // Wrap methods with logging
    const originalSend = instance.send.bind(instance)
    instance.send = async (...args) => {
      console.log('send called with:', args)
      return originalSend(...args)
    }

    return instance
  }
})

await boss.start()
```

### Route filtering

Allowlist or denylist pg-boss methods to control which API routes the proxy exposes:

```ts
const { app, boss } = await createProxyService({
  options: { connectionString: 'postgres://user:pass@host/database' },
  routes: {
    // Only expose safe operations (default: all methods are exposed)
    allow: ['send', 'fetch', 'complete', 'fail', 'getQueue', 'getQueues']
  }
})
```

To expose every method except the listed methods, use `deny`:

```ts
const { app, boss } = await createProxyService({
  options: { connectionString: 'postgres://user:pass@host/database' },
  routes: {
    // Exclude destructive operations
    deny: ['deleteQueue', 'deleteAllJobs', 'deleteStoredJobs']
  }
})
```

### Disabling pages

Turn off the root page, the docs or the OpenAPI spec:

```ts
const { app, boss } = await createProxyService({
  options: { connectionString: 'postgres://user:pass@host/database' },
  pages: {
    root: false,      // Disable the home page
    docs: false,      // Disable Swagger UI
    openapi: false    // Disable OpenAPI JSON endpoint
  }
})
```

## Deployment

### Docker

```dockerfile
FROM node:24
WORKDIR /app
RUN npm install -g @pg-boss/proxy
ENV PORT=3000
EXPOSE 3000
CMD ["pg-boss-proxy"]
```

```bash
docker build -t pgboss-proxy .
docker run -d \
  -e DATABASE_URL="postgres://user:pass@host:5432/db" \
  -e PGBOSS_PROXY_AUTH_USERNAME=admin \
  -e PGBOSS_PROXY_AUTH_PASSWORD=secret \
  -e PGBOSS_PROXY_CORS_ORIGIN="https://myapp.com" \
  -p 3000:3000 \
  pgboss-proxy
```

### Docker Compose

```yaml
services:
  proxy:
    image: node:24
    working_dir: /app
    command: sh -c "npm install -g @pg-boss/proxy && exec pg-boss-proxy"
    environment:
      DATABASE_URL: postgres://user:pass@db:5432/mydb
      PORT: 3000
      PGBOSS_PROXY_REQUEST_LOGGER: "true"
      PGBOSS_PROXY_LOG_FORMAT: "json"
      PGBOSS_PROXY_AUTH_USERNAME: admin
      PGBOSS_PROXY_AUTH_PASSWORD: secret
      PGBOSS_PROXY_CORS_ORIGIN: "https://myapp.com"
    ports:
      - "3000:3000"
    depends_on:
      - db

  db:
    image: postgres:16
    environment:
      POSTGRES_USER: user
      POSTGRES_PASSWORD: pass
      POSTGRES_DB: mydb
    ports:
      - "5432:5432"
```

## API reference

- `http://localhost:3000/docs`: Swagger UI for exploring all endpoints
- `http://localhost:3000/openapi.json`: machine-readable OpenAPI specification

## Contributing

To work on the proxy from source, see the [package README](https://github.com/timgit/pg-boss/blob/master/packages/proxy/README.md#running-from-source).
