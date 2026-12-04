import type { MiddlewareHandler } from 'hono';
import { ForbiddenError } from '../../../shared/errors.js';
import type { AppEnv } from '../../../shared/http/types.js';

/** Methods that must not change state; every other method is checked. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function parseOrigin(value: string): string | null {
  if (value === '' || value === 'null') {
    return null;
  }
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function csrfError(message: string): ForbiddenError {
  return new ForbiddenError(message, 'CSRF_ORIGIN_INVALID');
}

/**
 * Protects cookie-authenticated, state-changing requests against CSRF with Fetch Metadata
 * (`Sec-Fetch-Site`) and Origin / Referer checks. Mounted on `/api/v1/*` in `app.ts`; the policy
 * and the assumptions it rests on are in `modules/authn/AGENTS.md` ("CSRF").
 *
 * @param trustedOrigins normalised `scheme://host[:port]` origins (`env.trustedOrigins`, which
 *   `loadEnv` validates). They are matched exactly; wildcards are not supported.
 */
export function createCsrfOriginMiddleware(
  trustedOrigins: readonly string[],
): MiddlewareHandler<AppEnv> {
  const allowedOrigins = new Set(trustedOrigins);

  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method.toUpperCase())) {
      await next();
      return;
    }

    const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      throw csrfError('Cross-site state-changing requests are not allowed');
    }

    const originHeader = c.req.header('origin');
    if (originHeader !== undefined) {
      const origin = parseOrigin(originHeader.trim());
      if (origin === null || !allowedOrigins.has(origin)) {
        throw csrfError('Untrusted request origin');
      }
      await next();
      return;
    }

    const refererHeader = c.req.header('referer');
    if (refererHeader !== undefined) {
      const refererOrigin = parseOrigin(refererHeader.trim());
      if (refererOrigin === null || !allowedOrigins.has(refererOrigin)) {
        throw csrfError('Untrusted request referer');
      }
      await next();
      return;
    }

    if (c.req.header('cookie')?.trim()) {
      throw csrfError('Missing Origin or Referer header for cookie-authenticated request');
    }

    await next();
  };
}
