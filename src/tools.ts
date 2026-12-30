import { setTimeout } from 'node:timers/promises'
import type { Clock } from './types.ts'

/**
 * When sql contains multiple queries, result is an array of objects with rows property
 * This function unwraps the result into a single object with rows property
 *
 * Some drivers (postgres.js, and therefore drizzle-orm/postgres-js) instead return the rows
 * themselves as a flat array. Those elements have no `rows` property, so treat the array
 * as the row set rather than flat-mapping undefined into it. For multiple queries they return
 * one such array per query, which are flattened the same way.
*/
function unwrapSQLResult (result: { rows: any[] } | { rows: any[] }[] | any[]): { rows: any[] } {
  if (Array.isArray(result)) {
    if (result.every(i => Array.isArray(i?.rows))) return { rows: result.flatMap(i => i.rows) }
    if (result.every(i => Array.isArray(i))) return { rows: result.flat() }
    return { rows: result }
  }

  return result
}

export interface AbortablePromise<T> extends Promise<T> {
  abort: () => void
}

function delay (ms: number, error?: string): AbortablePromise<void> {
  const ac = new AbortController()

  const promise = new Promise<void>((resolve, reject) => {
    setTimeout(ms, null, { signal: ac.signal })
      .then(() => error ? reject(new Error(error)) : resolve())
      .catch(() => resolve())
  }) as AbortablePromise<void>

  promise.abort = () => {
    if (!ac.signal.aborted) {
      ac.abort()
    }
  }

  return promise
}

/**
 * Like delay(), but scheduled on the given clock so a test clock can fire it. Real-time
 * spin-waits on in-flight I/O keep using delay().
 */
function clockDelay (clock: Clock, ms: number, error?: string, abortController?: AbortController): AbortablePromise<void> {
  const ac = abortController || new AbortController()

  const promise = new Promise<void>((resolve, reject) => {
    const handle = clock.setTimeout(() => {
      ac.signal.removeEventListener('abort', onAbort)
      if (error) {
        reject(new Error(error))
      } else {
        resolve()
      }
    }, ms)

    const onAbort = () => {
      clock.clearTimeout(handle)
      resolve()
    }

    if (ac.signal.aborted) {
      onAbort()
    } else {
      ac.signal.addEventListener('abort', onAbort, { once: true })
    }
  }) as AbortablePromise<void>

  promise.abort = () => {
    if (!ac.signal.aborted) {
      ac.abort()
    }
  }

  return promise
}

async function resolveWithinSeconds<T> (clock: Clock, promise: Promise<T>, seconds: number, message?: string, abortController?: AbortController): Promise<T | void> {
  const timeout = Math.max(1, seconds) * 1000
  const reject = clockDelay(clock, timeout, message, abortController)

  let result

  try {
    result = await Promise.race([promise, reject])
  } finally {
    reject.abort()
  }

  return result
}

// a quoted name whose contents are already a legal bare identifier *and* already lower case, so
// postgres would resolve the two spellings to the same schema.
const REDUNDANTLY_QUOTED_SCHEMA_REGEX = /^"[a-z_][a-z0-9_]*"$/

const isQuoted = (schema: string) => schema.startsWith('"') && schema.endsWith('"') && schema.length > 1

/**
 * Resolves a configured schema string to the name postgres actually stores in the catalog.
 *
 * the `schema` option is interpolated verbatim into identifier positions, so a caller may quote it
 * to reach names that are not legal bare identifiers, e.g. `'"My-Schema"'`. The catalog holds the
 * *resolved* name, so any comparison against `pg_namespace.nspname` (and anything else reading a
 * name back out of postgres) needs this rather than the raw config value.
 *
 * A quoted name resolves to its contents verbatim; a bare one is folded to lower case, as postgres
 * does on the way in. So `"MySchema"` and `MySchema` are different schemas, the latter stored as
 * `myschema`.
 *
 * Do NOT use this to derive the notify channel or the advisory lock - see normalizeSchemaName.
 */
function resolveSchemaName (schema: string): string {
  return isQuoted(schema) ? schema.slice(1, -1) : schema.toLowerCase()
}

