/** The format a caller's own `x-request-id` must have to be logged: 8–64 of `[A-Za-z0-9_-]`. */
const CLIENT_REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;

/**
 * The caller's own `x-request-id`, when it has the format above, else `null`.
 *
 * It is the caller's claim, not ours: `app.ts` logs it as `clientRequestId` on the request line
 * and nowhere else. The request's own id (`requestId`: response header, error envelope, audit
 * rows) is always `generateId()`.
 */
export function parseClientRequestId(value: string | undefined | null): string | null {
  if (!value) return null;
  return CLIENT_REQUEST_ID_PATTERN.test(value) ? value : null;
}
