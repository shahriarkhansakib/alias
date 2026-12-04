// Imports only types: authn and authz infrastructure import this file, and db/schema.ts imports
// their schemas, so importing db/client.ts or db/schema.ts here would close an import cycle.
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { TransactionContext } from '../shared/unit-of-work.js';

export type Executor = NodePgDatabase<Record<string, unknown>>;

/** The transaction when one is given, else the database: repositories run inside a UnitOfWork. */
export function resolveExecutor(db: Executor, tx?: TransactionContext): Executor {
  return (tx as unknown as Executor | undefined) ?? db;
}
