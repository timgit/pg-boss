import { Hono } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import { createRequestHandler, RouterContextProvider, type ServerBuild } from 'react-router'
import type { Context } from 'hono'
import { configureAuth } from './lib/auth.server'
import { configureReadOnly, openWritesWarning } from './lib/read-only.server'
import { getSchemaConfigs, findSchemaById, parseSiteUrl, toSiteOrigin, type SchemaConfig } from './lib/config.server'
import { schemaContext } from './lib/schema-context'
import type { ProServerOverlay, ProSite } from './lib/pro-contract'
import { renderManifestSource, withBasePath } from './lib/runtime-base-path'
import { stripBasePrefix } from './lib/base-path'

// Resolve the per-request load context the loaders/actions rely on. The selected
// schema comes from the `?schema=` query param or the `pgboss_schema` cookie, falling back
// to the first configured schema. With `v8_middleware` on, loaders read these
// values via `context.get(schemaContext)`.
//
// Exported for the tests, which assert the overlay hook runs last. Nothing else
// should call it.
export function getLoadContext (
  c: Context,
  schemas: SchemaConfig[],
  overlay: ProServerOverlay | null = null
): RouterContextProvider {
  const url = new URL(c.req.url)
  const schemaId = url.searchParams.get('schema') || c.req.header('cookie')?.match(/pgboss_schema=([^;]+)/)?.[1] || null
  const currentSchema = findSchemaById(schemas, schemaId) || schemas[0]

  const context = new RouterContextProvider()
  context.set(schemaContext, {
    schemas,
    currentSchema,
    connection: { url: currentSchema?.connection.url || 'postgres://localhost/pgboss', schema: currentSchema?.connection.schema || 'pgboss' },
  })

  // Last, so the overlay can narrow what was just chosen as well as add to it.
  // A viewer scoped to one schema has to be able to override `currentSchema`, not
  // merely to observe that the dashboard's default disagreed with them.
  overlay?.loadContext?.(c, context)

  return context
}

export interface CreateHonoAppOptions {
  /**
   * The React Router server build, or a function returning it. In production the
   * concrete build is passed; in development a function is passed so the build can be
   * re-fetched per request (picking up HMR updates).
   */
  build: ServerBuild | (() => ServerBuild | Promise<ServerBuild>);
  mode: 'development' | 'production';
  /**
   * Serve built client assets from `build/client`. Enabled in production; in development
   * the Vite dev server middleware serves assets instead.
   */
  serveStaticAssets?: boolean;
  /** Where the built client assets live. Defaults to `./build/client`, relative to the cwd. */
  clientRoot?: string;
  /** Defaults to the schemas described by DATABASE_URL. */
  schemas?: SchemaConfig[];
  /** Overrides the base path baked into the build. Production builds only. */
  basePath?: string;
  /** Apply PGBOSS_DASHBOARD_AUTH_*. Off when embedded: the host authenticates. */
  auth?: boolean;
  /**
   * The public origin (`https://host[:port]`) a proxy serves the dashboard at. Each request URL
   * takes its scheme and host before any route reads it. Defaults to PGBOSS_DASHBOARD_SITE_URL,
   * and `null` turns it off, as the embedded handler does without its own `siteUrl`.
   */
  siteUrl?: string | null;
  /**
   * The Pro overlay's server half, from `serverOverlayOf(build)`, or `null` for a build
   * without Pro, which is the only shape this package is ever tested against on its
   * own.
   *
   * Required, with no default, and that is the whole point. An entry point that
   * forgets it would serve a Pro build with none of Pro's authentication: no
   * session gate, no capability narrowing, every loader answering an anonymous
   * request. A default of `null` makes that a silent hole; requiring the field
   * makes it a compile error in the one place it can be introduced.
   */
  overlay: ProServerOverlay | null;
}

