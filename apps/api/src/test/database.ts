import { createDatabase } from '../db/client.js';
import type { AppEnvConfig } from '../shared/env.js';

/**
 * A raw Drizzle handle for integration tests that arrange data or check rows directly. The
 * container no longer exposes `db`, so tests open their own pool; close it in `afterAll`.
 */
export function openTestDatabase(env: Pick<AppEnvConfig, 'databaseUrl'>) {
  const database = createDatabase(env.databaseUrl);
  return { db: database.db, close: database.close };
}

export type TestDatabase = ReturnType<typeof openTestDatabase>;
