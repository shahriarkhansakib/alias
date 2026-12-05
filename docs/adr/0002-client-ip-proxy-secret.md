# ADR 0002: Client IP across Vercel and Railway: a proxy secret plus our own header

## Status

Accepted (#20)

## Context

Better Auth's per-endpoint rate limits (`modules/authn`) key on the client IP. Better Auth 1.7.26
reads the headers in `advanced.ipAddress.ipAddressHeaders` and accepts a value only when it holds
exactly one valid IP. With no IP in production, every caller shares one bucket per path, so one
script could lock everyone out of sign-in (10 per minute).

A browser request travels browser → Vercel (web app and our `/api` proxy) → Railway's edge → API.

- Vercel overwrites `x-real-ip` and `x-forwarded-for` with the visitor's IP. Inside the proxy they
  are trustworthy.
- Railway's edge overwrites `x-real-ip` and `x-forwarded-for` on every request through a public
  domain. For proxied requests that is Vercel's egress IP, not the visitor's. Railway publishes no
  proxy ranges, so `trustedProxies` cannot be configured.
- The API's public domain is reachable directly, so it cannot assume every request comes from
  the proxy.

## Options considered

1. **`trustedProxies` with Vercel's and Railway's ranges.** Pro: Better Auth's own mechanism.
   Con: neither platform publishes stable ranges, and Railway overwrites `x-forwarded-for` anyway.
2. **Trust `x-forwarded-for` or `x-real-ip` as is.** Pro: no code. Con: the visitor is lost at
   Railway's edge, so everyone shares Vercel's few buckets.
3. **Our own client-IP header, believed only with a shared secret (chosen).** Pro: works on both
   platforms without knowing their ranges; a direct caller cannot choose its bucket. Con: a secret
   to keep in step on two platforms.
4. **Make the API reachable only through the proxy.** Pro: removes direct callers. Con: a bigger
   change (every route); deferred.

## Decision

- The web proxy sends `x-alias-proxy-secret: <API_PROXY_SECRET>` and
  `x-alias-client-ip: <visitor IP>` (from Vercel's `x-real-ip`, else a single-value
  `x-forwarded-for`). It no longer forwards `x-forwarded-for`.
- Before Better Auth sees an `/api/auth/*` request, the API resolves one IP
  (`modules/authn/infrastructure/client-ip.ts`), comparing secrets in constant time:
  - **Secret matches:** only `x-alias-client-ip` counts. If it is missing or invalid there is no
    IP. Never `x-real-ip`: that is Vercel's egress.
  - **No secret header:** `x-real-ip`, set by Railway's edge, which a caller cannot choose.
  - **Wrong secret:** also `x-real-ip`, plus a `warn` throttled to about once a minute. "No IP"
    would put the caller in the single shared bucket, which anyone could fill by sending a junk
    secret.
- The API then strips the secret, `x-forwarded-for`, `x-real-ip` and any caller value. It sets
  `x-alias-client-ip` to the resolved IP or leaves it unset. Better Auth reads only that header.
- `API_PROXY_SECRET` (at least 32 characters) is required in production on both apps. The API
  refuses to start without it; the proxy answers 500 `PROXY_MISCONFIGURED`. It is optional
  locally, where Better Auth's `127.0.0.1` fallback applies.

## Consequences

- Each visitor gets their own buckets (IPv6 by /64, Better Auth's default). Rotating a forged
  header cannot escape a 429.
- `session.ip_address` now stores real visitor IPs: new personal data at rest, to be covered by
  the pending retention ADR.
- **Rotating the secret:** set the new value on the API (Railway) and the web app (Vercel), then
  redeploy both back to back. Between the two deploys, proxied requests fall back to Vercel's
  egress buckets and the API logs `x-alias-proxy-secret does not match API_PROXY_SECRET`. After
  both are live, check the log has no new mismatch warnings. A zero-downtime rotation would
  accept a second value (`API_PROXY_SECRET_PREVIOUS`) on the API for the overlap; not built yet.
- The rules rest on Railway overwriting `x-real-ip` and passing `x-alias-*` through untouched.
  Verify both on the first deploy (the checklist in the #20 PR) and after any platform change.
  Revisit if a CDN such as Cloudflare is put in front.