export function createHonoApp ({
  build: givenBuild,
  mode,
  serveStaticAssets = false,
  clientRoot = './build/client',
  schemas,
  basePath,
  auth = true,
  siteUrl,
  overlay,
}: CreateHonoAppOptions): Hono {
  const app = new Hono()
  const siteOrigin = siteUrl === undefined ? parseSiteUrl() : siteUrl === null ? undefined : toSiteOrigin(siteUrl, 'siteUrl')
  const build = typeof givenBuild === 'function' ? givenBuild : withBasePath(givenBuild, basePath)
  const mountPath = typeof build !== 'function' && build.basename && build.basename !== '/' ? build.basename : ''
  const publicSite: ProSite = {
    url: siteOrigin ? `${siteOrigin}${mountPath}` : null,
    basePath: typeof build === 'function' ? null : mountPath,
    schemas: () => schemas ?? getSchemaConfigs(),
  }

  if (mountPath) {
    // `${mountPath}.data` is the index route's data request: a sibling of the mount path.
    app.use('*', async (c, next) => {
      const { pathname } = new URL(c.req.url)
      const ours = pathname === mountPath || pathname === `${mountPath}.data` || pathname.startsWith(`${mountPath}/`)

      return ours ? next() : c.text('Not Found', 404)
    })
  }

  // Precedence between the authentication schemes, decided once.
  //
  // Hono dispatches in registration order, so this ordering *is* the rule: a
  // route registered before `app.use(basicAuth)` answers without ever reaching
  // it. An overlay that does not authenticate must therefore be registered
  // after the gate, or mounting Pro would quietly open a hole in a dashboard
  // that was password-protected the day before.
  //
  // A host that says it authenticates ignores a configured credential, and says so on stdout: an
  // operator who set a password and is not being asked for one needs to hear that from us. Pro
  // ignores PGBOSS_DASHBOARD_AUTH_* without a word, because the name already says the setting is
  // the dashboard's.
  const configuredCredential = Boolean(
    process.env.PGBOSS_DASHBOARD_AUTH_USERNAME || process.env.PGBOSS_DASHBOARD_AUTH_PASSWORD
  )

  if (overlay?.ownsAuth) {
    // An overlay that authenticates replaces the shared credential rather than
    // sitting behind it: stacking them prompts twice for two unrelated logins,
    // and the browser's Basic dialog is the one with no way to sign out. It goes
    // first because its own login route has to answer someone who is by
    // definition not authenticated yet.
    // `ownsAuth` without a `server` hook registers nothing, and this branch has
    // already skipped `configureAuth` — the result is a dashboard with no
    // authentication at all. `server` is optional on the contract because an overlay may add
    // routes without owning auth; claiming `ownsAuth` is what makes it required.
    if (!overlay.server) {
      throw new Error(
        'A Pro overlay that declares ownsAuth must provide a server() hook: it has ' +
        'replaced the built-in credential check and nothing else will authenticate.'
      )
    }

    overlay.server(app, publicSite)
  } else {
    // Basic auth (no-op unless PGBOSS_DASHBOARD_AUTH_* are set). Runs before the
    // handler so static assets and SSR responses are both gated — and before the
    // overlay, so anything it adds is gated too.
    if (auth) {
      configureAuth(app)
    } else if (configuredCredential) {
      console.log(
        'PGBOSS_DASHBOARD_AUTH_* ignored: this dashboard is mounted inside a host ' +
        'application, which is responsible for authenticating the request.'
      )
    }

    overlay?.server?.(app, publicSite)

    // After auth, so a refused change still needs the credential to provoke, and before the SSR
    // handler, so the one check covers every route action.
    configureReadOnly(app)

    // Said once, at startup, and not by the dev server, which only maintainers run.
    const open = mode === 'production' ? openWritesWarning(auth, configuredCredential) : null
    if (open) console.warn(open)
  }

  if (serveStaticAssets) {
    // The build's own basename is the single source of truth (baked by
    // react-router.config.ts at build time). When set, the browser requests assets at
    // `${basename}/assets/*` while the files live at `build/client/assets/*`, so strip
    // the prefix before the filesystem lookup.
    const basename = typeof build !== 'function' && build.basename && build.basename !== '/'
      ? build.basename
      : ''
    // `stripBasePrefix` carries the reasoning and the traversal guard; it lives in
    // `~/lib/base-path` so it can be tested directly. The catch-all below sees
    // every path, not just `${basename}/assets/*`, which is what makes an escape
    // reachable at all.
    const rewriteRequestPath = basename
      ? (path: string) => stripBasePrefix(path, basename)
      : undefined

    // The static manifest file still carries the baked asset URLs: answer with the re-homed one.
    if (typeof build !== 'function' && build !== givenBuild) {
      const manifestSource = renderManifestSource(build)

      app.get(build.assets.url, (c) => c.body(manifestSource, 200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-cache',
      }))
    }

    // Immutable only when a file was actually served.
    //
    // Keying on the URL prefix and `res.ok` instead would put a year of
    // immutable on any 200 answered under `${basename}/assets/*` — including an
    // SSR response, over the `no-store` it just earned for carrying job
    // payloads. Nothing routes there today, so it was latent rather than live.
    //
    // Two parts, because `onFound` runs after `serveStatic` has already built
    // its response: setting a header there does nothing. So it records that a
    // file was found, and the middleware outside sets the header on the response
    // once it exists. The manifest keeps its own `no-cache` — it is answered by
    // a route above, so `onFound` never fires for it.
    app.use(`${basename}/assets/*`, async (c, next) => {
      await next()

      if (c.get('servedStaticFile' as never)) {
        c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable')
      }
    })
    app.use(`${basename}/assets/*`, serveStatic({
      root: clientRoot,
      rewriteRequestPath,
      onFound: (_path, c) => {
        c.set('servedStaticFile' as never, true as never)
      },
    }))
    // Remaining public files (favicon, etc.); misses fall through to the SSR handler.
    app.use('*', serveStatic({ root: clientRoot, rewriteRequestPath }))
  }

  // Dashboard 1.x named the schema in `?db=`. A page opened from one of its links moves to the
  // same URL with `?schema=`, so the address bar shows the link to share. Single-fetch `.data`
  // requests come from this build's own links, which already say `schema`.
  app.get('*', async (c, next) => {
    const url = new URL(c.req.url)
    if (!url.searchParams.has('db') || url.pathname.endsWith('.data')) return next()

    const params = new URLSearchParams()
    for (const [key, value] of url.searchParams) {
      if (key === 'db') {
        if (!url.searchParams.has('schema') && !params.has('schema')) params.append('schema', value)
      } else {
        params.append(key, value)
      }
    }
    const search = params.toString()

    // Leading slashes collapse to one. A path that starts with `//` makes a protocol-relative
    // Location, which a browser follows to another host.
    return c.redirect(`${url.pathname.replace(/^\/+/, '/')}${search ? `?${search}` : ''}`, 301)
  })

  const productionHandler = typeof build === 'function' ? undefined : createRequestHandler(build, mode)

  app.all('*', async (c) => {
    const handler = productionHandler ?? createRequestHandler(await (build as () => ServerBuild | Promise<ServerBuild>)(), mode)
    const response = await handler(c.req.raw, getLoadContext(c, schemas ?? getSchemaConfigs(), overlay))

    if (response.status === 400) warnOnRefusedAction(c.req.raw)

    // Pages carry job payloads.
    if (!response.headers.has('Cache-Control')) {
      response.headers.set('Cache-Control', 'no-store')
    }
    return response
  })

  if (!siteOrigin) return app

  // An outer app, so auth, the overlay and React Router's origin check all read the public URL.
  const site = new Hono()
  site.all('*', (c) => app.fetch(atSiteOrigin(c.req.raw, siteOrigin), c.env))

  return site
}

