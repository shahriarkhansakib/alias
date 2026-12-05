# AGENTS.md — apps/api

Hono + OpenAPI backend, built as a modular monolith. Read the root `AGENTS.md` first; this file adds
rules for the API. Each module has its own `AGENTS.md`; read it before changing that module.

## What it does

Serves the web app, which proxies `/api/*` to it:

- `/api/auth/*`: Better Auth (sign-up, sign-in, verification, password reset, 2FA, Google).
- `/api/v1/*`: the application API.
- `/health` (see "Health check"), `/api/openapi.json` (OpenAPI 3.1) and `/api/docs` (Scalar API
  reference).

Owns authentication, authorization and the platform admin control plane today. Planned: intake
(S1), budget (AG-4), campaigns and publishing (S3).

## Layout

```
src/
  app.ts                 createApiApp(container): middleware (request id, then authn's CSRF
                         middleware on /api/v1/*), auth guards, routers, OpenAPI docs, and
                         onError (shared/http/error-handler.ts). Constructs nothing else
  health.ts              registerHealthRoute(app, deps): GET /health, 200 or 503, with the ping
                         bounded by HEALTH_PING_TIMEOUT_MS (see "Health check")
  server.ts              loadEnv(), createContainer(env), startup ping, HTTP server, shutdown
  composition/
    container.ts         createContainer(env, overrides?): the composition root (see below)
  db/
    client.ts            createDatabase(url, options?): pg pool with the connect, statement and
                         query bounds (see "Database timeouts"), Drizzle instance and the
                         UnitOfWork implementation
    executor.ts          resolveExecutor(db, tx?): the transaction when given, else the database.
                         Every repository uses it. Imports only types (no cycle with schema.ts)
    audit-log-schema.ts  the audit_logs table (shared, owned by no module)
    audit-log-repository.ts  createDrizzleAuditLog(db): the AuditLogPort adapter
    schema.ts            aggregator: re-exports every module's tables and the shared ones
                         (drizzle-kit reads this)
    migrate.ts           pnpm db:migrate: applyMigrations(), then the mandatory seeds
    mandatory-seeds.ts   MANDATORY_SEEDS: data the app cannot run without (idempotent;
                         never demo data). Add new mandatory seeds here
    seed-roles.ts        system roles and their permissions (a mandatory seed)
    reset-schema.ts      pnpm db:reset:schema: drop/recreate schemas, migrate, seed (local only;
                         used by E2E); assertSafeLocalReset()
    rebuild.ts           pnpm db:reset: port preflight, docker compose down -v / up, migrate,
                         seed (local only, asks "Type yes", --yes skips)
    up.ts                pnpm dev:services (first step of pnpm dev): port preflight,
                         docker compose up -d --wait, migrate, seed; never deletes; skipped when
                         DATABASE_URL is not local
    local-services.ts    helpers shared by rebuild.ts and up.ts: Docker check, runCommand,
                         waitForPostgres, mapped addresses and .env port-mismatch warnings
    port-preflight.ts    readHostPorts() (POSTGRES_PORT, MAILPIT_SMTP_PORT, MAILPIT_HTTP_PORT;
                         defaults 5433 / 12025 / 18025) and checkHostPorts(): every host port is
                         free or held by this Compose project, before db:reset or dev:services
                         changes anything
    connection-error.ts  describeDatabaseError(): one readable line for connection failures
                         ({ hint: false } drops the docker compose hint for server logs);
                         databaseErrorCode(): the first code in the error chain;
                         isDatabaseUnavailableError(): timeouts and lost connections (503)
  modules/<module>/
    index.ts             the ONLY public entry point of the module
    domain/              pure business rules; no framework, ORM or I/O imports
    application/         use cases; orchestrates domain + ports; no Hono, Drizzle or SDKs
    infrastructure/      Drizzle repositories, schema.ts, external adapters
    http/                Hono OpenAPI routes and middleware; parse input, call application
    AGENTS.md            what the module does, how, and why
  scripts/
    bootstrap-admin.ts   pnpm bootstrap:admin -- --email <email>: create the first super_admin
                         (createContainer, then platformAdmin.bootstrapSuperAdmin)
  shared/
    env.ts               loadEnv(): validated environment config; read env vars through it.
                         parseEnv() / formatEnvError() for the readable error report.
                         TRUSTED_ORIGINS is validated and normalised to origins here; production
                         requires https WEB_ORIGIN, BETTER_AUTH_URL and TRUSTED_ORIGINS, and
                         API_PROXY_SECRET (the web proxy's shared secret, see authn AGENTS.md)
    errors.ts            AppError and its subclasses: ValidationError, UnauthorizedError,
                         ForbiddenError, NotFoundError, ConflictError, RateLimitError, InternalError
    id.ts                generateId(): UUIDv7 primary keys
    logger.ts            createLogger(level, { pretty }): pino with redaction of cookies,
                         tokens, passwords and secrets
    ports.ts             MailerPort, EmailMessage
    unit-of-work.ts      UnitOfWork, TransactionContext (shared kernel)
    audit.ts             AuditLogEntry, AuditLogPort, AuditRejectedError, runWithRejectionAudit
                         (shared kernel; see "Transactions and audit")
    email/               nodemailer MailerPort adapter
    http/                createOpenAPIApp(), the Hono AppEnv type, error-handler.ts
                         (createErrorHandler: the error envelope, 503 for an unavailable
                         database), request-log.ts
                         (requestLogFields / redactSensitivePath for the request log line) and
                         request-id.ts (parseClientRequestId: the caller's x-request-id, logged
                         only)
  test/                  integration tests (*.integration.test.ts) and their helpers;
                         database.ts: openTestDatabase(env), a raw Drizzle handle for tests;
                         black-hole-proxy.ts: a TCP proxy that stops answering, for the
                         timeout tests
```

