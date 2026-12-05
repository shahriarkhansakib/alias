# AGENTS.md — apps/web

Next.js 16 App Router frontend. Read the root `AGENTS.md` first; this file adds rules for the web app.

## What it does

One app, one URL, three experiences chosen by role after login:

- **Client** (`/dashboard`, later the chat) — talks to Alias.
- **Operator and super admin** (`/admin`) — inbox, campaigns, systems, settings.
- **Public** (`/`, `/login`, `/register`, `/forgot-password`, `/reset-password`, `/verify-email`) —
  landing and authentication.

`src/app/api/[...path]` forwards `/api/*` to the API (`API_INTERNAL_URL`), so the browser only ever
talks to the web app's own address and login cookies stay first-party.

**What the proxy sends** (`lib/proxy-headers.ts`, `buildUpstreamHeaders`; #20, ADR 0002):

- Only the headers in `ALLOWED_FORWARD_HEADERS`. Not `x-forwarded-for`, and never a caller's
  `x-alias-*` headers. `x-request-id` passes, but the API only logs it as `clientRequestId`;
  the `x-request-id` on every response is the API's own id (#24).
- With `API_PROXY_SECRET` set: `x-alias-proxy-secret` and `x-alias-client-ip`, the visitor's IP
  from `x-real-ip`, else a single-value `x-forwarded-for`. The API believes the IP only with the
  right secret and rate-limits each visitor on it.
- These two headers are trustworthy only because **Vercel overwrites them** with the visitor's
  IP. Hosting the web app elsewhere (or behind another CDN) means revisiting this.
- Production without a usable secret (missing or under 32 characters): every `/api/*` request
  answers 500 `PROXY_MISCONFIGURED` and one `console.error` names the variable. A request with no
  usable visitor IP is still forwarded, without `x-alias-client-ip`, and logged once.
- Development without the secret: no `x-alias-*` headers; the API falls back to `127.0.0.1`.
- **`API_PROXY_SECRET` is server-only.** Never give it a `NEXT_PUBLIC_` prefix, and never read it
  outside server code (route handlers, `lib/` used only by them).

## Authentication pages

All flows are Better Auth's, called through `lib/auth-client.ts`.

- `/forgot-password` always shows the same "If an account exists…" confirmation (only a 429 or a
  network failure differs), so it never reveals which addresses are registered.
- `/reset-password?token=…` is where the reset link lands. It removes the token from the address
  bar once loaded (`history.replaceState`) and keeps it in state. `?error=` or no token shows "invalid
  or expired" with a link to `/forgot-password`. Success goes to `/login?reset=success`.
- `/verify-email` is the verification link's `callbackURL` (`VERIFY_EMAIL_CALLBACK_URL` in
  `components/resend-verification-button.tsx`). A good link arrives signed in and is redirected to
  the role's area; `?error=` shows the reason and offers a resend.
- `/login` has "Forgot password?", offers "Send verification email again" on
  `EMAIL_NOT_VERIFIED`, and shows Google's `?error=` (sent there by `errorCallbackURL: '/login'`).
- Resend always goes through `ResendVerificationButton` (30 s cooldown, deadline-based).

## Rules

- Never import from `apps/api`. Shared types come only from `@alias/contracts`.
- Fetch data on the server (Server Components, route handlers) where possible; never expose secrets
  to client components (only `NEXT_PUBLIC_*` variables reach the browser).
- Route protection is a convenience; the API is the real authority. Never trust the client for roles.
- Layout guideline: Bangla support is planned. Until an i18n mechanism exists, strings are plain
  English (`<html lang="en">`); do not add a translation library on your own. Build layouts that
  still work when text gets longer: no fixed widths sized to English labels.
- Accessibility: every interactive element is reachable by keyboard and has an accessible name.
  Confirmations use `role="status"` and errors `role="alert"`, so screen readers announce them.
- **Auth error messages come only from `lib/auth-errors.ts`** (`formatAuthError`,
  `formatOAuthError`, `formatVerificationLinkError`): a 429 is "Too many attempts. Please try again
  shortly.", known codes get plain language, anything else a fixed fallback. Never render text
  taken from the URL (such as `error_description`): anyone can craft a link to our pages.
- **Look up URL-supplied keys with `Object.hasOwn` (or a `Map`), never `map[key] ?? fallback`.**
  Inherited keys (`__proto__`, `constructor`, `toString`) return `Object.prototype` or a function,
  so the fallback never fires and the page crashes or renders an empty message. `auth-errors.ts`
  does this through `ownMessage`.

## Tests

Unit tests for pure server-side helpers sit next to the code as `*.unit.test.ts` and run with
`pnpm --filter @alias/web test:unit` (Vitest; also part of `pnpm test:unit` and CI). Playwright
gives both servers a random `API_PROXY_SECRET` per run (`playwright.config.ts`), because the web
server runs in production mode.

End-to-end tests live in `e2e/` and run with `pnpm --filter @alias/web test:e2e` (Playwright). Cover
each role's main path: sign in, land in the right area, sign out. Find messages with
`page.getByRole('main').getByRole('alert' | 'status')`: Next.js adds its own empty
`role="alert"` route announcer outside `<main>`. Rate limits are off in E2E, so 429 cases answer
the request with `page.route` (`rateLimit` in `e2e/helpers/accounts.ts`).
