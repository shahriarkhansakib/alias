import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabase,
  DATABASE_CONNECTION_TIMEOUT_MS,
  DATABASE_QUERY_TIMEOUT_MS,
  DATABASE_STATEMENT_TIMEOUT_MS,
  type DatabaseOptions,
} from './client.js';
import { DATABASE_UNAVAILABLE_MESSAGES } from './connection-error.js';

/** Nothing listens on port 1, so connecting fails fast with ECONNREFUSED. */
const UNREACHABLE_DATABASE_URL = 'postgresql://alias:alias@127.0.0.1:1/alias';

const opened: Array<ReturnType<typeof createDatabase>> = [];
function open(options?: DatabaseOptions, url = UNREACHABLE_DATABASE_URL) {
  const database = createDatabase(url, options);
  opened.push(database);
  return database;
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((database) => database.close()));
});

type PoolOptions = pg.PoolConfig & {
  statement_timeout?: number;
  query_timeout?: number;
  Client?: new (config?: pg.ClientConfig) => pg.Client;
};

function poolOptions(database: ReturnType<typeof createDatabase>): PoolOptions {
  return database.pool.options as PoolOptions;
}

/**
 * A client from the pool's own Client class, never connected, with its socket replaced by a spy.
 * A query on an unconnected client waits in pg's queue, so `query_timeout` fires on it exactly as
 * on a query to a host that stopped answering.
 */
function unconnectedClient(queryTimeoutMs: number) {
  const logger = { warn: vi.fn() };
  const database = open({ queryTimeoutMs, logger });
  const Client = poolOptions(database).Client;
  if (!Client) throw new Error('Expected the bounded Client class');
  const client = new Client({
    connectionString: UNREACHABLE_DATABASE_URL,
    query_timeout: queryTimeoutMs,
  });
  const destroy = vi.fn();
  (client as unknown as { connection: { stream: { destroy: () => void } } }).connection.stream = {
    destroy,
  } as never;
  return { client, destroy, logger };
}

describe('createDatabase', () => {
  describe('happy paths', () => {
    it('builds the pool with a 5 s connection timeout, so connecting never waits forever', () => {
      const database = open();

      expect(DATABASE_CONNECTION_TIMEOUT_MS).toBe(5_000);
      expect(poolOptions(database).connectionTimeoutMillis).toBe(DATABASE_CONNECTION_TIMEOUT_MS);
    });

    it('bounds every statement at 10 s on the server and every query at 12 s on the client', () => {
      const options = poolOptions(open());

      expect(DATABASE_STATEMENT_TIMEOUT_MS).toBe(10_000);
      expect(DATABASE_QUERY_TIMEOUT_MS).toBe(12_000);
      expect(options.statement_timeout).toBe(DATABASE_STATEMENT_TIMEOUT_MS);
      expect(options.query_timeout).toBe(DATABASE_QUERY_TIMEOUT_MS);
      expect(options.Client).toBeTypeOf('function');
    });

    it('closes the socket and logs at warn when a callback query hits the client-side bound', async () => {
      const { client, destroy, logger } = unconnectedClient(20);

      const error = await new Promise<Error>((resolve) => {
        client.query('SELECT 1', (err: Error) => resolve(err));
      });

      expect(error.message).toBe(DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout);
      expect(destroy).toHaveBeenCalledOnce();
      expect(logger.warn).toHaveBeenCalledOnce();
      expect(logger.warn).toHaveBeenCalledWith(
        { code: 'DATABASE_QUERY_TIMEOUT' },
        'Database query timed out on the client; connection closed',
      );
    });

    it('closes the socket when the callback is passed inside the query config', async () => {
      const { client, destroy } = unconnectedClient(20);

      const error = await new Promise<Error>((resolve) => {
        client.query({ text: 'SELECT 1', callback: (err: Error) => resolve(err) } as never);
      });

      expect(error.message).toBe(DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout);
      expect(destroy).toHaveBeenCalledOnce();
    });

    it('closes the socket when a promise query (as Drizzle sends) hits the client-side bound', async () => {
      const { client, destroy } = unconnectedClient(20);

      await expect(client.query({ text: 'SELECT 1' })).rejects.toThrow(
        DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout,
      );
      expect(destroy).toHaveBeenCalledOnce();
    });

    it('hands a checked-out client back to the pool with the error, once, so the slot is freed', async () => {
      const { client } = unconnectedClient(20);
      const poolRelease = vi.fn();
      (client as unknown as { release: (error?: Error) => void }).release = poolRelease;

      await expect(client.query({ text: 'SELECT 1' })).rejects.toThrow();
      // Drizzle's finally (or pool.query's callback) releasing again must not reach the pool.
      (client as unknown as { release: () => void }).release();

      expect(poolRelease).toHaveBeenCalledOnce();
      expect(poolRelease.mock.calls[0]?.[0]).toMatchObject({
        message: DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout,
      });
    });
  });

  describe('edge cases', () => {
    it('opens no connection on construction', () => {
      const { pool } = open();

      expect(pool.totalCount).toBe(0);
    });

    it("sets the query bound above the statement bound, so the server's clean cancel wins", () => {
      expect(DATABASE_QUERY_TIMEOUT_MS).toBeGreaterThan(DATABASE_STATEMENT_TIMEOUT_MS);
    });

    it("sets no query bound with queryTimeouts 'none' (scripts), but keeps the connect timeout", () => {
      const options = poolOptions(open({ queryTimeouts: 'none' }));

      expect(options.statement_timeout).toBeUndefined();
      expect(options.query_timeout).toBeUndefined();
      expect(options.Client).toBeUndefined();
      expect(options.connectionTimeoutMillis).toBe(DATABASE_CONNECTION_TIMEOUT_MS);
    });

    it('takes shorter bounds and a smaller pool for tests', () => {
      const options = poolOptions(
        open({ statementTimeoutMs: 100, queryTimeoutMs: 200, connectionTimeoutMs: 300, max: 1 }),
      );

      expect(options).toMatchObject({
        statement_timeout: 100,
        query_timeout: 200,
        connectionTimeoutMillis: 300,
        max: 1,
      });
    });

    it('logs an idle client failure at warn instead of crashing on an unhandled pool error', () => {
      const logger = { warn: vi.fn() };
      const { pool } = open({ logger });

      pool.emit('error', Object.assign(new Error('terminating connection'), { code: '57P01' }));

      expect(logger.warn).toHaveBeenCalledWith(
        { code: '57P01', reason: 'terminating connection' },
        'Idle database client failed; removed from the pool',
      );
    });
  });

  describe('error cases', () => {
    it('never throws when the holder had already released the client before the timer fired', async () => {
      const { client, destroy } = unconnectedClient(20);
      // pg-pool's release throws when called twice; this one models a client already returned.
      (client as unknown as { release: () => void }).release = () => {
        throw new Error('Release called on client which has already been released to the pool.');
      };

      await expect(client.query({ text: 'SELECT 1' })).rejects.toThrow(
        DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout,
      );
      expect(destroy).toHaveBeenCalledOnce();
    });

    it('rejects ping() when the database refuses connections', async () => {
      const database = open();

      await expect(database.ping()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    });

    it('leaves the socket open when a query fails for any other reason', async () => {
      const { client, destroy } = unconnectedClient(60_000);
      // A client that is ending rejects new queries at once with a different error.
      (client as unknown as { _ending: boolean })._ending = true;

      await expect(client.query({ text: 'SELECT 1' })).rejects.toThrow(
        DATABASE_UNAVAILABLE_MESSAGES.notQueryableClosed,
      );
      expect(destroy).not.toHaveBeenCalled();
    });
  });
});
