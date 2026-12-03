# AGENTS.md — apps/api

Hono + OpenAPI backend, built as a modular monolith. Read the root `AGENTS.md` first; this file adds
rules for the API. Each module has its own `AGENTS.md`; read it before changing that module.

## What it does

Serves the web app, which proxies `/api/*` to it:

- `/api/auth/*`: Better Auth (sign-up, sign-in, verification, password reset, 2FA, Google).
- `/api/v1/*`: the application API.
- `/health`, `/api/openapi.json` (OpenAPI 3.1) and `/api/docs` (Scalar API reference).

Owns authentication, authorization and the platform admin control plane today. Planned: intake
(S1), budget (AG-4), campaigns and publishing (S3).

## Layout

```
src/
  app.ts                 createApiApp(container): middleware (request id, CSRF origin check),
                         auth guards, routers, OpenAPI docs, errors. Constructs nothing else
  server.ts              loadEnv(), createContainer(env), startup ping, HTTP server, shutdown
  composition/
    container.ts         createContainer(env, overrides?): the composition root (see below)
  db/
    client.ts            pg pool, Drizzle instance and the UnitOfWork implementation
    schema.ts            aggregator: re-exports every module's tables (drizzle-kit reads this)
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
                         parseEnv() / formatEnvError() for the readable error report
    errors.ts            AppError and its subclasses: ValidationError, UnauthorizedError,
                         ForbiddenError, NotFoundError, ConflictError, RateLimitError, InternalError
    id.ts                generateId(): UUIDv7 primary keys
    logger.ts            createLogger(level, { pretty }): pino with redaction of cookies,
                         tokens, passwords and secrets
    ports.ts             MailerPort, UnitOfWork, TransactionContext
    email/               nodemailer MailerPort adapter
    http/                createOpenAPIApp() and the Hono AppEnv type
  test/                  integration tests (*.integration.test.ts) and their helpers
```

## Composition root

`src/composition/container.ts` is the **only** place that constructs repositories, use cases and
adapters. `createContainer(env, overrides?)` returns a typed `AppContainer`:

| Field | What it is |
| --- | --- |
| `env`, `logger` | The validated config and the pino logger (pretty only in development) |
| `database` | `db`, `unitOfWork` and `ping()` from `db/client.ts` |
| `mailer` | The nodemailer adapter, or the `mailer` override |
| `authn`, `authz` | Each module's infrastructure, from its barrel |
| `platformAdmin` | The platform-admin use cases (`createPlatformAdminUseCases`) |
| `close()` | Ends the pool; safe to call more than once |

- Nothing connects on construction: the pool is lazy, so a container builds even when Postgres is
  down (`/health` then answers 500 `INTERNAL_ERROR`).
- `overrides` holds only what tests need: `mailer`, `rateLimitEnabled` (default
  `AUTH_RATE_LIMIT_ENABLED`) and `defaultRequirePlatformMfa` (default: on, except in development).
- `createApiApp(container)` builds only HTTP: middleware, the auth guards
  (`requireAuth`, `requireCustomerAccess`, `requirePlatformPermission`), routers, docs and error
  handling. `server.ts`, `scripts/bootstrap-admin.ts` and the integration tests all build through
  `createContainer`.
- The container imports modules only through their `index.ts` barrels; `pnpm lint:arch` enforces
  this for all of `src/` outside `modules/` (except `db/schema.ts`).
- A new module exports factories for its infrastructure and use cases plus its router factory;
  call the factories in `createContainer`, add the result to `AppContainer`, and mount the router
  in `createApiApp`.

## Current modules

| Module | Responsibility |
| --- | --- |
| `authn` | Better Auth sessions and identity: email/password, verification, Google OAuth, TOTP 2FA, rate limits. Never imports `authz` or `platform-admin`. |
| `authz` | `AuthorizationEngine` backed by Postgres: roles, permissions, platform role assignments, security settings, audit logs. Has all four layers. |
| `platform-admin` | Platform control plane endpoints, guarded security policy, `super_admin` bootstrap CLI. Owns no tables (no `infrastructure/`). |

Module names are listed in `MODULES` in `packages/config/eslint-arch.mjs`; the boundary rules cover
only modules listed there.

## Rules

- Validate every request with Zod schemas from `@alias/contracts` via `@hono/zod-openapi`.
- Throw the `AppError` subclasses from `shared/errors.ts`. `app.ts` turns them into the shared error
  envelope (`ApiErrorEnvelopeSchema` in `packages/contracts/src/errors.ts`) with a `requestId`;
  unknown errors become a 500 without a stack trace.
- Authorization is checked on the server: route middleware from `authz` checks the role and
  permission, and use cases check business rules such as the role hierarchy. The web app's checks
  are only for the experience.
- State changes that matter (role changes, policy changes; planned: approvals) write an
  `audit_logs` row in the same `UnitOfWork` transaction. Rejected attempts are audited too, after
  the rollback (see `platform-admin`'s `runWithRejectionAudit`).
- Schema changes go through the `db-migration` skill; never edit an applied migration.

## Running and logging

Run steps: copy `.env.example` to `.env` (root), then `pnpm dev`. It runs `pnpm dev:services`
(containers, migrations, mandatory seeds) and starts the API on `API_PORT` (default 4000), the web
app and Drizzle Studio (`pnpm db:studio`, which reads `drizzle.config.ts`). See the root `README.md`.

- **Environment.** `loadEnv()` validates with the Zod schema in `shared/env.ts`. If anything is
  missing or invalid it prints one line per problem (`z.prettifyError`) and a hint to copy
  `.env.example`, then exits with code 1, without a stack trace. Add new variables to the schema,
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

## Tests

`pnpm --filter @alias/api test:unit` and `pnpm --filter @alias/api test:integration` (needs
`docker compose up -d --wait` and `pnpm db:migrate`). New or changed suites use happy / edge /
error sections (`api-test-suite` skill).
