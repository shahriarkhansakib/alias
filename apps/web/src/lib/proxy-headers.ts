import { isIP } from 'node:net';

/**
 * Request headers the `/api/*` proxy passes to the API as they are. `x-forwarded-for` is not one:
 * the API never reads it. The client IP travels in `x-alias-client-ip`, which the proxy sets
 * itself (see `buildUpstreamHeaders`).
 */
export const ALLOWED_FORWARD_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'cookie',
  'origin',
  'referer',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'user-agent',
  'x-request-id',
  'x-forwarded-host',
  'x-forwarded-proto',
] as const;

/** The visitor's IP, for the API's rate limits. The API trusts it only with the secret below. */
export const CLIENT_IP_HEADER = 'x-alias-client-ip';
/** `API_PROXY_SECRET`: proves to the API that a request comes from this proxy. */
export const PROXY_SECRET_HEADER = 'x-alias-proxy-secret';
/** The API's own minimum (`apps/api/src/shared/env.ts`). */
export const MIN_PROXY_SECRET_LENGTH = 32;

export type UpstreamHeaders =
  | { ok: true; headers: Headers; clientIpMissing: boolean }
  | { ok: false; reason: 'proxy-secret-missing' };

/** One IPv4 or IPv6 address, without an IPv6 zone id (`%eth0`, which the API rejects); else null. */
export function parseSingleIp(value: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.includes('%')) return null;
  return isIP(trimmed) === 0 ? null : trimmed;
}

/**
 * The visitor's IP from Vercel's request headers. Vercel overwrites `x-real-ip` and
 * `x-forwarded-for` with the client IP and drops values the caller sent ("Request headers" in
 * Vercel's docs), so here they are trustworthy. Off Vercel they are not: see the web `AGENTS.md`.
 */
export function clientIpFrom(incoming: Headers): string | null {
  return parseSingleIp(incoming.get('x-real-ip')) ?? parseSingleIp(incoming.get('x-forwarded-for'));
}

/**
 * The headers for the upstream API request: the allow-listed ones, plus, when `API_PROXY_SECRET`
 * is set, the secret and the visitor's IP. Caller-sent `x-alias-*` headers never pass through.
 *
 * - Production without a usable secret: not ok; the proxy answers 500 instead of sending requests
 *   whose rate limits would all share Vercel's IP.
 * - Development without one: no `x-alias-*` headers, so the API keeps its local fallback.
 * - With a secret but no client IP in Vercel's headers: the request still goes, without
 *   `x-alias-client-ip` (`clientIpMissing`). That would be Vercel's fault, not ours, so it is
 *   logged, not refused.
 */
export function buildUpstreamHeaders(
  incoming: Headers,
  options: { proxySecret: string | undefined; production: boolean },
): UpstreamHeaders {
  const secret = options.proxySecret?.trim();
  const hasSecret = secret !== undefined && secret.length >= MIN_PROXY_SECRET_LENGTH;
  if (options.production && !hasSecret) {
    return { ok: false, reason: 'proxy-secret-missing' };
  }

  const headers = new Headers();
  for (const name of ALLOWED_FORWARD_HEADERS) {
    const value = incoming.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (!hasSecret) {
    return { ok: true, headers, clientIpMissing: false };
  }

  headers.set(PROXY_SECRET_HEADER, secret);
  const clientIp = clientIpFrom(incoming);
  if (clientIp) headers.set(CLIENT_IP_HEADER, clientIp);
  return { ok: true, headers, clientIpMissing: clientIp === null };
}
