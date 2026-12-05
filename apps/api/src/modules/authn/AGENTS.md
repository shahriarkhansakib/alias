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
- `handleAuthRequest(request, { requestId })`: Better Auth's request handler. It runs the
  handler inside the request's `AsyncLocalStorage` state (`infrastructure/auth-audit.ts`), so
  the audit hooks know the request id. `http/routes.ts` passes `c.get('requestId')` and copies
  `x-request-id` onto Better Auth's response, like every other API response.

The config also takes the shared `auditLog` (`AuditLogPort`, from the container); see "Audit
events".

It also exports `createRequireAuthMiddleware(sessionResolver)`, `createAuthRouter(deps)` and
`createCsrfOriginMiddleware(trustedOrigins)` (see "CSRF").

**Use cases.** `application/get-current-user.ts` (`getCurrentUserProfile`) shapes the `/me`
response. All other auth flows are Better Auth's own.

**Ports** (`domain/ports.ts`): `SessionResolverPort`, `AuthUserLookupPort`. The audit event
names and shape are in `domain/audit-events.ts` (`AUTHN_AUDIT_ACTIONS`, exported by the barrel).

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

**How the client IP is resolved** (#20, [ADR 0002](../../../../../docs/adr/0002-client-ip-proxy-secret.md)).
Better Auth 1.7.26 (`getIP` in `@better-auth/core/dist/utils/ip.mjs`) reads only the headers in
`advanced.ipAddress.ipAddressHeaders` and accepts a value only when it is **exactly one valid IP**.
With none it falls back to `127.0.0.1` when its own `process.env.NODE_ENV` (read at import, not our
parsed config) is `development` or `test`. Otherwise, production included, **every caller shares
one bucket per path** (`no-trusted-ip`). So we never let it read a header a caller controls:

- `better-auth.ts` sets `ipAddressHeaders: ['x-alias-client-ip']`.
- `handleAuthRequest` first runs `createClientIpGuard` (`infrastructure/client-ip.ts`), which
  resolves one IP, strips `x-alias-proxy-secret`, `x-alias-client-ip`, `x-real-ip` and
  `x-forwarded-for` from the request, and sets `x-alias-client-ip` to the resolved IP (or leaves
  it unset). `x-alias-proxy-secret` is compared with `API_PROXY_SECRET` in constant time
  (`timingSafeEqual` on SHA-256 digests).

| `x-alias-proxy-secret` | Resolved IP | Log |
| --- | --- | --- |
| matches | `x-alias-client-ip`, or **none** if missing or invalid. Never `x-real-ip`: for the proxy that is Vercel's egress | `warn` when none (throttled) |
| absent (a direct caller) | `x-real-ip`, set by Railway's edge; `x-alias-client-ip` ignored | none |
| wrong (or any value when no secret is configured) | `x-real-ip`; `x-alias-client-ip` ignored | `warn` "does not match API_PROXY_SECRET" (throttled) |

- **A wrong secret falls back to `x-real-ip`, not to "no IP"** on purpose: "no IP" is the one
  shared production bucket, which any caller could then fill by sending a junk secret.
- Valid IPs are what Zod's `ipv4()` / `ipv6()` accept, the same check as Better Auth's
  `isValidIP`: no lists, ports, CIDR ranges or IPv6 zone ids.
- Better Auth groups **IPv6 by /64** (`ipv6Subnet` default): two addresses in one /64 share a
  bucket.
- Every auth request logs `{ requestId, source: proxy | real-ip | none, clientIp }` at `debug`
  (an IP is personal data: never at `info` or above). Both warnings are throttled to one per
  minute per process (`CLIENT_IP_WARN_INTERVAL_MS`) and never carry the secret, the sent value or
  an IP.
- `API_PROXY_SECRET` is required in production (`shared/env.ts`) and optional elsewhere. Without
  it locally, the web proxy sends no `x-alias-*` headers and Better Auth uses `127.0.0.1`. The
  web side is described in `apps/web/AGENTS.md`.
- **Assumptions, to verify on the first deploy and after any platform change:** Vercel overwrites
  `x-real-ip` with the visitor's IP; Railway's edge overwrites `x-real-ip` on every request and
  passes `x-alias-*` through untouched. A CDN in front (Cloudflare) would break the first; revisit
  then. Rotation order for the secret is in ADR 0002.

**Two-factor lockout.** `twoFactor({ accountLockout: TWO_FACTOR_LOCKOUT })`: 10 failed verifications
in a row, across challenges and factors, lock the account's 2FA for 15 minutes
(`two_factor.failed_verification_count` and `locked_until`). While locked, even a correct code
answers 429 `ACCOUNT_TEMPORARILY_LOCKED`. A success resets the count. Separately, each sign-in
challenge allows 5 TOTP codes before it must be restarted (Better Auth's own rule).

**Audit events** (#12). Better Auth's hooks write one `audit_logs` row per security event through
the shared `AuditLogPort`. Every row has `targetType: 'user'` and the request's `requestId`;
`targetId` is the user's id, except on the refused link, where it is `null`.

| Action | Actor (`actorType`, `actorUserId`) | Target | Outcome | Metadata | Hook (Better Auth 1.7.26) |
| --- | --- | --- | --- | --- | --- |
| `authn.password_reset.requested` | `user`, `null` (anyone can ask) | the user | `success` | none | `databaseHooks.verification.create.after`, identifier `reset-password:…` |
| `authn.password_reset.completed` | `user`, the user | the user | `success` | none | `emailAndPassword.onPasswordReset` |
| `authn.email.verified` | `user`, the user | the user | `success` | none | `emailVerification.afterEmailVerification` |
| `authn.oauth.linked` | `user`, the user | the user | `success` | `provider` | `databaseHooks.account.create.after` (not `credential`, not a sign-up) |
| `authn.oauth.linked` | `user`, `null` | `null` | `rejected` | `provider`, `reason: account_not_linked` | `hooks.after` on `/callback/:id` |
| `authn.oauth.unlinked` | `user`, the user | the user | `success` | `provider` | `databaseHooks.account.delete.after` (not `credential`) |
| `authn.oauth.unlinked` | `user`, the user | the user | `rejected` | `provider`, `reason: FAILED_TO_UNLINK_LAST_ACCOUNT` | `hooks.after` on `/unlink-account` |
| `authn.2fa.enabled` | `user`, the user | the user | `success` | none | `databaseHooks.user.update.after` on `/two-factor/verify-totp` (enrollment), `/verify-otp`, `/enable` |
| `authn.2fa.disabled` | `user`, the user | the user | `success`, or `noop` if it was already off | none | `databaseHooks.user.update.after` on `/two-factor/disable` |
| `authn.2fa.locked_out` | `system`, `null` | the user | `success` | `maxFailedAttempts`, `durationSeconds` | `hooks.before` + `hooks.after` on the three `/two-factor/verify-*` paths |

- **Written after commit, never in a transaction.** Better Auth runs database `after` hooks
  through `queueAfterTransactionHook`, i.e. after its own transaction commits, and that
  transaction is the adapter's, not our `TransactionContext`. The callbacks and `hooks.after`
  also run after the writes. So every row is appended without `tx`.
- **Auditing never breaks an auth flow.** Each hook body runs in `audit.record(action, build)`
  (`infrastructure/auth-audit.ts`): one `try/catch` around building the entry (shape and path
  checks, cookie and `two_factor` reads) and the write. Only a cheap path test may run before it.
  `user.update.after` is also called by `updateManyWithHooks` with a count or `null` instead of a
  row, so it checks the shape inside `record`. A failure logs one `error` line (action, error
  code, error name, request id; never the message, which for a database error can carry the
  query's parameters) and is swallowed. Without that, a throw from a hook would
  turn an already saved change into a 500 (Better Auth runs queued hooks inline when no
  transaction is open, and rethrows them after commit when one is).
- **Metadata holds no personal data:** only provider ids, fixed reason codes and numbers. The
  reset identifier holds the token and is never copied.
- **Only refusals Better Auth made itself, detected from its own log call.** The redirect can't
  be trusted: the client chooses `callbackURL` and `errorCallbackURL` in `/sign-in/social` and
  `/link-social`, Better Auth appends its own `error` after any the client planted there
  (`appendQueryParams`), and a `POST` to `/callback/:id` is redirected back with every parameter
  as is. In 1.7.26 the refusal's only trace is `logger.error('account_not_linked')` in
  `api/routes/callback.mjs`, called only when `handleOAuthUserInfo` returns
  `"account not linked"`. Our Better Auth `logger.log` sets `linkRefused` in the request state on
  exactly that call, and `hooks.after` on `/callback/:id` writes the row only when it is set.
  Never record this row from the URL. The refused-link test fails if an upgrade changes the
  message; the three forgery tests fail if the flag can be set from outside.
- **Better Auth's log lines go to pino.** A custom `logger.log` replaces Better Auth's console
  output, so it forwards every call at the same level with `{ source: 'better-auth' }` and the
  message only, never the extra arguments, which can carry user data.
- **The reset row depends on the identifier being stored in plain text.** The
  `reset-password:` prefix match works because `verification.storeIdentifier` is unset. If it is
  ever set to hash identifiers, `authn.password_reset.requested` silently stops being written:
  move that event to another hook first.
- **`audit_logs.request_id` is always server-generated** (#24). It is the `generateId()` value
  `src/app.ts` sets for every request, the same id as the response's `x-request-id`, so a caller
  cannot choose it or reuse another request's. A caller's own `x-request-id` appears only as
  `clientRequestId` on the request log line, never in an audit row. Rows written before #24 may
  hold client-chosen ids; they are dev and test data only.
- **Lockout detection.** The lockout counter is written with `adapter.incrementOne`, which fires
  no hooks. `hooks.before` reads the challenge's user from the signed `two_factor` cookie with
  Better Auth's own helpers (`createAuthCookie`, `getSignedCookie`, `findVerificationValue`) and
  notes whether `two_factor.locked_until` is already in the future. `hooks.after` writes the row
  when it was not locked before and is now, and the answer is not `ACCOUNT_TEMPORARILY_LOCKED`.
  Exactly once for sequential attempts; **at least once under concurrency** (two racing requests
  can both see the transition). That deviates on purpose from "exactly one row": for a security
  event, a duplicate is better than a miss.
- A Google sign-up of a new user is not a link: `user.create.after` marks the user in the
  request state, and `account.create.after` skips that user's account. That hook writes no row,
  so a failure in it is logged as `authn.internal.user_created` (`AUTHN_AUDIT_LOG_LABELS`), never
  as an audit action.
- A refused implicit link does not know its user (finding it would mean reading the Google
  profile), so `targetId` is `null`.
- Disabling 2FA reads the previous value from `context.context.session.user`, which is loaded
  from the database before the update because `session.cookieCache` is off. Turning the cookie
  cache on would make that value stale.
- **Email verifications that are not audited.** A Google sign-in can set `emailVerified: true`
  through `updateUser` (`oauth2/link-account.mjs`) without calling `afterEmailVerification`, so
  it writes no `authn.email.verified` row. And if `user.changeEmail` is ever enabled (it is off),
  `afterEmailVerification` also fires on an email change for an already verified user, which
  would record a false `authn.email.verified`: fix the hook before enabling it.
- Sign-in and sign-out are not audited (out of scope for #12).

**Not covered yet:**

- **Personal data at rest, for the pending data-retention ADR.** Better Auth stores
  `session.ip_address` with the same `getIP`, so since #20 it holds the visitor's real IP in
  production (it was `null` before). Together with the Google ID token below and the emails in
  `platform-admin`'s audit rows, it needs a retention rule.
- Password sign-in has no per-account lockout, only the per-IP limits above, so guessing spread
  over many IPs never hits a limit. Planned in #23.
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
