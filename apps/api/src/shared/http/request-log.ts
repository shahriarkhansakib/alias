/**
 * Paths that carry a credential in the path itself. Each pattern keeps its fixed prefix and
 * replaces the credential segment. Add an entry whenever a new route puts a token in its path.
 *
 * - Better Auth's password reset link is `GET /api/auth/reset-password/<token>?callbackURL=…`.
 *   Anyone holding the token can set the user's password while it is valid. The body route
 *   `POST /api/auth/reset-password` has no token in the path and is not matched.
 */
const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [/^(\/api\/auth\/reset-password\/)[^/]+/];

const REDACTED_SEGMENT = '[redacted]';

/** Returns `path` with any credential segment replaced by `[redacted]`. */
export function redactSensitivePath(path: string): string {
  let redacted = path;
  for (const pattern of SENSITIVE_PATH_PATTERNS) {
    redacted = redacted.replace(pattern, `$1${REDACTED_SEGMENT}`);
  }
  return redacted;
}

export interface RequestLogInput {
  /** The server's id for this request (`generateId()`). */
  requestId: string;
  /**
   * The caller's own `x-request-id`, when it passed `parseClientRequestId`. For correlating logs
   * only; never trusted, never in `audit_logs`.
   */
  clientRequestId?: string | null;
  method: string;
  /** The request path without the query string (Hono's `c.req.path`). */
  path: string;
  status: number;
  durationMs: number;
}

/**
 * The fields of the one "HTTP request completed" line `app.ts` logs per request.
 * `clientRequestId` is present only when the caller sent a valid one.
 */
export function requestLogFields(input: RequestLogInput): RequestLogInput {
  const { clientRequestId, ...rest } = input;
  return {
    ...rest,
    ...(clientRequestId ? { clientRequestId } : {}),
    path: redactSensitivePath(input.path),
  };
}
