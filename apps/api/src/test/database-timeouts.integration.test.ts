import { randomUUID } from 'node:crypto';
import { ApiErrorEnvelopeSchema } from '@alias/contracts';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../app.js';
import { type AppContainer, createContainer } from '../composition/container.js';
import { createDatabase, type DatabaseOptions } from '../db/client.js';
import {
  DATABASE_UNAVAILABLE_MESSAGES,
  isDatabaseUnavailableError,
} from '../db/connection-error.js';
import { resetLocalDatabase } from '../db/reset-schema.js';
import { user } from '../db/schema.js';
import { loadEnv } from '../shared/env.js';
import { createErrorHandler, SERVICE_UNAVAILABLE_MESSAGE } from '../shared/http/error-handler.js';
import type { AppEnv } from '../shared/http/types.js';
import type { MailerPort } from '../shared/ports.js';
import { type BlackHoleProxy, startBlackHoleProxy } from './black-hole-proxy.js';
import { openTestDatabase, type TestDatabase } from './database.js';

const WEB_ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Str0ng-Passw0rd!';

/** Short bounds so the suite runs in seconds; the order matches production (query > statement). */
const STATEMENT_MS = 400;
const QUERY_MS = 600;
const CONNECT_MS = 500;
const SHORT: DatabaseOptions = {
  statementTimeoutMs: STATEMENT_MS,
  queryTimeoutMs: QUERY_MS,
  connectionTimeoutMs: CONNECT_MS,
};

type Database = ReturnType<typeof createDatabase>;

/**
 * #25: a query on an open connection to a host that stops answering fails within its bound and
 * frees its pool slot; pool, connect and query timeouts answer 503 with the error envelope.
 */
