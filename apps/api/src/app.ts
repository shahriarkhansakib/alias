import { Scalar } from '@scalar/hono-api-reference';
import { HTTPException } from 'hono/http-exception';
import type { AppContainer } from './composition/container.js';
import { registerHealthRoute } from './health.js';
import {
  createAuthRouter,
  createCsrfOriginMiddleware,
  createRequireAuthMiddleware,
} from './modules/authn/index.js';
import {
  createAccessContextRouter,
  createRequireCustomerAccessMiddleware,
  createRequirePlatformPermissionMiddleware,
} from './modules/authz/index.js';
import { createPlatformAdminRouter } from './modules/platform-admin/index.js';
import { AppError } from './shared/errors.js';
import { createOpenAPIApp } from './shared/http/openapi.js';
import { parseClientRequestId } from './shared/http/request-id.js';
import { requestLogFields } from './shared/http/request-log.js';
import { generateId } from './shared/id.js';

/**
 * Builds the HTTP app from a container: middleware, routes, OpenAPI docs and error handling.
 * Constructs no repositories, use cases or adapters; those come from `createContainer`.
 */
export function createApiApp(container: AppContainer) {
  const { env, logger, database, authn, authz, platformAdmin } = container;
  const app = createOpenAPIApp();

  app.use('*', async (c, next) => {
    // Always our own id: it reaches the response header, error envelopes and audit rows, so a
    // caller must never choose it (#24). The caller's own id is only logged, and deliberately not
    // put in the context, so no route or audit row can pick it up.
    const requestId = generateId();
    const clientRequestId = parseClientRequestId(c.req.header('x-request-id'));

    c.set('requestId', requestId);
    c.header('x-request-id', requestId);

    const startedAt = Date.now();
    try {
      await next();
    } finally {
      logger.info(
        requestLogFields({
          requestId,
          clientRequestId,
          method: c.req.method,
          path: c.req.path,
          status: c.res.status,
          durationMs: Date.now() - startedAt,
        }),
        'HTTP request completed',
      );
    }
  });

  // After request id and logging, so a CSRF rejection keeps its requestId and is logged.
  app.use('/api/v1/*', createCsrfOriginMiddleware(env.trustedOrigins));

  registerHealthRoute(app, {
    ping: () => database.ping(),
    logger,
    databaseUrl: env.databaseUrl,
  });

  const requireAuth = createRequireAuthMiddleware(authn.sessionResolver);
  const requireCustomerAccess = createRequireCustomerAccessMiddleware(authz.authorizationEngine);

  const authRouter = createAuthRouter({
    handleAuthRequest: authn.handleAuthRequest,
    requireAuth,
  });

  const accessContextRouter = createAccessContextRouter({
    requireAuth,
    requireCustomerAccess,
    authzEngine: authz.authorizationEngine,
  });

  const platformAdminRouter = createPlatformAdminRouter({
    requireAuth,
    requirePlatformPermission: (permission) =>
      createRequirePlatformPermissionMiddleware(authz.authorizationEngine, permission),
    getPlatformStatus: platformAdmin.getPlatformStatus,
    listPlatformAdmins: platformAdmin.listPlatformAdmins,
    provisionPlatformAdmin: platformAdmin.provisionPlatformAdmin,
    updatePlatformSecuritySettings: platformAdmin.updatePlatformSecuritySettings,
  });

  app.route('/', authRouter);
  app.route('/', accessContextRouter);
  app.route('/', platformAdminRouter);

  app.doc31('/api/openapi.json', {
    openapi: '3.1.0',
    info: {
      title: 'Alias API',
      version: '0.1.0',
      description: 'Alias modular monolith REST & OpenAPI specification.',
    },
  });

  app.get(
    '/api/docs',
    Scalar({
      url: '/api/openapi.json',
      pageTitle: 'Alias API Reference',
    }),
  );

  app.notFound((c) => {
    const requestId = c.get('requestId') ?? generateId();
    return c.json(
      {
        error: {
          code: 'NOT_FOUND' as const,
          message: `Route not found: ${c.req.method} ${c.req.path}`,
          requestId,
        },
      },
      404,
    );
  });

  app.onError((error, c) => {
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
      const status = error.status;
      const code =
        status === 400
          ? 'VALIDATION_ERROR'
          : status === 401
            ? 'UNAUTHORIZED'
            : status === 403
              ? 'FORBIDDEN'
              : status === 404
                ? 'NOT_FOUND'
                : status === 409
                  ? 'CONFLICT'
                  : status === 429
                    ? 'RATE_LIMITED'
                    : 'INTERNAL_ERROR';
      return c.json(
        {
          error: {
            code,
            message: error.message || 'HTTP request failed',
            requestId,
          },
        },
        status,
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
  });

  return { app };
}
