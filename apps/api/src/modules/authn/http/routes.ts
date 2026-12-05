import { ApiErrorEnvelopeSchema, MeResponseSchema } from '@alias/contracts';
import { createRoute } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { UnauthorizedError } from '../../../shared/errors.js';
import { createOpenAPIApp } from '../../../shared/http/openapi.js';
import type { AppEnv } from '../../../shared/http/types.js';
import { getCurrentUserProfile } from '../application/get-current-user.js';

const getMeRoute = createRoute({
  method: 'get',
  path: '/api/v1/me',
  tags: ['Auth'],
  summary: 'Get authenticated user profile',
  responses: {
    200: {
      description: 'Current authenticated user',
      content: {
        'application/json': {
          schema: MeResponseSchema,
        },
      },
    },
    401: {
      description: 'Authentication required',
      content: {
        'application/json': {
          schema: ApiErrorEnvelopeSchema,
        },
      },
    },
  },
});

export function createAuthRouter(deps: {
  handleAuthRequest: (request: Request, context: { requestId: string | null }) => Promise<Response>;
  requireAuth: MiddlewareHandler<AppEnv>;
}) {
  const router = createOpenAPIApp();

  router.on(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], '/api/auth/*', async (c) => {
    const requestId = c.get('requestId') ?? null;
    const response = await deps.handleAuthRequest(c.req.raw, { requestId });
    if (!requestId) return response;
    // Better Auth's Response replaces the one the request-id middleware set its header on, and
    // its headers may be immutable (redirects), so copy them to carry `x-request-id` like every
    // other API response. Copying keeps each Set-Cookie header.
    const headers = new Headers(response.headers);
    headers.set('x-request-id', requestId);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  });

  router.use('/api/v1/me', deps.requireAuth);
  router.openapi(getMeRoute, (c) => {
    const auth = c.get('auth');
    if (!auth) {
      throw new UnauthorizedError('Authentication required');
    }
    return c.json(getCurrentUserProfile(auth), 200);
  });

  return router;
}
