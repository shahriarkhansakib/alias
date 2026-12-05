import type { ErrorHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { describeDatabaseError, findDatabaseUnavailableError } from '../../db/connection-error.js';
import { AppError } from '../errors.js';
import { generateId } from '../id.js';
import type { Logger } from '../logger.js';
import type { AppEnv } from './types.js';

/** Postgres query_canceled: `statement_timeout` fired. */
const STATEMENT_TIMEOUT_CODE = '57014';

export const SERVICE_UNAVAILABLE_MESSAGE = 'Service temporarily unavailable, retry later';

export interface ErrorHandlerDependencies {
  logger: Pick<Logger, 'warn' | 'error'>;
  /** Only to name the host in the warn log; the URL itself is never logged. */
  databaseUrl?: string;
}

function httpExceptionCode(status: number) {
  switch (status) {
    case 400:
      return 'VALIDATION_ERROR' as const;
    case 401:
      return 'UNAUTHORIZED' as const;
    case 403:
      return 'FORBIDDEN' as const;
    case 404:
      return 'NOT_FOUND' as const;
    case 409:
      return 'CONFLICT' as const;
    case 429:
      return 'RATE_LIMITED' as const;
    default:
      return 'INTERNAL_ERROR' as const;
  }
}

/**
 * The app's `onError`: every thrown error becomes the shared error envelope with a `requestId`.
 * - `AppError`: its own code and status.
 * - `HTTPException`: its status, with a code derived from it.
 * - A database that is temporarily unavailable (pool or query timeout, lost connection; see
 *   `findDatabaseUnavailableError`): 503 `SERVICE_UNAVAILABLE`, logged at `warn` (a statement
 *   timeout at `error`) with the driver's error only.
 * - Anything else: 500 `INTERNAL_ERROR` without a stack trace, logged at `error`.
 */
export function createErrorHandler(deps: ErrorHandlerDependencies): ErrorHandler<AppEnv> {
  const { logger } = deps;

  return (error, c) => {
    const requestId = c.get('requestId') ?? generateId();

    if (error instanceof AppError) {
      if (error.statusCode >= 500) {
        logger.error({ err: error, requestId }, error.message);
      }
      return c.json(
        {
          error: {
            code: error.code,
            message: error.message,
            ...(error.details ? { details: error.details } : {}),
            requestId,
          },
        },
        error.statusCode as 400 | 401 | 403 | 404 | 409 | 429 | 500,
      );
    }

    if (error instanceof HTTPException) {
      return c.json(
        {
          error: {
            code: httpExceptionCode(error.status),
            message: error.message || 'HTTP request failed',
            requestId,
          },
        },
        error.status,
      );
    }

    const unavailable = findDatabaseUnavailableError(error);
    if (unavailable) {
      // Only the driver's own code and message: a wrapper such as Drizzle's `Failed query: …
      // params: …` carries query parameters (session tokens, emails), which pino cannot redact
      // inside a string. A statement timeout (57014) on a reachable server is a slow query, so it
      // is logged at `error` for alerting; outages are `warn`.
      const level = unavailable.code === STATEMENT_TIMEOUT_CODE ? 'error' : 'warn';
      logger[level](
        {
          requestId,
          code: unavailable.code,
          reason: describeDatabaseError(unavailable, deps.databaseUrl, { hint: false }),
        },
        'Database unavailable',
      );
      return c.json(
        {
          error: {
            code: 'SERVICE_UNAVAILABLE' as const,
            message: SERVICE_UNAVAILABLE_MESSAGE,
            requestId,
          },
        },
        503,
      );
    }

    logger.error({ err: error, requestId }, 'Unhandled server error');
    return c.json(
      {
        error: {
          code: 'INTERNAL_ERROR' as const,
          message: 'Internal server error',
          requestId,
        },
      },
      500,
    );
  };
}
