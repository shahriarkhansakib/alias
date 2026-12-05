import {
  HealthOkResponseSchema,
  HealthResponseSchema,
  HealthUnavailableResponseSchema,
} from '@alias/contracts';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from './app.js';
import { type AppContainer, createContainer } from './composition/container.js';
import { HEALTH_PING_TIMEOUT_MS } from './health.js';
import { type AppEnvConfig, parseEnv } from './shared/env.js';
import { isUuidV7 } from './shared/id.js';

/** Nothing listens on port 1, so a real ping fails (refused, or the 2 s timer wins). */
const SECRET_PASSWORD = 'health-test-secret-pw';
const UNREACHABLE_DATABASE_URL = `postgresql://alias:${SECRET_PASSWORD}@127.0.0.1:1/alias`;

function testEnv(): AppEnvConfig {
  const result = parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: UNREACHABLE_DATABASE_URL,
    BETTER_AUTH_SECRET: 'a-test-secret-that-is-at-least-32-characters-long',
    LOG_LEVEL: 'silent',
  });
  if (!result.ok) throw new Error(result.message);
  return result.config;
}

interface Harness {
  app: ReturnType<typeof createApiApp>['app'];
  /** Every JSON log line at `warn` or above written so far, parsed. */
  warnings: () => Array<Record<string, unknown>>;
  /** The same lines, raw, to check nothing secret was written. */
  rawLogs: string[];
}

const containers: AppContainer[] = [];

/**
 * Builds the real app on a container whose pool points at port 1. `ping` replaces the real
 * database ping when given. The logger writes JSON lines into arrays instead of stdout.
 */
function harness(ping?: () => Promise<void>): Harness {
  const container = createContainer(testEnv());
  containers.push(container);

  const rawLogs: string[] = [];
  const logger = pino({ level: 'warn' }, { write: (line: string) => rawLogs.push(line) });
  const { app } = createApiApp({
    ...container,
    logger,
    database: { ...container.database, ...(ping ? { ping } : {}) },
  });

  return {
    app,
    rawLogs,
    warnings: () => rawLogs.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

const never = () => new Promise<void>(() => {});

/**
 * What `pg-pool` rejects with when every address refuses the connection. Built by hand rather than
 * from a real connect: on Windows a refused loopback connect can take about 1 s, close to the 2 s
 * budget, so the timer could win.
 */
function refusedConnection(): AggregateError {
  const inner = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
    code: 'ECONNREFUSED',
    address: '127.0.0.1',
    port: 1,
  });
  return Object.assign(new AggregateError([inner], ''), { code: 'ECONNREFUSED' });
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(containers.splice(0).map((container) => container.close()));
});