// React Router refuses an action whose Origin differs from the request URL's origin, with a bare
// 400 and "Error: Bad Request" in the log. This names the setting that fixes the usual cause, a
// proxy that ends HTTPS and forwards plain HTTP.
function warnOnRefusedAction (request: Request): void {
  if (request.method === 'GET' || request.method === 'HEAD') return

  const origin = request.headers.get('origin')

  if (!origin) return

  let served: string

  try {
    served = new URL(request.url).origin
  } catch {
    return
  }

  if (origin.toLowerCase() === served.toLowerCase()) return

  console.warn(`Refused an action from ${origin}, which does not match the dashboard's own origin, ${served}. Behind a proxy that ends HTTPS, set PGBOSS_DASHBOARD_SITE_URL, or the handler's siteUrl option, to the URL the browser uses.`)
}

// Set the path on the site URL rather than resolving it, so a request for `//other.host/`
// keeps the site's host.
//
// The init is spelled out rather than passing `request` as it. @hono/node-server hands over a
// request that is not a native one, and from Node 26 undici brand-checks each getter it reads
// from an init, so `duplex`, which that request does not proxy, throws "Illegal invocation".
function atSiteOrigin (request: Request, origin: string): Request {
  const { pathname, search } = new URL(request.url)
  const url = new URL(origin)
  url.pathname = pathname
  url.search = search
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
  // A streamed body needs `duplex`, which the DOM lib's RequestInit does not declare yet.
  const init: RequestInit & { duplex: 'half' } = {
    method: request.method,
    headers: request.headers,
    body: hasBody ? request.body : null,
    duplex: 'half',
    signal: request.signal,
  }

  return new Request(url, init)
}
