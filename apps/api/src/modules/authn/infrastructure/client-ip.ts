import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Logger } from '../../../shared/logger.js';

/**
 * The header Better Auth reads the client IP from (`advanced.ipAddress.ipAddressHeaders`). The
 * web proxy sends it; the guard from `createClientIpGuard` always rewrites it
 * (`withResolvedClientIp`), so Better Auth only ever sees a value we resolved.
 */
export const CLIENT_IP_HEADER = 'x-alias-client-ip';
/** Proves a request comes from our web proxy (`API_PROXY_SECRET`). Never reaches Better Auth. */
export const PROXY_SECRET_HEADER = 'x-alias-proxy-secret';
/** Set by Railway's edge on every request through a public domain; a caller cannot choose it. */
export const REAL_IP_HEADER = 'x-real-ip';

/** Removed from every auth request before Better Auth sees it. */
const STRIPPED_HEADERS = [
  CLIENT_IP_HEADER,
  PROXY_SECRET_HEADER,
  REAL_IP_HEADER,
  'x-forwarded-for',
] as const;

/** At most one warning of each kind per process per interval, so a caller cannot flood the log. */
export const CLIENT_IP_WARN_INTERVAL_MS = 60_000;

/** `proxy`: from our web proxy; `real-ip`: from Railway's `x-real-ip`; `none`: no usable IP. */
export type ClientIpSource = 'proxy' | 'real-ip' | 'none';
/** `valid`: the proxy secret matched; `absent`: no secret header; `mismatch`: a wrong one. */
export type ProxySecretCheck = 'valid' | 'absent' | 'mismatch';

export interface ClientIpResolution {
  ip: string | null;
  source: ClientIpSource;
  secret: ProxySecretCheck;
}

// The same check Better Auth's `isValidIP` makes (`@better-auth/core/dist/utils/ip.mjs`), so every
// IP we hand over is one it accepts. Rejects lists, ports and IPv6 zone ids (`fe80::1%eth0`).
const ipSchema = z.union([z.ipv4(), z.ipv6()]);

/** One valid IPv4 or IPv6 address (surrounding whitespace trimmed), else null. */
export function parseSingleIp(value: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return ipSchema.safeParse(trimmed).success ? trimmed : null;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Decides which IP a request's rate-limit bucket keys on:
 *
 * - The proxy secret matches: only `x-alias-client-ip` counts. Without a usable one there is no
 *   IP: `x-real-ip` is then Vercel's egress, shared by every visitor.
 * - No secret header, or a wrong one: `x-alias-client-ip` is ignored and Railway's `x-real-ip`
 *   is used. A wrong secret must not yield "no IP": production would then put the caller in the
 *   one shared bucket, which anyone could fill to lock everyone out.
 *
 * The secrets are compared as SHA-256 digests with `timingSafeEqual`: constant time, and the
 * length does not leak either. With no secret configured, every secret header is a mismatch.
 */
export function resolveClientIp(
  headers: Headers,
  proxySecret: string | undefined,
): ClientIpResolution {
  const sent = headers.get(PROXY_SECRET_HEADER);
  let secret: ProxySecretCheck = 'absent';
  if (sent !== null) {
    secret =
      proxySecret !== undefined && timingSafeEqual(sha256(sent), sha256(proxySecret))
        ? 'valid'
        : 'mismatch';
  }

  if (secret === 'valid') {
    const ip = parseSingleIp(headers.get(CLIENT_IP_HEADER));
    return { ip, source: ip ? 'proxy' : 'none', secret };
  }
  const ip = parseSingleIp(headers.get(REAL_IP_HEADER));
  return { ip, source: ip ? 'real-ip' : 'none', secret };
}

/** A copy of `request` whose only IP header is `x-alias-client-ip: <ip>`, or none at all. */
export function withResolvedClientIp(request: Request, ip: string | null): Request {
  const headers = new Headers(request.headers);
  for (const name of STRIPPED_HEADERS) headers.delete(name);
  if (ip) headers.set(CLIENT_IP_HEADER, ip);
  return new Request(request, { headers });
}

export interface ClientIpGuardOptions {
  /** `API_PROXY_SECRET`; optional outside production. */
  proxySecret: string | undefined;
  logger: Logger;
  /** Milliseconds since the epoch; injectable for the warning throttle's tests. */
  now?: () => number;
}

/**
 * Builds the step that runs before Better Auth on every `/api/auth/*` request: resolve the
 * client IP, log it at `debug` (an IP is personal data: never at `info` or above), warn on a
 * secret mismatch or a proxied request without a usable IP (throttled, never the secret or an
 * IP), and return the rewritten request.
 */
export function createClientIpGuard(options: ClientIpGuardOptions) {
  const now = options.now ?? Date.now;
  const lastWarnedAt = new Map<string, number>();

  function warnThrottled(kind: string, fields: Record<string, unknown>, message: string): void {
    const at = now();
    const last = lastWarnedAt.get(kind);
    if (last !== undefined && at - last < CLIENT_IP_WARN_INTERVAL_MS) return;
    lastWarnedAt.set(kind, at);
    options.logger.warn(fields, message);
  }

  return function prepareAuthRequest(request: Request, requestId: string | null): Request {
    const resolution = resolveClientIp(request.headers, options.proxySecret);
    options.logger.debug(
      { requestId, source: resolution.source, clientIp: resolution.ip },
      'Auth request client IP resolved',
    );
    if (resolution.secret === 'mismatch') {
      warnThrottled(
        'mismatch',
        { requestId },
        `${PROXY_SECRET_HEADER} does not match API_PROXY_SECRET; using ${REAL_IP_HEADER} instead. Check that the web app and the API have the same API_PROXY_SECRET.`,
      );
    } else if (resolution.secret === 'valid' && resolution.ip === null) {
      warnThrottled(
        'proxied-without-ip',
        { requestId },
        `Proxied auth request without a usable ${CLIENT_IP_HEADER}; rate limits cannot key on the client`,
      );
    }
    return withResolvedClientIp(request, resolution.ip);
  };
}