// A SQL string literal for a value that can't be a bind parameter, as in a multi-statement batch.
// The E'' form doubles backslashes as well as quotes. The literal then reads the same whether
// standard_conforming_strings is on or off. A plain '' literal with only its quotes doubled ends
// early when the setting is off and the value holds a backslash before a quote.
function sqlLiteral (value: string): string {
  return `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}

/**
 * Canonicalizes a configured schema string for the values pg-boss *derives* from it rather than
 * looks up: the notify channel name and the advisory lock key.
 *
 * Those are hashes of a string, never compared against the catalog - the channel literal is
 * generated from the same expression for both LISTEN and NOTIFY, and the advisory key is opaque to
 * postgres. So the only requirement is that every instance pointed at the same physical schema
 * agrees, which means the *sole* transform needed is collapsing quoting that carries no meaning:
 * `'"pgboss"'` and `'pgboss'` are one schema and must not end up on separate channels.
 *
 * Deliberately NOT resolveSchemaName. Folding a bare `MySchema` to `myschema` would also be
 * "correct", but it changes the channel and lock key for a name that has always been legal, so a
 * rolling upgrade would leave old and new instances failing to coordinate. Leaving bare names
 * untouched keeps the derived values byte-identical to every prior release.
 */
function normalizeSchemaName (schema: string): string {
  return REDUNDANTLY_QUOTED_SCHEMA_REGEX.test(schema) ? schema.slice(1, -1) : schema
}

// SQLSTATEs for a backend the server ended or would not start: admin_shutdown, crash_shutdown and
// cannot_connect_now. Class 08 (connection_exception) is matched by prefix.
const CONNECTION_SQLSTATES = new Set(['57P01', '57P02', '57P03'])

// Socket errors from Node, and the closed-connection codes postgres.js and Bun.SQL report.
const CONNECTION_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTCONN',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
  'ERR_POSTGRES_CONNECTION_CLOSED'
])

// node-postgres reports a socket that closed under a query with no code, only these messages.
const CONNECTION_ERROR_MESSAGE = /Connection terminated|not queryable/

// Whether an error says the connection went away, so the statement can be run again on another
// connection. Bun.SQL puts the SQLSTATE in errno and its own code in code.
function isConnectionError (err: unknown): boolean {
  if (!err || typeof err !== 'object') return false

  const { code, errno, message } = err as { code?: unknown, errno?: unknown, message?: unknown }

  for (const value of [code, errno]) {
    if (typeof value !== 'string') continue
    if (CONNECTION_SQLSTATES.has(value) || CONNECTION_ERROR_CODES.has(value)) return true
    if (/^08[0-9A-Z]{3}$/.test(value)) return true
  }

  return typeof message === 'string' && CONNECTION_ERROR_MESSAGE.test(message)
}

// The wait before a LISTEN/NOTIFY listener's next attempt to connect: 1 second, doubling to at most
// 30 seconds. `retry` counts the attempts already made, from 0.
function listenRetryDelayMs (retry: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.min(retry, 5))
}

// A version row claim that skips a locked row can skip its own deployment. The cron, bam, flow
// and reindex claims share that row. Aligned timers take it in turn. Each hold lasts one
// statement. A due claim that came back empty retries for a short window and takes the row when
// the hold clears. A holder that is still there after the window owns the pass. This claim
// gives up. The next interval tries again.
async function claimInterval<T> (
  attempt: () => Promise<T>,
  claimed: (result: T) => boolean,
  due: (result: T) => Promise<boolean> | boolean
): Promise<T> {
  let result = await attempt()

  for (let retry = 0; retry < 10 && !claimed(result) && await due(result); retry++) {
    await delay(50)
    result = await attempt()
  }

  return result
}

// For a json value bound behind `::text::jsonb`. Null stays SQL NULL.
function toJsonText (value: unknown): string | null {
  return value == null ? null : JSON.stringify(value)
}

// The JSON escapes jsonb refuses: a NUL character, and a surrogate, which JSON.stringify() escapes only
// when it has no pair. An escaped backslash is matched first, because the text after it can look like one.
const UNSTORABLE_ESCAPE = /(\\\\)|\\u(?:0000|d[89a-f][0-9a-f]{2})/g

// Replaces each NUL character and unpaired surrogate in a value with U+FFFD, which jsonb can store.
function toStorableJson (value: object): object {
  const text = JSON.stringify(value)
  const storable = text.replace(UNSTORABLE_ESCAPE, (_, backslash) => backslash ?? '\uFFFD')
  return storable === text ? value : JSON.parse(storable)
}

export {
  claimInterval,
  clockDelay,
  delay,
  isConnectionError,
  listenRetryDelayMs,
  normalizeSchemaName,
  resolveSchemaName,
  resolveWithinSeconds,
  sqlLiteral,
  toJsonText,
  toStorableJson,
  unwrapSQLResult
}
