import { HealthOkResponseSchema, HealthUnavailableResponseSchema } from '@alias/contracts';
import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import { databaseErrorCode, describeDatabaseError } from './db/connection-error.js';
import type { AppEnv } from './shared/http/types.js';
import type { Logger } from './shared/logger.js';

/**
 * How long `/health` waits for the database ping before answering 503. Shorter than the pool's
 * connection timeout (`DATABASE_CONNECTION_TIMEOUT_MS`), so the check answers first.
 */
export const HEALTH_PING_TIMEOUT_MS = 2_000;

const HEALTH_PING_TIMEOUT_CODE = 'HEALTH_PING_TIMEOUT';

class HealthPingTimeoutError extends Error {
  readonly code = HEALTH_PING_TIMEOUT_CODE;

  constructor(timeoutMs: number) {
    super(`Database ping did not answer within ${timeoutMs} ms`);
    this.name = 'HealthPingTimeoutError';
  }
}

export const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['System'],
  summary: 'API and PostgreSQL readiness check',
  responses: {
    200: {
      description: 'Service is healthy',
      content: { 'application/json': { schema: HealthOkResponseSchema } },
    },
    503: {
      description: `PostgreSQL refused, failed or did not answer within ${HEALTH_PING_TIMEOUT_MS} ms; retry later`,
      content: { 'application/json': { schema: HealthUnavailableResponseSchema } },
    },
  },
});

export interface HealthDependencies {
  ping(): Promise<void>;
  logger: Logger;
  /** Only to name the host in the warn log; the URL itself is never logged. */
  databaseUrl: string;
}

/**
 * Settles with the ping, or rejects with a timeout error after `timeoutMs`. A ping that rejects
 * after the timeout is still handled (`Promise.race` subscribes to it), so it is never an
 * unhandled rejection.
 */
async function pingWithin(ping: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HealthPingTimeoutError(timeoutMs)), timeoutMs);
  });
  try {
    await Promise.race([ping(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Registers `GET /health`: 200 when the database answers the ping in time, otherwise 503 with the
 * `unavailable` body. A failure is logged at `warn` and never reaches `onError`.
 */
export function registerHealthRoute(app: OpenAPIHono<AppEnv>, deps: HealthDependencies): void {
  // One ping at a time, shared by every request that arrives while it runs. A ping that outlives
  // its 2 s answer holds a pool slot until the 5 s connect timeout; without sharing, a monitor
  // polling every second on a black-holed host would tie up about half the pool with pings alone.
  let inFlight: Promise<void> | undefined;
  const sharedPing = (): Promise<void> => {
    inFlight ??= Promise.resolve()
      .then(deps.ping)
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };

  app.openapi(healthRoute, async (c) => {
    try {
      await pingWithin(sharedPing, HEALTH_PING_TIMEOUT_MS);
    } catch (error) {
      deps.logger.warn(
        {
          requestId: c.get('requestId'),
          code: databaseErrorCode(error),
          reason: describeDatabaseError(error, deps.databaseUrl, { hint: false }),
        },
        'Health check: database unavailable',
      );
      return c.json(
        {
          status: 'unavailable' as const,
          service: 'alias-api' as const,
          database: 'disconnected' as const,
          timestamp: new Date().toISOString(),
        },
        503,
      );
    }

    return c.json(
      {
        status: 'ok' as const,
        service: 'alias-api' as const,
        database: 'connected' as const,
        timestamp: new Date().toISOString(),
      },
      200,
    );
  });
}
