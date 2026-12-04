# AGENTS.md — modules/authn

Authentication: who the caller is. Read `apps/api/AGENTS.md` first.

## What it does

Wraps Better Auth to provide sign-up and sign-in with email and password, email verification,
password reset, optional Google sign-in, TOTP two-factor authentication and database-backed rate
limiting. Turns a session cookie into an `AuthenticatedIdentity` for the rest of the API. It decides
nothing about permissions; that is `authz`.

## How it works

**Wiring.** `index.ts` exports `createAuthnInfrastructure(config)`; the composition root
(`src/composition/container.ts`) calls it. It builds Better Auth
(`infrastructure/better-auth.ts`) and returns:

- `sessionResolver` (`SessionResolverPort`): reads the session from request headers via
  `auth.api.getSession` and maps it to `AuthenticatedIdentity` (`userId`, `sessionId`, `email`,
  `name`, `emailVerified`, `mfaEnabled`).
- `userLookup` (`AuthUserLookupPort`): `findByEmail` and `findByIds` over the `user` table, used by
  `platform-admin`.
- `handleAuthRequest`: Better Auth's request handler.

It also exports `createRequireAuthMiddleware(sessionResolver)`, `createAuthRouter(deps)` and
`createCsrfOriginMiddleware(trustedOrigins)` (see "CSRF").

**Use cases.** `application/get-current-user.ts` (`getCurrentUserProfile`) shapes the `/me`
response. All other auth flows are Better Auth's own.

**Ports** (`domain/ports.ts`): `SessionResolverPort`, `AuthUserLookupPort`.

**Tables** (`infrastructure/schema.ts`, Better Auth's model): `user` (with `two_factor_enabled`),
`session`, `account`, `verification`, `two_factor`, `rate_limit`. IDs come from `generateId()`
(UUIDv7).

**Endpoints**

| Route | Guard | Purpose |
| --- | --- | --- |
| `GET/POST/PUT/PATCH/DELETE/OPTIONS /api/auth/*` | Better Auth | All Better Auth flows (sign-up, sign-in, verify, reset, 2FA, Google). |
| `GET /api/v1/me` | `requireAuth` | Current user (`MeResponseSchema`). |

`requireAuth` (built in `src/app.ts` from `createRequireAuthMiddleware`) returns 401 without a
valid session and sets `c.get('auth')`. The header `x-alias-disable-refresh: true` reads the
session without refreshing it.

**CSRF.** `http/csrf-middleware.ts` (`createCsrfOriginMiddleware(env.trustedOrigins)`) is mounted
on `/api/v1/*` in `src/app.ts`, after the request-id and logging middleware so a rejection keeps
its `requestId` and is logged. `/api/auth/*` is not covered: Better Auth runs its own origin check
there. It uses the same `trustedOrigins` but is not the same check: it also trusts
`BETTER_AUTH_URL`, and it would accept wildcard patterns (which `loadEnv` rejects so the two checks
cannot disagree). For each request, in order:

1. `GET`, `HEAD` and `OPTIONS` pass. Every other method is checked (an allow-list of safe methods,
   not a deny-list of unsafe ones).
2. `Sec-Fetch-Site: cross-site` (trimmed, any case) → 403. `same-origin`, `same-site`, `none`, a
   missing header and any unknown value go on to the next step.
3. If `Origin` is present, its origin must be trusted. `null`, malformed or untrusted → 403.
4. Otherwise, if `Referer` is present, its origin must be trusted. Malformed or untrusted → 403.
5. Otherwise, a non-empty `Cookie` header → 403.
6. Otherwise (no cookie, no Origin or Referer: server-to-server) the request passes and
   `requireAuth` decides.

Every rejection is a `ForbiddenError` with code `CSRF_ORIGIN_INVALID`, so a 403 in the shared
error envelope. Trusted origins are matched exactly (scheme, host and port). `loadEnv` validates
`TRUSTED_ORIGINS`: each entry must be an http(s) URL, is normalised to its origin, and may not
contain a wildcard (`*` or `?`), so a bad entry fails at startup instead of rejecting requests.

The policy rests on these assumptions. Each one breaks it silently if forgotten:

- **Browsers talk only to the web origin.** `/api/*` goes through the Next.js proxy
  (`apps/web/src/app/api/[...path]/route.ts`), which forwards `origin`, `referer`, `cookie` and
  `sec-fetch-site`, so `Sec-Fetch-Site` is judged against the web origin. (It also passes
  `sec-fetch-dest` and `sec-fetch-mode`, but Node's `fetch` replaces `sec-fetch-mode` with `cors`;
  the middleware reads only `sec-fetch-site`.) If a browser ever calls the API host directly from another site (say
  `*.vercel.app` → `*.up.railway.app`), every state-changing request is `cross-site` and gets 403.
- **Server-side web code that sends a state-changing request with the user's cookie must send a
  trusted `Origin`.** Otherwise rule 5 rejects it. Today `apps/web/src/lib/server-api.ts` sends
  only `GET`s; this applies to any future server action or route handler.
- **Every deployed web origin must be listed in `TRUSTED_ORIGINS`, Vercel preview URLs
  included.** Otherwise every `POST` on that deployment gets 403. `.env.example` says so too.

Forwarding `sec-fetch-*` through the proxy is safe: pages cannot set these headers, and a
non-browser client that sets them carries no victim's cookies.

**Emails.** Verification and password-reset emails go through `MailerPort` via `deliver()` in
`better-auth.ts`. Better Auth runs them as background tasks (`advanced.backgroundTasks`), so
sign-up returns without waiting for SMTP. On failure `deliver()` logs one line (user id, error
code, message; no stack, no address) and does not rethrow. The register page therefore always
shows "Check your email" and offers "Send again" (30 s cooldown) through Better Auth's existing
`/api/auth/send-verification-email` endpoint; it never reveals whether delivery worked.
In development Nodemailer uses short timeouts (`DEVELOPMENT_SMTP_TIMEOUTS`: 5 s connect, 5 s
greeting, 10 s socket).

**Configuration** (from `shared/env.ts`): email verification is required to sign in; Google sign-in is on only when both Google client
variables are set; rate limiting (100 requests per 60 s, stored in `rate_limit`) is on when
`AUTH_RATE_LIMIT_ENABLED` is true; cookies are `httpOnly`, `sameSite=lax`, and `secure` in
production.

**Permissions.** None. Every signed-in user passes `requireAuth`.

## Why

- Authentication and authorization are kept apart: `authn` must never import `authz` or
  `platform-admin` (enforced by `pnpm lint:arch`). Better Auth owns credentials and TOTP enrollment;
  policies such as "platform admins need 2FA" live in `authz`. See
  [ADR 0001](../../../../../docs/adr/0001-platform-2fa-policy.md).
- Other modules see only the ports (`SessionResolverPort`, `AuthUserLookupPort`), never Better
  Auth itself.
