import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { TransactionContext, UnitOfWork } from '../shared/unit-of-work.js';
import * as schema from './schema.js';

export type AppDatabase = NodePgDatabase<typeof schema>;

/**
 * How long the pool waits to open a connection, and how long a request waits for a free pool slot,
 * before failing. `pg` waits forever by default, so an unreachable host that drops packets would
 * hang every request. It bounds connecting only, not queries on an open connection (see
 * `apps/api/AGENTS.md`, "/health").
 */
export const DATABASE_CONNECTION_TIMEOUT_MS = 5_000;

export function createDatabase(databaseUrl: string) {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: DATABASE_CONNECTION_TIMEOUT_MS,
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
