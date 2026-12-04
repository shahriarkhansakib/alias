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
- **Every other deployed web origin must be listed in `TRUSTED_ORIGINS`, Vercel preview URLs
  included.** `WEB_ORIGIN` is added automatically; any other origin that is not listed gets 403
  on every `POST`. `.env.example` says so too.

Forwarding `sec-fetch-*` through the proxy is safe: pages cannot set these headers, and a
non-browser client that sets them carries no victim's cookies.

**Emails.** Verification and password-reset emails go through `MailerPort` via `deliver()` in
`better-auth.ts`. Better Auth runs them as background tasks (`advanced.backgroundTasks`), so
sign-up returns without waiting for SMTP. On failure `deliver()` logs one line (user id, error
code, message; no stack, no address) and does not rethrow. The register page therefore always
shows "Check your email" and offers "Send again" (30 s cooldown) through Better Auth's existing
`/api/auth/send-verification-email` endpoint; it never reveals whether delivery worked. The web
app sets the verification `callbackURL` to `/verify-email` (which shows a failed link's
`?error=` and offers a resend) and the reset `redirectTo` to `/reset-password`. Login offers a
resend on `EMAIL_NOT_VERIFIED`; `emailVerification.sendOnSignIn` stays off on purpose, so a
sign-in attempt never sends mail by itself. The reset link carries its token in the path
(`/api/auth/reset-password/<token>`), so the request log redacts it (see `apps/api/AGENTS.md`,
logging).
In development Nodemailer uses short timeouts (`DEVELOPMENT_SMTP_TIMEOUTS`: 5 s connect, 5 s
greeting, 10 s socket).