## Composition root

`src/composition/container.ts` is the **only** place that constructs repositories, use cases and
adapters. `createContainer(env, overrides?)` returns a typed `AppContainer`:

| Field | What it is |
| --- | --- |
| `env`, `logger` | The validated config and the pino logger (pretty only in development) |
| `database` | `unitOfWork` and `ping()` from `db/client.ts`. No raw Drizzle client (see below) |
| `mailer` | The nodemailer adapter, or the `mailer` override |
| `auditLog` | The shared `AuditLogPort` (`db/audit-log-repository.ts`), or the `auditLog` override |
| `authn`, `authz` | Each module's infrastructure, from its barrel |
| `platformAdmin` | The platform-admin use cases (`createPlatformAdminUseCases`) |
| `close()` | Ends the pool; safe to call more than once |

- Nothing connects on construction: the pool is lazy, so a container builds even when Postgres is
  down (`/health` then answers 503 `unavailable`).
- `overrides` holds only what tests need: `mailer`, `auditLog`, `rateLimitEnabled` (default
  `AUTH_RATE_LIMIT_ENABLED`), `defaultRequirePlatformMfa` (default: on, except in development)
  and `database` (shorter bounds or a smaller pool for the timeout tests).
- **No raw `db` on the container** (decided in #8). Lint boundaries are checked only on imports;
  a Drizzle client on the container would let any route or script reach every table at runtime
  and bypass them. Modules get the client only through their own factories, called here. Tests
  that need raw SQL open their own handle with `openTestDatabase(env)` (`src/test/database.ts`)
  and close it in `afterAll`. The `src/db/` scripts call `createDatabase` themselves.
- **`close()` closes everything the container opens**, in reverse order of creation, and stays
  safe to call more than once. Today that is the pool; anything added later (pg-boss, R2 clients,
  an SMTP pool) gets its own step in `close()`.
- `createApiApp(container)` builds only HTTP: middleware, the auth guards
  (`requireAuth`, `requireCustomerAccess`, `requirePlatformPermission`), routers, docs and error
  handling. `server.ts`, `scripts/bootstrap-admin.ts` and the integration tests all build through
  `createContainer`.
- The container imports modules only through their `index.ts` barrels; `pnpm lint:arch` enforces
  this for all of `src/` outside `modules/`. Exceptions: `db/schema.ts` (the aggregator), and
  the shared table files listed in `DB_TABLE_FILES` in `eslint-arch.mjs` (today
  `db/audit-log-schema.ts`), which may import a module's `infrastructure/schema.ts` for a foreign
  key and nothing else. A new shared table file must be added to that list.
- A new module exports factories for its infrastructure and use cases plus its router factory;
  call the factories in `createContainer`, add the result to `AppContainer`, and mount the router
  in `createApiApp`.

## Current modules

| Module | Responsibility |
| --- | --- |
| `authn` | Better Auth sessions and identity: email/password, verification, Google OAuth, TOTP 2FA, rate limits. Never imports `authz` or `platform-admin`. |
| `authz` | `AuthorizationEngine` backed by Postgres: roles, permissions, platform role assignments, security settings. Has all four layers. |
| `platform-admin` | Platform control plane endpoints, guarded security policy, `super_admin` bootstrap CLI. Owns no tables (no `infrastructure/`). |

Module names are listed in `MODULES` in `packages/config/eslint-arch.mjs`; the boundary rules cover
only modules listed there.

## Rules

- Validate every request with Zod schemas from `@alias/contracts` via `@hono/zod-openapi`.
- Throw the `AppError` subclasses from `shared/errors.ts`. `onError` (`shared/http/error-handler.ts`)
  turns them into the shared error envelope (`ApiErrorEnvelopeSchema` in
  `packages/contracts/src/errors.ts`) with a `requestId`. A database that is temporarily
  unavailable becomes 503 `SERVICE_UNAVAILABLE` (see "Database timeouts"); other unknown errors
  become a 500 without a stack trace.
- Authorization is checked on the server: route middleware from `authz` checks the role and
  permission, and use cases check business rules such as the role hierarchy. The web app's checks
  are only for the experience.
- State changes that matter (role changes, policy changes; planned: approvals) write an
  `audit_logs` row in the same `UnitOfWork` transaction. Rejected attempts are audited too, after
  the rollback. See "Transactions and audit".
- Schema changes go through the `db-migration` skill; never edit an applied migration.

## Transactions and audit

The audit log is shared, not owned by a module: `shared/audit.ts` holds `AuditLogPort`
(`append(entry, tx?)`) and `AuditLogEntry`; `db/audit-log-repository.ts` is the Drizzle adapter;
the container builds one (`container.auditLog`) and passes it to every module that audits. Any
module may take it, `authn` included, without importing another module.

- **One transaction per multi-step change.** Wrap the whole change in one
  `unitOfWork.runInTransaction(fn)` (or `runWithAdvisoryLock(key, fn)` when concurrent calls must
  queue, as in the `super_admin` bootstrap). Pass `tx` to every repository call **and** to
  `auditLog.append(entry, tx)`. If anything throws, the change and its audit row both roll back.
- **Rejections are audited outside it.** Inside the transaction, throw
  `new AuditRejectedError(entry, domainError)`. Wrap the call in
  `runWithRejectionAudit(auditLog, () => unitOfWork.runInTransaction(...))`: after the rollback it
  appends the `rejected` entry without `tx`, so it commits on its own, then throws `domainError`.
  A check before any transaction (such as the role hierarchy) may simply `append(entry)` and throw.
- `append` without `tx` writes on its own; use it only for rejections and one-off events.
- `authn` is the exception to "same transaction": Better Auth owns its transactions and runs our
  hooks after commit, so its security events are appended without `tx`, and a failed write is
  logged, never thrown. See "Audit events" in `modules/authn/AGENTS.md`.
- `shared/audit.ts` and `shared/unit-of-work.ts` are the shared kernel: every application layer
  imports them, so `pnpm lint:arch` holds them to the application-layer bans (no Hono, Drizzle,
  `pg`, Better Auth, nodemailer, pino, Scalar, `src/db`, `shared/http`, `shared/email`) plus no
  module at all.

## Health check

`GET /health` (`src/health.ts`) is the readiness check: Playwright waits on it, and deploy health
checks and uptime monitors read it. It pings PostgreSQL (`SELECT 1`) and answers:

| Status | Body (`packages/contracts/src/health.ts`) | When |
| --- | --- | --- |
| 200 | `{ status: 'ok', service: 'alias-api', database: 'connected', timestamp }` | The ping answered within `HEALTH_PING_TIMEOUT_MS` (2 s) |
| 503 | `{ status: 'unavailable', service: 'alias-api', database: 'disconnected', timestamp }` | The ping failed or did not answer in time |

- **503, not 500.** 500 means "the server has a bug"; 503 means "temporarily unavailable, retry
  later". A database outage is the second, and alerting tells them apart. The handler catches the
  failure itself: it never reaches `onError`, so the body is never the error envelope. The
  `x-request-id` header is set as on every response.
- **Bounded.** The ping races a 2 s timer (an internal constant, no env var), so `/health` answers
  even when the host drops packets. A ping that fails later is still handled.
- **Logged at `warn`** with `requestId`, `code` and `reason` (`describeDatabaseError` with
  `{ hint: false }`): host, port and database name, or the driver's error message; never the
  connection string or password.
- **One ping at a time.** Requests that arrive while a ping runs share it; each still gets its own
  2 s answer. A ping that outlives its answer holds a pool slot until the 5 s connect timeout, so
  without sharing, a monitor polling every second on a black-holed host would hold about half the
  pool with pings alone. A shared ping that lands on a warm socket to a host that stopped
  answering holds one slot until the 12 s query bound (see "Database timeouts"), not one per
  request.
- **Bounded queries.** `/health` uses the same pool as every request, so it gets the bounds in
  "Database timeouts" too; its own 2 s race answers first.
- Out of scope for now: separate liveness and readiness endpoints, and the health of SMTP or other
  dependencies.

## Database timeouts

`db/client.ts` bounds every wait on the database, so a database that stops answering, or a pool
that is full, fails a request quickly with **503 `SERVICE_UNAVAILABLE`** (#25). All are internal
constants, no env vars:

| Bound | Value | What it covers |
| --- | --- | --- |
| `connectionTimeoutMillis` (`DATABASE_CONNECTION_TIMEOUT_MS`) | 5 s | Opening a connection, and waiting for a free slot when all 10 are busy (`pg-pool`) |
| `statement_timeout` (`DATABASE_STATEMENT_TIMEOUT_MS`) | 10 s | Server side, per statement. Postgres cancels with `57014`; the connection stays usable |
| `query_timeout` (`DATABASE_QUERY_TIMEOUT_MS`) | 12 s | Client side, per query. Fires only when the server stopped answering (packets dropped on an open socket) |

- **Client bound above the server's.** On a reachable server the server's clean cancel always
  wins, so a healthy connection is never thrown away.
- **A client-side timeout closes the socket.** `pg` rejects the query but keeps a sent query as
  the active one on that socket, so everything queued behind it (Drizzle's `rollback`) would wait.
  The pool's client class (`BoundedClient`) closes the socket and hands itself back to the pool
  with the error: the slot is freed even when the caller never releases it (Drizzle's
  `transaction()` runs `begin` outside its try/finally; Better Auth's adapter uses it too). The
  caller's own later `release()` becomes a no-op, and a release that fails because the holder
  already released is swallowed: this code runs in pg's timer, where a throw would crash. Because
  the pool ends the client first, pg emits no `error` for the closed socket; a silent `error`
  listener stays as a safety net. Each client-side timeout is logged at `warn`
  (`DATABASE_QUERY_TIMEOUT`). This relies on two `pg` internals (`connection.stream`, `release`
  on a checked-out client); `db/client.unit.test.ts` and `test/database-timeouts.integration.test.ts`
  pin them, so a `pg` upgrade that changes them fails loudly.
- **503, not 500.** `isDatabaseUnavailableError` (`db/connection-error.ts`) matches, anywhere in the
  cause / AggregateError chain: the `pg-pool` slot-wait and connect timeouts, `Query read timeout`,
  a lost or closed connection (`Connection terminated…`, `… is not queryable`, which is what a
  failed `rollback` throws), the socket and DNS codes `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`,
  `EPIPE`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`, and Postgres's `53300`
  (too many connections), class `08`, `57014` and `57P01`–`57P03`. Driver messages carry no code,
  so they are matched by exact text (`DATABASE_UNAVAILABLE_MESSAGES`). `onError` answers these with
  the error envelope and no `Retry-After` header.
- **Logged without query parameters.** `findDatabaseUnavailableError` returns the driver's own
  error, never Drizzle's `Failed query: … params: …` wrapper, whose parameters (session tokens,
  emails) pino cannot redact inside a string. The log line has `requestId`, `code` and `reason`,
  never the connection string. Outages log at `warn`; a `57014` statement timeout on a reachable
  server is a slow query, so it logs at `error` for alerting.
- **The socket codes are not database-specific.** An outbound call to another service whose error
  reached `onError` would also answer 503 and log "Database unavailable". None does today (the
  mailer runs inside Better Auth); revisit this when one is added.
- **Idle client failures are logged, not fatal.** The pool's `error` event (an idle client ended
  by a Postgres restart) is logged at `warn`; without a listener Node would exit.
- **Lock waits count too.** `statement_timeout` is per connection, so it also bounds a lock wait:
  a `runWithAdvisoryLock` caller (the `super_admin` bootstrap) that waits more than 10 s gets
  `57014`, so 503, instead of waiting on.
- **Per statement, not per transaction.** A transaction of N statements can take up to N × 10 s.
  `idle_in_transaction_session_timeout` and a per-transaction bound are not set.
- **Scripts get no query bound.** `migrate.ts`, `reset-schema.ts` and `local-services.ts`
  (`withDatabase`, `waitForPostgres`; used by `up.ts` and `rebuild.ts`) pass
  `{ queryTimeouts: 'none' }`, so a long migration or seed is never cut off. They keep the 5 s
  connect timeout. `scripts/bootstrap-admin.ts` builds through the container and gets the request
  bounds.
- **Not covered: `/api/auth/*`.** Better Auth's handler turns its own errors into a 500 Response
  before `onError` sees them, so a timeout there still answers 500 (#29). Session
  checks in `requireAuth` call Better Auth directly and do answer 503.

## Running and logging

Run steps: copy `.env.example` to `.env` (root), then `pnpm dev`. It runs `pnpm dev:services`
(containers, migrations, mandatory seeds) and starts the API on `API_PORT` (default 4000), the web
app and Drizzle Studio (`pnpm db:studio`, which reads `drizzle.config.ts`). See the root `README.md`.

- **Environment.** `loadEnv()` validates with the Zod schema in `shared/env.ts`. If anything is
  missing or invalid it prints one line per problem (`z.prettifyError`) and a hint to copy
  `.env.example`, then exits with code 1, without a stack trace. With `NODE_ENV=production`,
  `WEB_ORIGIN`, `BETTER_AUTH_URL` and `TRUSTED_ORIGINS` must be set and https (no localhost
  default), and `API_PROXY_SECRET` must be set (at least 32 characters); this applies to
  everything that calls `loadEnv`, `pnpm bootstrap:admin` included, so a production bootstrap
  without them stops and names the variable. Add new variables to the schema,
  to `.env.example`, and to `globalPassThroughEnv` in `turbo.json` (Turborepo strips variables it
  does not know about).
- **Logging.** Server code uses the injected `Logger` (pino), not `console.*`; the one-shot CLI
  scripts (`db/migrate.ts`, `db/rebuild.ts` for `db:reset`, `db/reset-schema.ts` for
  `db:reset:schema`, `scripts/bootstrap-admin.ts`) print with `console`. `server.ts`
  pretty-prints only when `NODE_ENV=development` (pino-pretty: one coloured line,
  `HH:MM:ss.l LEVEL [requestId] message {fields}`); production and test print JSON lines.
  `LOG_LEVEL` sets the level. `app.ts` logs every request once on completion with its
  `requestId`, method, path, status and duration. Pass personal data only in fields covered by
  `REDACT_PATHS`, and never log it at `info` or above.
- **Request ids are always the server's** (#24). `app.ts` sets `requestId` to `generateId()` on
  every request; that one id goes into `c.get('requestId')`, the `x-request-id` response header,
  every error envelope, every log line and `audit_logs.request_id`. A caller's own
  `x-request-id` that passes `parseClientRequestId` (`shared/http/request-id.ts`: 8–64 of
  `[A-Za-z0-9_-]`) is logged as `clientRequestId` on the request line **only**, to correlate
  with the caller's logs; an invalid one is dropped and never logged. It is deliberately kept
  out of the Hono context, so no route or use case can pass it on. **Behaviour change:** before
  #24 a valid incoming id was echoed back; now the response always carries the server's id, so
  callers (monitors, scripts, apps) and support should quote that one.
- **Never log a path or query that carries a credential.** The request line goes through
  `requestLogFields` (`shared/http/request-log.ts`), whose `redactSensitivePath` replaces the
  token in Better Auth's reset link (`/api/auth/reset-password/<token>`) with `[redacted]`. When a
  new route carries a token in its path, add it to `SENSITIVE_PATH_PATTERNS` there.

## Tests

`pnpm --filter @alias/api test:unit` and `pnpm --filter @alias/api test:integration` (needs
`docker compose up -d --wait` and `pnpm db:migrate`). New or changed suites use happy / edge /
error sections (`api-test-suite` skill).
