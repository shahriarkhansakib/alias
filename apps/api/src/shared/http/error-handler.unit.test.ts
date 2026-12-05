import { ApiErrorEnvelopeSchema } from '@alias/contracts';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { describe, expect, it, vi } from 'vitest';
import { DATABASE_UNAVAILABLE_MESSAGES } from '../../db/connection-error.js';
import { ConflictError } from '../errors.js';
import { createErrorHandler, SERVICE_UNAVAILABLE_MESSAGE } from './error-handler.js';
import type { AppEnv } from './types.js';

const REQUEST_ID = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const DATABASE_URL = 'postgresql://alias:secret-password@db.internal:5432/alias';

function appThrowing(error: unknown) {
  const logger = { warn: vi.fn(), error: vi.fn() };
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('requestId', REQUEST_ID);
    await next();
  });
  app.get('/boom', () => {
    throw error;
  });
  app.onError(createErrorHandler({ logger, databaseUrl: DATABASE_URL }));
  return { app, logger };
}

async function call(error: unknown) {
  const { app, logger } = appThrowing(error);
  const res = await app.request('/boom');
  return { res, body: (await res.json()) as { error: Record<string, unknown> }, logger };
}

describe('createErrorHandler', () => {
  describe('happy paths', () => {
    it('answers an AppError with its own code and status', async () => {
      const { res, body, logger } = await call(new ConflictError('Already there'));

      expect(res.status).toBe(409);
      expect(body).toEqual({
        error: { code: 'CONFLICT', message: 'Already there', requestId: REQUEST_ID },
      });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('answers an HTTPException with a code derived from its status', async () => {
      const { res, body } = await call(new HTTPException(429, { message: 'Slow down' }));

      expect(res.status).toBe(429);
      expect(body.error).toMatchObject({ code: 'RATE_LIMITED', message: 'Slow down' });
    });

    it('answers a pool slot-wait timeout with 503 SERVICE_UNAVAILABLE and logs it at warn', async () => {
      const { res, body, logger } = await call(
        new Error(DATABASE_UNAVAILABLE_MESSAGES.slotWaitTimeout),
      );

      expect(res.status).toBe(503);
      expect(ApiErrorEnvelopeSchema.parse(body)).toEqual({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: SERVICE_UNAVAILABLE_MESSAGE,
          requestId: REQUEST_ID,
        },
      });
      expect(logger.warn).toHaveBeenCalledOnce();
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  describe('edge cases', () => {
    it('answers 503 for an unavailable error wrapped by Drizzle', async () => {
      const wrapped = new Error('Failed query: select 1', {
        cause: new Error(DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout),
      });
      const { res, body } = await call(wrapped);

      expect(res.status).toBe(503);
      expect(body.error.code).toBe('SERVICE_UNAVAILABLE');
    });

    it('answers 503 for a statement timeout (57014), logged at error since it is a slow query', async () => {
      const { res, logger } = await call(
        Object.assign(new Error('canceling statement due to statement timeout'), {
          code: '57014',
        }),
      );

      expect(res.status).toBe(503);
      expect(logger.error).toHaveBeenCalledOnce();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("never logs the query parameters from Drizzle's wrapper (session tokens, emails)", async () => {
      const wrapped = new Error(
        'Failed query: select * from "session" where "token" = $1\nparams: secret-session-token',
        { cause: new Error(DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout) },
      );
      const { res, logger } = await call(wrapped);

      expect(res.status).toBe(503);
      const logged = JSON.stringify(logger.warn.mock.calls);
      expect(logged).toContain(DATABASE_UNAVAILABLE_MESSAGES.queryReadTimeout);
      expect(logged).not.toContain('secret-session-token');
      expect(logged).not.toContain('Failed query');
    });

    it('never logs the connection string or its password', async () => {
      const { logger } = await call(Object.assign(new Error(''), { code: 'ECONNREFUSED' }));

      const logged = JSON.stringify(logger.warn.mock.calls);
      expect(logged).toContain('db.internal:5432');
      expect(logged).not.toContain('secret-password');
      expect(logged).not.toContain(DATABASE_URL);
    });
  });

  describe('error cases', () => {
    it('answers any other error with 500 INTERNAL_ERROR, no stack, logged at error', async () => {
      const { res, body, logger } = await call(new Error('kaboom'));

      expect(res.status).toBe(500);
      expect(body).toEqual({
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error', requestId: REQUEST_ID },
      });
      expect(logger.error).toHaveBeenCalledOnce();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('answers a query error such as a unique violation with 500, not 503', async () => {
      const { res } = await call(
        Object.assign(new Error('duplicate key value'), { code: '23505' }),
      );

      expect(res.status).toBe(500);
    });
  });
});