**Configuration** (from `shared/env.ts`): email verification is required to sign in; Google
sign-in is on only when both Google client variables are set; cookies are `httpOnly`,
`sameSite=lax`, and `secure` in production. `advanced.disableOriginCheck` and
`advanced.disableCSRFCheck` are set to `false` explicitly (Better Auth's defaults), so a change of
default cannot turn them off. Options are checked against the installed `better-auth` 1.7.26.

In production, `WEB_ORIGIN`, `BETTER_AUTH_URL` and `TRUSTED_ORIGINS` must be set and https, or
`loadEnv` stops startup and names each variable; development and test default them to
`http://localhost:3000`. `WEB_ORIGIN` is always added to `trustedOrigins`. The guard depends on
`NODE_ENV=production` actually being set on the deploy: our schema defaults `NODE_ENV` to
`development`, so a deploy without it skips every production check (and serves non-secure
cookies).

**Account linking** (`account` in `better-auth.ts`):

- Signing in with Google links to an existing local account only when the emails match
  (`allowDifferentEmails: false`) **and** Google reports the email verified (`email_verified`)
  **and** the local email is verified (`requireLocalEmailVerified: true`). Otherwise the callback
  redirects with `?error=account_not_linked` and nothing is linked. So neither an unverified
  local account (an attacker who pre-registers a victim's email) nor an unverified Google account
  (an attacker who registers Google with a victim's address) can take over the other side.
- **`google` is deliberately not in `trustedProviders`.** In Better Auth 1.7.26
  (`oauth2/link-account.mjs`, implicit linking), a trusted provider skips the provider's own
  `email_verified` check. Google always sends that flag, so trusting it adds nothing for real
  users and only lets the unverified-Google takeover through. `trustedProviders` is for providers
  that never send a verified flag. Decided on #10.
  `requireLocalEmailVerified` is deprecated in 1.7.26: the next minor removes the option and makes
  the check permanent.
- **Where OAuth errors go.** The web app's Google sign-in sets `errorCallbackURL: '/login'`.
  Failures Better Auth cannot route to it (a callback with no or a bad `state`:
  `state_not_found`, `state_mismatch`, `invalid_callback_request`; linking failures) use
  `onAPIError.errorURL`, set to `<WEB_ORIGIN>/login` (the `webOrigin` config field). Better
  Auth's own `/api/auth/error` page also redirects there instead of rendering. Without it,
  development rendered that page with `error_description` taken from the URL, and production
  redirected to `/?error=…`, which nothing reads. `/login` maps `?error=` to fixed text
  (`apps/web/src/lib/auth-errors.ts`) and ignores `error_description`.
- The last sign-in method cannot be unlinked (`allowUnlinkingAll: false`): `/unlink-account`
  answers 400 `FAILED_TO_UNLINK_LAST_ACCOUNT`.
- OAuth access and refresh tokens are encrypted in `account` (`encryptOAuthTokens`, key derived
  from `BETTER_AUTH_SECRET`). Rotating the secret makes stored tokens unreadable. The ID token is
  **not** encrypted: Better Auth 1.7.26 writes `id_token` as is (`oauth2/link-account.mjs`),
  although its option docs say otherwise. See "Not covered yet".

**Rate limits.** On when `AUTH_RATE_LIMIT_ENABLED` is true (default: on in production only; tests
use the container's `rateLimitEnabled` override). Stored in the `rate_limit` table, one bucket
per client IP and path. Rules live in `AUTH_RATE_LIMIT_RULES` (`better-auth.ts`); keep this table
in step:

| Path (under `/api/auth`) | Window | Max |
| --- | --- | --- |
| `/sign-in/*` | 60 s | 10 |
| `/sign-up/*` | 60 s | 5 |
| `/request-password-reset` | 60 s | 3 |
| `/reset-password` | 60 s | 5 |
| `/send-verification-email` | 60 s | 3 |
| `/two-factor/*` | 60 s | 10 |
| `/change-password*`, `/change-email*` (Better Auth built-in) | 10 s | 3 |
| `/forget-password*` (Better Auth built-in) | 60 s | 3 |
| anything else | 60 s | 100 |

Our rules replace Better Auth's built-in rule for the same path; the two built-in rows above
still apply because we do not override them. Over the limit → 429.

**How the client IP is resolved** (Better Auth 1.7.26: `getIP` and `getIPFromHeader` in
`@better-auth/core/dist/utils/ip.mjs`, `resolveRateLimitConfig` in
`better-auth/dist/api/rate-limiter/index.mjs`). "Per IP" does not hold by itself in production:

- We set no `advanced.ipAddress` options, so only `x-forwarded-for` is read, and it is trusted only
  when it holds **exactly one IP**. A chain (`client, proxy`) resolves to no IP, because its
  leftmost entry can be spoofed. With `trustedProxies` set, the chain is walked from the right,
  skipping trusted hops.
- When no IP resolves, Better Auth falls back to `127.0.0.1` only when its own reading of
  `process.env.NODE_ENV` (taken once at import, not our parsed config) is `development` or
  `test`. Otherwise, production included, **every caller shares one bucket per path** (key
  `no-trusted-ip`) and a warning is logged once. An unset `NODE_ENV` therefore gets the shared
  bucket, although our schema treats it as development. At 10 sign-ins per
  minute, one script could then block sign-in for everyone.
- If the API is reachable directly and trusts a client-sent single IP, a client can rotate the
  header to get a fresh bucket each time.

What reaches the API through Vercel → the web proxy → Railway must be checked on a real deploy
before `trustedProxies` is set; that is a blocker for the first production deploy. Do not guess
proxy ranges here.

**Two-factor lockout.** `twoFactor({ accountLockout })`: 10 failed verifications in a row, across
challenges and factors, lock the account's 2FA for 15 minutes (`two_factor.failed_verification_count`
and `locked_until`). While locked, even a correct code answers 429 `ACCOUNT_TEMPORARILY_LOCKED`.
A success resets the count. Separately, each sign-in challenge allows 5 TOTP codes before it must
be restarted (Better Auth's own rule).

**Not covered yet:**

- Password sign-in has no per-account lockout, only the per-IP limits above, so guessing spread
  over many IPs never hits a limit. Planned together with the auth audit events (#12).
- Auth events (sign-in, reset, link, lockout) write no `audit_logs` rows yet (#12).
- The Google ID token (email, name, picture, `sub`) is stored in plain text in
  `account.id_token`. A `databaseHooks.account` hook could drop it before it is written; not done
  here.
- Reset tokens still appear in the web host's request logs (Vercel), which we do not control: the
  link hits `/api/auth/reset-password/<token>` on the web origin (our proxy), then the browser
  lands on `/reset-password?token=…`. Accepted risk: a reset token is single-use (consumed on
  reset) and expires after one hour (Better Auth's default `resetPasswordTokenExpiresIn`).

**Permissions.** None. Every signed-in user passes `requireAuth`.

## Why

- Authentication and authorization are kept apart: `authn` must never import `authz` or
  `platform-admin` (enforced by `pnpm lint:arch`). Better Auth owns credentials and TOTP enrollment;
  policies such as "platform admins need 2FA" live in `authz`. See
  [ADR 0001](../../../../../docs/adr/0001-platform-2fa-policy.md).
- Other modules see only the ports (`SessionResolverPort`, `AuthUserLookupPort`), never Better
  Auth itself.
