import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Logger } from '../shared/logger.js';
import type { TransactionContext, UnitOfWork } from '../shared/unit-of-work.js';
import { DATABASE_UNAVAILABLE_MESSAGES } from './connection-error.js';
import * as schema from './schema.js';

export type AppDatabase = NodePgDatabase<typeof schema>;

/**
 * How long the pool waits to open a connection, and how long a request waits for a free pool slot,
 * before failing. `pg` waits forever by default, so an unreachable host that drops packets would
 * hang every request. See `apps/api/AGENTS.md`, "Database timeouts".
 */
export const DATABASE_CONNECTION_TIMEOUT_MS = 5_000;

/**
 * Server-side bound on one statement (`statement_timeout`, per connection). Postgres cancels the
 * statement with SQLSTATE 57014 and the connection stays usable. It also bounds lock waits.
 */
export const DATABASE_STATEMENT_TIMEOUT_MS = 10_000;

/**
 * Client-side bound on one query (`pg`'s `query_timeout`). Fires only when the server has stopped
 * answering, e.g. a host that drops packets on an open connection. Kept above the statement bound
 * so that on a reachable server the server's clean cancel always wins.
 */
export const DATABASE_QUERY_TIMEOUT_MS = 12_000;

/** The message `pg` rejects a query with when `query_timeout` fires. */
const QUERY_READ_TIMEOUT_MESSAGE = DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout;

export interface DatabaseOptions {
  /**
   * `'request'` (default): the statement and query bounds above, for the API. `'none'`: no query
   * bound, for migrations, schema resets and seeds, which may run long. The connect timeout applies
   * either way.
   */
  queryTimeouts?: 'request' | 'none';
  /** Logs (at `warn`) every client-side query timeout, and idle client failures. */
  logger?: Pick<Logger, 'warn'>;
  /** Tests only: shorter bounds and a smaller pool. */
  statementTimeoutMs?: number;
  queryTimeoutMs?: number;
  connectionTimeoutMs?: number;
  max?: number;
}

function isQueryReadTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === QUERY_READ_TIMEOUT_MESSAGE;
}

/**
 * A `pg.Client` that closes its socket when `query_timeout` fires. `pg` rejects the query but, for a
 * query already sent, keeps it as the active one on a socket that may never answer: every query
 * queued behind it (Drizzle's `rollback`) would wait, and Drizzle's `transaction()` would hand the
 * stuck client back to the pool with a plain `release()`. Closing the socket fails those queries at
 * once and marks the client not queryable, so the pool drops it however it is released.
 */
function createBoundedClientClass(logger: DatabaseOptions['logger']) {
  return class BoundedClient extends pg.Client {
    // biome-ignore lint/suspicious/noExplicitAny: wraps every overload of pg's Client#query.
    override query(...args: any[]): any {
      const wrap =
        (callback: (error: unknown, result: unknown) => void) =>
        (error: unknown, result: unknown) => {
          if (error) this.closeAfterReadTimeout(error);
          callback(error, result);
        };

      const last = args.length - 1;
      if (typeof args[last] === 'function') {
        args[last] = wrap(args[last]);
      } else if (
        typeof args[0] === 'object' &&
        args[0] !== null &&
        typeof args[0].callback === 'function' &&
        typeof args[0].submit !== 'function'
      ) {
        // A config object with its own `callback` (pg calls it instead of returning a promise).
        args[0] = { ...args[0], callback: wrap(args[0].callback) };
      }

      // biome-ignore lint/suspicious/noExplicitAny: see above.
      const result = (super.query as (...a: any[]) => any)(...args);
      // Registered before the caller's own handlers, so it runs first. The derived promise is
      // never rejected (closeAfterReadTimeout never throws); the caller still gets the original
      // rejection.
      if (result instanceof Promise) {
        result.catch((error: unknown) => this.closeAfterReadTimeout(error));
      }
      return result;
    }

    /** Never throws: it runs inside pg's timer or a promise handler, where a throw would crash. */
    private closeAfterReadTimeout(error: unknown): void {
      if (!isQueryReadTimeout(error)) return;
      logger?.warn(
        { code: 'DATABASE_QUERY_TIMEOUT' },
        'Database query timed out on the client; connection closed',
      );

      // Safety net only. The release below ends the client first (`client.end()` sets
      // `_ending`), so pg then emits no `error` for the closed socket. Should the order ever
      // change, a checked-out client may have no `error` listener (pg-pool removes its idle one;
      // `pool.connect()` callers such as Drizzle's `transaction()` add none), and an unhandled
      // `error` event would crash the process.
      this.once('error', () => {});

      // `connection.stream` is a pg internal; pg itself destroys it the same way in pipeline mode.
      // `client.unit.test.ts` and the integration tests pin this behaviour across pg upgrades.
      const { connection } = this as unknown as { connection?: { stream?: { destroy(): void } } };
      connection?.stream?.destroy();

      // Hand the client back to the pool ourselves, with the error, so the pool drops it and frees
      // the slot. Drizzle's `transaction()` runs `begin` outside its try/finally: when `begin` is
      // the query that timed out, it throws without ever calling `release()`, and the slot would
      // be lost for good (Better Auth's adapter uses `db.transaction()` too). pg-pool sets
      // `release` on a checked-out client and throws if it is called twice, so the caller's own
      // later `release()` (Drizzle's finally, pool.query's callback) becomes a no-op.
      const checkedOut = this as unknown as { release?: (error?: Error) => void };
      const release = checkedOut.release;
      if (typeof release === 'function') {
        checkedOut.release = () => {};
        try {
          release(error as Error);
        } catch {
          // Already released by its holder before the timer fired: the pool has it already.
        }
      }
    }
  };
}

export function createDatabase(databaseUrl: string, options: DatabaseOptions = {}) {
  const bounded = (options.queryTimeouts ?? 'request') === 'request';

  const pool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? DATABASE_CONNECTION_TIMEOUT_MS,
    ...(options.max !== undefined ? { max: options.max } : {}),
    ...(bounded
      ? {
          statement_timeout: options.statementTimeoutMs ?? DATABASE_STATEMENT_TIMEOUT_MS,
          query_timeout: options.queryTimeoutMs ?? DATABASE_QUERY_TIMEOUT_MS,
          Client: createBoundedClientClass(options.logger),
        }
      : {}),
  });

  // pg-pool emits `error` when an idle client fails (e.g. Postgres restarts and ends it). With no
  // listener, Node throws and the process exits. The pool has already dropped that client.
  pool.on('error', (error) => {
    options.logger?.warn(
      { code: (error as { code?: unknown }).code, reason: error.message },
      'Idle database client failed; removed from the pool',
    );
  });

  const db = drizzle(pool, { schema });

  const unitOfWork: UnitOfWork = {
    async runInTransaction<T>(fn: (tx: TransactionContext) => Promise<T>): Promise<T> {
      return db.transaction(async (tx) => {
        return fn(tx as unknown as TransactionContext);
      });
    },

    async runWithAdvisoryLock<T>(
      lockKey: bigint,
      fn: (tx: TransactionContext) => Promise<T>,
    ): Promise<T> {
      return db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockKey.toString()}::bigint)`);
        return fn(tx as unknown as TransactionContext);
      });
    },
  };

  return {
    pool,
    db: db as unknown as NodePgDatabase<Record<string, unknown>>,
    unitOfWork,
    async ping(): Promise<void> {
      await pool.query('SELECT 1');
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}
