import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase, DATABASE_CONNECTION_TIMEOUT_MS } from './client.js';

/** Nothing listens on port 1, so connecting fails fast with ECONNREFUSED. */
const UNREACHABLE_DATABASE_URL = 'postgresql://alias:alias@127.0.0.1:1/alias';

const opened: Array<ReturnType<typeof createDatabase>> = [];
function open(url = UNREACHABLE_DATABASE_URL) {
  const database = createDatabase(url);
  opened.push(database);
  return database;
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((database) => database.close()));
});

describe('createDatabase', () => {
  describe('happy paths', () => {
    it('builds the pool with a 5 s connection timeout, so connecting never waits forever', () => {
      const { pool } = open();

      expect(DATABASE_CONNECTION_TIMEOUT_MS).toBe(5_000);
      expect(pool.options.connectionTimeoutMillis).toBe(DATABASE_CONNECTION_TIMEOUT_MS);
    });
  });

  describe('edge cases', () => {
    it('opens no connection on construction', () => {
      const { pool } = open();

      expect(pool.totalCount).toBe(0);
    });
  });

  describe('error cases', () => {
    it('rejects ping() when the database refuses connections', async () => {
      const database = open();

      await expect(database.ping()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    });
  });
});