describe('database timeouts', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    BETTER_AUTH_URL: WEB_ORIGIN,
    WEB_ORIGIN,
    TRUSTED_ORIGINS: WEB_ORIGIN,
    AUTH_RATE_LIMIT_ENABLED: 'false',
    LOG_LEVEL: 'silent',
  });
  const mailer: MailerPort = { async sendEmail() {} };

  let raw: TestDatabase;
  const opened: Database[] = [];
  const proxies: BlackHoleProxy[] = [];
  const containers: AppContainer[] = [];

  function open(options: DatabaseOptions = SHORT, url = env.databaseUrl): Database {
    const database = createDatabase(url, options);
    opened.push(database);
    return database;
  }

  async function proxy(): Promise<BlackHoleProxy> {
    const started = await startBlackHoleProxy(env.databaseUrl);
    proxies.push(started);
    return started;
  }

  /** A tiny app with the real error handler, for routes the API does not have (pg_sleep). */
  function appWith(handler: () => Promise<unknown>) {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('requestId', randomUUID());
      await next();
    });
    app.get('/work', async (c) => {
      await handler();
      return c.json({ ok: true });
    });
    app.onError(createErrorHandler({ logger, databaseUrl: env.databaseUrl }));
    return { app, logger };
  }

  async function expect503(res: Response) {
    expect(res.status).toBe(503);
    const body = ApiErrorEnvelopeSchema.parse(await res.json());
    expect(body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(body.error.message).toBe(SERVICE_UNAVAILABLE_MESSAGE);
    expect(body.error.requestId).toEqual(expect.any(String));
  }

  async function timed<T>(
    fn: () => Promise<T>,
  ): Promise<{ ms: number; result: PromiseSettledResult<T> }> {
    const startedAt = Date.now();
    const [result] = await Promise.allSettled([fn()]);
    return { ms: Date.now() - startedAt, result: result as PromiseSettledResult<T> };
  }

  function reason(result: PromiseSettledResult<unknown>): unknown {
    if (result.status !== 'rejected') throw new Error('Expected a rejection');
    return result.reason;
  }

  /** Waits until the pool has dropped every client (removal is asynchronous). */
  async function untilEmpty(database: Database) {
    await vi.waitFor(() => expect(database.pool.totalCount).toBe(0), { timeout: 2_000 });
  }

  beforeAll(async () => {
    await resetLocalDatabase(env.databaseUrl);
    raw = openTestDatabase(env);
  });

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((database) => database.close().catch(() => {})));
    await Promise.all(containers.splice(0).map((container) => container.close().catch(() => {})));
    await Promise.all(proxies.splice(0).map((started) => started.close()));
  });

  afterAll(async () => {
    await raw?.close();
  });

  describe('happy paths', () => {
    it('runs a normal query under the production bounds, which Postgres has applied', async () => {
      const database = open({});

      const result = await database.pool.query<{ statement_timeout: string }>(
        'SHOW statement_timeout',
      );

      expect(result.rows[0]?.statement_timeout).toBe('10s');
    });

    it('answers a normal request through the error handler unchanged', async () => {
      const database = open();
      const { app } = appWith(() => database.db.execute(sql`SELECT 1`));

      const res = await app.request('/work');

      expect(res.status).toBe(200);
    });
  });

  describe('edge cases', () => {
    it('lets a query that runs just under the statement bound succeed', async () => {
      const database = open();

      await expect(
        database.pool.query(`SELECT pg_sleep(${(STATEMENT_MS - 150) / 1000})`),
      ).resolves.toBeDefined();
    });

    it("never cuts off a script with queryTimeouts 'none', however long it runs", async () => {
      const database = open({ queryTimeouts: 'none' });

      const shown = await database.pool.query<{ statement_timeout: string }>(
        'SHOW statement_timeout',
      );
      expect(shown.rows[0]?.statement_timeout).toBe('0');
      // Three times the request bound: a long migration stand-in.
      await expect(
        database.pool.query(`SELECT pg_sleep(${(QUERY_MS * 3) / 1000})`),
      ).resolves.toBeDefined();
    });

    it('frees the slot after a client-side timeout, and the next query opens a new connection', async () => {
      const blackHole = await proxy();
      const database = open(SHORT, blackHole.url);
      await database.pool.query('SELECT 1');

      blackHole.blackHole();
      await expect(database.pool.query('SELECT 1')).rejects.toThrow(
        DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout,
      );
      await untilEmpty(database);

      blackHole.restore();
      await expect(database.pool.query('SELECT 1')).resolves.toBeDefined();
    });
  });

  describe('error cases', () => {
    it('cancels a query past the statement bound on the server (57014) and keeps the connection', async () => {
      const database = open();

      await expect(
        database.pool.query(`SELECT pg_sleep(${(STATEMENT_MS * 2) / 1000})`),
      ).rejects.toMatchObject({ code: '57014' });
      await expect(database.pool.query('SELECT 1')).resolves.toBeDefined();
    });

    it('answers 503 with the envelope for a query past the statement bound', async () => {
      const database = open();
      const { app, logger } = appWith(() =>
        database.db.execute(sql.raw(`SELECT pg_sleep(${(STATEMENT_MS * 2) / 1000})`)),
      );

      await expect503(await app.request('/work'));
      // A statement timeout on a reachable server is a slow query: logged at error for alerting.
      expect(logger.error).toHaveBeenCalledOnce();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('fails a query on a warm connection to a black-holed host within the client bound', async () => {
      const blackHole = await proxy();
      const database = open(SHORT, blackHole.url);
      await database.pool.query('SELECT 1');
      expect(database.pool.totalCount).toBe(1);

      blackHole.blackHole();
      const { ms, result } = await timed(() => database.pool.query('SELECT 1'));

      expect(reason(result)).toMatchObject({
        message: DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout,
      });
      expect(ms).toBeGreaterThanOrEqual(QUERY_MS - 50);
      // Generous upper bound for a loaded CI runner: well under a second bound.
      expect(ms).toBeLessThan(QUERY_MS * 2);
      await untilEmpty(database);
    });

    it('fails a Drizzle transaction whose begin times out, frees its slot, and never crashes', async () => {
      const blackHole = await proxy();
      const database = open(SHORT, blackHole.url);
      // Warm the pool: the transaction below reuses this open socket through pool.connect().
      await database.unitOfWork.runInTransaction((tx) =>
        (tx as unknown as Database['db']).execute(sql`SELECT 1`),
      );

      blackHole.blackHole();
      const { ms, result } = await timed(() =>
        database.unitOfWork.runInTransaction((tx) =>
          (tx as unknown as Database['db']).execute(sql`SELECT 1`),
        ),
      );

      // Drizzle runs `begin` outside its try/finally: it throws the (wrapped) timeout and never
      // releases the client. The client releases itself, so the slot is still freed.
      expect(isDatabaseUnavailableError(reason(result))).toBe(true);
      expect(ms).toBeLessThan(QUERY_MS * 2);
      await untilEmpty(database);
    });

    it('fails a Drizzle transaction whose query times out after begin: the rollback fails at once, the slot is freed', async () => {
      const blackHole = await proxy();
      const database = open(SHORT, blackHole.url);
      await database.db.execute(sql`SELECT 1`);

      const { ms, result } = await timed(() =>
        database.unitOfWork.runInTransaction(async (tx) => {
          // `begin` has succeeded; the host stops answering mid-transaction.
          blackHole.blackHole();
          return (tx as unknown as Database['db']).execute(sql`SELECT 1`);
        }),
      );

      // Drizzle's catch ran `rollback` on the closed client, and its error is what left
      // transaction(), not the timeout. It must still count as unavailable.
      const error = reason(result) as Error;
      expect(error.message).not.toContain(DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout);
      expect([
        DATABASE_UNAVAILABLE_MESSAGES.notQueryableClosed,
        DATABASE_UNAVAILABLE_MESSAGES.notQueryableAfterError,
        DATABASE_UNAVAILABLE_MESSAGES.terminated,
        DATABASE_UNAVAILABLE_MESSAGES.terminatedUnexpectedly,
      ]).toContain((error.cause instanceof Error ? error.cause : error).message);
      expect(isDatabaseUnavailableError(error)).toBe(true);
      // One bound, not two: the rollback does not wait behind the stuck query.
      expect(ms).toBeLessThan(QUERY_MS * 2);
      await untilEmpty(database);
    });

    it('answers 503 for a route whose transaction times out after begin (the rollback path)', async () => {
      const blackHole = await proxy();
      const database = open(SHORT, blackHole.url);
      await database.db.execute(sql`SELECT 1`);
      const { app } = appWith(() =>
        database.unitOfWork.runInTransaction(async (tx) => {
          blackHole.blackHole();
          return (tx as unknown as Database['db']).execute(sql`SELECT 1`);
        }),
      );

      await expect503(await app.request('/work'));
    });

    it('answers 503 for a route whose use case runs in a transaction on a black-holed host', async () => {
      const blackHole = await proxy();
      const database = open(SHORT, blackHole.url);
      const work = () =>
        database.unitOfWork.runInTransaction((tx) =>
          (tx as unknown as Database['db']).execute(sql`SELECT 1`),
        );
      await work();
      const { app } = appWith(work);

      blackHole.blackHole();

      await expect503(await app.request('/work'));
    });

    it('answers 503 after the slot wait when every pool slot is held', async () => {
      const database = open({ ...SHORT, max: 1 });
      const held = await database.pool.connect();
      const { app } = appWith(() => database.db.execute(sql`SELECT 1`));

      try {
        const startedAt = Date.now();
        await expect503(await app.request('/work'));
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(CONNECT_MS - 50);
      } finally {
        held.release();
      }
    });

    it('answers 503 when a new connection is not up in time', async () => {
      const blackHole = await proxy();
      blackHole.blackHole();
      const database = open(SHORT, blackHole.url);
      const { app } = appWith(() => database.db.execute(sql`SELECT 1`));

      await expect503(await app.request('/work'));
    });

    it('answers 503 from requireAuth (a real session check) when the host stops answering', async () => {
      const blackHole = await proxy();
      const container = createContainer(
        { ...env, databaseUrl: blackHole.url },
        { mailer, database: SHORT },
      );
      containers.push(container);
      const { app } = createApiApp(container);

      const email = `timeouts-${randomUUID()}@example.com`;
      const signUp = await app.request('/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
        body: JSON.stringify({ name: 'Timeout User', email, password: PASSWORD }),
      });
      expect(signUp.status).toBe(200);
      await raw.db.update(user).set({ emailVerified: true }).where(eq(user.email, email));
      const signIn = await app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
        body: JSON.stringify({ email, password: PASSWORD }),
      });
      expect(signIn.status).toBe(200);
      const cookie = signIn.headers
        .getSetCookie()
        .map((line) => line.split(';')[0])
        .join('; ');
      const me = () => app.request('/api/v1/me', { headers: { cookie, origin: WEB_ORIGIN } });
      expect((await me()).status).toBe(200);

      blackHole.blackHole();

      await expect503(await me());
    });
  });
});