describe('GET /health', () => {
  describe('happy paths', () => {
    it('answers 200 with the ok body when the ping resolves', async () => {
      const { app, warnings } = harness(async () => {});

      const res = await app.request('/health');

      expect(res.status).toBe(200);
      const body = HealthOkResponseSchema.parse(await res.json());
      expect(body).toMatchObject({ status: 'ok', service: 'alias-api', database: 'connected' });
      expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
      expect(warnings()).toEqual([]);
    });
  });

  describe('edge cases', () => {
    it(`answers 503 once a ping that never settles reaches ${HEALTH_PING_TIMEOUT_MS} ms, not before`, async () => {
      vi.useFakeTimers();
      const { app, warnings } = harness(never);

      let settled = false;
      const pending = Promise.resolve(app.request('/health')).then((res) => {
        settled = true;
        return res;
      });

      await vi.advanceTimersByTimeAsync(HEALTH_PING_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const res = await pending;
      expect(res.status).toBe(503);
      HealthUnavailableResponseSchema.parse(await res.json());
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatchObject({
        level: 40,
        code: 'HEALTH_PING_TIMEOUT',
        reason: `Database ping did not answer within ${HEALTH_PING_TIMEOUT_MS} ms (HEALTH_PING_TIMEOUT)`,
      });
    });

    it('answers 200 for a ping that resolves just before the timeout, and clears the timer', async () => {
      vi.useFakeTimers();
      const { app } = harness(() => new Promise<void>((resolve) => setTimeout(resolve, 1_900)));

      const pending = app.request('/health');
      await vi.advanceTimersByTimeAsync(1_900);
      const res = await pending;

      expect(res.status).toBe(200);
      HealthOkResponseSchema.parse(await res.json());
      // The timeout timer was cleared, so nothing is left to fire and flip the answer.
      expect(vi.getTimerCount()).toBe(0);
    });

    it("sets the server's x-request-id on a 503, not the caller's, and logs that requestId", async () => {
      const { app, warnings } = harness(async () => {
        throw new Error('ping failed');
      });

      const res = await app.request('/health', {
        headers: { 'x-request-id': 'health-503-req-1' },
      });

      expect(res.status).toBe(503);
      const requestId = res.headers.get('x-request-id');
      expect(requestId && isUuidV7(requestId)).toBe(true);
      expect(warnings()[0]).toMatchObject({ requestId });
    });

    it('shares one ping between requests that arrive while it runs, and starts a new one after', async () => {
      vi.useFakeTimers();
      const ping = vi.fn(never);
      const { app } = harness(ping);

      const first = Promise.resolve(app.request('/health'));
      await vi.advanceTimersByTimeAsync(1_000);
      const second = Promise.resolve(app.request('/health'));
      await vi.advanceTimersByTimeAsync(HEALTH_PING_TIMEOUT_MS);

      // Each request still gets its own 2 s answer, but only one ping holds a pool slot.
      expect((await first).status).toBe(503);
      expect((await second).status).toBe(503);
      expect(ping).toHaveBeenCalledTimes(1);
    });

    it('starts a fresh ping once the shared one has settled', async () => {
      const ping = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(refusedConnection())
        .mockResolvedValueOnce(undefined);
      const { app } = harness(ping);

      expect((await app.request('/health')).status).toBe(503);
      expect((await app.request('/health')).status).toBe(200);
      expect(ping).toHaveBeenCalledTimes(2);
    });

    it('declares 200 and 503 for /health in the OpenAPI document, and no 500', async () => {
      const { app } = harness(async () => {});

      const res = await app.request('/api/openapi.json');
      const doc = (await res.json()) as {
        paths: Record<string, { get: { responses: Record<string, unknown> } }>;
      };

      expect(Object.keys(doc.paths['/health']?.get.responses ?? {}).sort()).toEqual(['200', '503']);
    });
  });

  describe('error cases', () => {
    it('answers 503 with the unavailable body, not the error envelope, when the database refuses connections', async () => {
      const { app, warnings } = harness(() => Promise.reject(refusedConnection()));

      const res = await app.request('/health');

      expect(res.status).toBe(503);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json).not.toHaveProperty('error');
      const body = HealthResponseSchema.parse(json);
      expect(body).toMatchObject({
        status: 'unavailable',
        service: 'alias-api',
        database: 'disconnected',
      });
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatchObject({
        level: 40,
        msg: 'Health check: database unavailable',
        code: 'ECONNREFUSED',
      });
      expect(warnings()[0]?.reason).toMatch(
        /^Cannot reach Postgres at 127\.0\.0\.1:1.*ECONNREFUSED/,
      );
    });

    it('keeps the connection string, the password and the dev hint out of the 503 and its log line', async () => {
      const { app, rawLogs } = harness();

      const res = await app.request('/health');
      const text = await res.text();

      expect(res.status).toBe(503);
      // The warn line was written, so the checks below are not vacuous.
      expect(rawLogs).toHaveLength(1);
      for (const output of [text, ...rawLogs]) {
        expect(output).not.toContain(SECRET_PASSWORD);
        expect(output).not.toContain('postgresql://');
        expect(output).not.toContain('docker compose');
      }
    });

    it('answers 503 when the ping throws a value that is not an Error', async () => {
      const { app, warnings } = harness(() => Promise.reject('plain string failure'));

      const res = await app.request('/health');

      expect(res.status).toBe(503);
      expect(warnings()[0]).toMatchObject({ reason: 'plain string failure' });
    });
  });
});
