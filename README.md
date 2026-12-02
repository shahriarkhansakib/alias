# Alias

Modular-monolith TypeScript foundation built with pnpm workspaces, Turborepo, Next.js 16 (App Router), Hono OpenAPI, Drizzle ORM + PostgreSQL 18, Better Auth, and Mailpit.

**Contributing:** every change goes issue → branch → draft PR into `main` → CI → review → squash
merge. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) before your first change.

## Architecture Overview

- `apps/web` — Next.js 16 frontend presentation layer with a same-origin `/api/[...path]` proxy to `apps/api`.
- `apps/api` — Hono OpenAPI REST backend enforcing strict inward modular boundaries (`domain/`, `application/`, `infrastructure/`, `http/`, single `index.ts` barrel per module).
  - `modules/authn`: Better Auth session & identity lifecycle (email/password, email verification, Google OAuth, TOTP `twoFactor`, DB-backed `rate_limit`). Never imports `authz` or `platform-admin`.
  - `modules/authz`: Server-side `AuthorizationEngine` backed by PostgreSQL (`roles`, `role_permissions`, `platform_role_assignments`, `platform_security_settings`, `audit_logs`).
  - `modules/platform-admin`: Platform control plane endpoints, guarded security policy management, and advisory-locked `super_admin` CLI bootstrap.
- `packages/contracts` — Pure Zod v4 schemas and DTOs.
- `packages/config` — Shared TypeScript presets and ESLint architectural boundary rules (`pnpm lint:arch`).

## Local Development Setup

Requires Node.js >= 22.14, pnpm (the version in `package.json` `packageManager`) and Docker.

1. Install workspace dependencies:

   ```sh
   pnpm install
   ```
2. Create `.env` in the repository root by copying `.env.example`, then fill in the values.
   `BETTER_AUTH_SECRET` must be at least 32 random characters. If a required variable is missing
   or invalid, every API command (`dev`, `db:migrate`, `bootstrap:admin`, …) stops with a short
   list of the problems and exits with code 1:

   ```text
   Invalid environment configuration (1 problem):

   ✖ Missing: set it to your Postgres connection URL
     → at DATABASE_URL

   Copy .env.example to .env in the repository root and fill in the values, or set the variables in your shell.
   ```
3. Start everything with one command:

   ```sh
   pnpm dev
   ```

   It first runs `pnpm dev:services`, which never deletes anything:
   - checks that Docker is running and that every host port (see [Ports](#ports-and-the-email-inbox)) is free or already held by
     Alias's own containers; otherwise it stops before starting anything and says how to fix it
   - `docker compose up -d --wait`: starts PostgreSQL 18 and Mailpit, or keeps them running
   - applies pending migrations and the mandatory seed data (system roles and permissions)
   - prints the addresses Docker uses, and warns if `.env` points the app at other ports

   Then it starts the web app (http://localhost:3000), the API (http://localhost:4000) and
   [Drizzle Studio](#browsing-the-database-drizzle-studio). If Studio cannot start, for example because
   another project already uses its port 4983, web and API keep running.
   `pnpm dev:services` skips Docker and migrations when `DATABASE_URL` is not on this machine.

   There are two output modes; both skip replaying cached build logs (`--output-logs=new-only`):

   | Command           | Output                                                                                                                                                                    |
   | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `pnpm dev`        | Turborepo's terminal UI: one pane per app. Use the arrow keys to pick a pane, `Ctrl+C` to stop everything. Text inside panes is hard to select and copy.                  |
   | `pnpm dev:stream` | Plain lines prefixed with the app name (`@alias/api:dev: …`), all apps interleaved. Easy to copy, search and paste into an issue. Use it when you need to share an error. |

   Without a terminal (CI, piped output) `pnpm dev` also falls back to plain lines. `Ctrl+C` stops
   the apps; the containers keep running (`docker compose stop` stops them).

   If something does not start, run `pnpm dev:doctor` (see below). To start over from an empty
   database, see [Starting over](#starting-over-pnpm-dbreset).

### Ports and the email inbox

Alias publishes its services on ports that avoid the usual defaults, so it can run next to other
projects' Postgres and Mailpit:

| Service             | Host port (default) | Set in `.env`       | Must match        |
| ------------------- | ------------------- | ------------------- | ----------------- |
| Postgres            | 5433                | `POSTGRES_PORT`     | `DATABASE_URL`    |
| Mailpit SMTP        | 12025               | `MAILPIT_SMTP_PORT` | `SMTP_PORT`       |
| Mailpit web (inbox) | 18025               | `MAILPIT_HTTP_PORT` | `MAILPIT_API_URL` |

On Windows, Hyper-V / WSL reserve ranges of ports that nothing can use, and the ranges can move
after a reboot. `pnpm dev` reports a reserved port before starting anything; list the ranges with
`netsh interface ipv4 show excludedportrange protocol=tcp` and pick a port outside them.

Mailpit's inbox, where verification and password-reset emails arrive, is at
http://localhost:18025 by default. To see the ports Docker really uses:

```sh
docker compose ps             # PORTS column, e.g. 0.0.0.0:18025->8025/tcp
docker compose port mailpit 8025   # just the Mailpit web UI address, e.g. 0.0.0.0:18025
```

### Browsing the database: Drizzle Studio

`pnpm dev` starts Drizzle Studio; `pnpm db:studio` starts it alone. Open
https://local.drizzle.studio: the page is served by Drizzle and talks to the Studio server on
your machine (`localhost:4983`), so your data stays local. If the page cannot connect, allow
"local network access" ("Apps on device" under Site information in the address bar) for that
site; Safari and Brave block it by default.

For SQL, use `docker compose exec postgres psql -U alias -d alias` or any Postgres client with
`DATABASE_URL`.

### Running the steps yourself

```sh
docker compose up -d --wait   # Postgres 18 + Mailpit
pnpm db:migrate               # migrations + mandatory seed data
pnpm dev:services             # both of the above, with the port preflight
```

### Checking your setup: `pnpm dev:doctor`

```sh
pnpm dev:doctor
```

Prints one line per check and exits with code 1 if any fails:

```text
✓ .env found
✗ Postgres not reachable at localhost:5433 (ECONNREFUSED)
    → Is Postgres running? Start the services with: docker compose up -d --wait
✓ Mailpit SMTP answering at 127.0.0.1:12025
✓ Mailpit web UI ready at http://127.0.0.1:18025
✓ Port 3000 (web) is free
✓ Port 4000 (API) is free
```

It checks that `.env` exists, that Postgres answers `SELECT 1` (`DATABASE_URL`), that Mailpit's
SMTP server greets (`SMTP_HOST`/`SMTP_PORT`), that the Mailpit web UI is ready
(`MAILPIT_API_URL`), and that ports 3000 (web) and `API_PORT` (default 4000) are free. It reads
`.env` and your shell environment but never prints their values. If you change Docker's ports
(`MAILPIT_SMTP_PORT`, `MAILPIT_HTTP_PORT`, `POSTGRES_PORT`), also change `SMTP_PORT`,
`MAILPIT_API_URL` and `DATABASE_URL` to match, otherwise the API talks to the wrong port.

It is `dev:doctor` and not `doctor` because `pnpm doctor` is a built-in pnpm command (it checks
pnpm's own installation) and runs instead of a script with that name.

### Starting over: `pnpm db:reset`

`pnpm db:reset` rebuilds your local database from scratch. It deletes this project's Docker
containers and volume (all local database data), starts fresh ones, applies the migrations and
seeds the mandatory data (system roles and permissions, never demo data):

```text
✓ Target is a local database (localhost:5433)
✓ Docker is running (server 29.0.1)
✓ Port 5433 (Postgres, POSTGRES_PORT) is held by alias-postgres-1 (this project; the reset frees it)
✓ Port 12025 (Mailpit SMTP, MAILPIT_SMTP_PORT) is held by alias-mailpit-1 (this project; the reset frees it)
✓ Port 18025 (Mailpit web, MAILPIT_HTTP_PORT) is held by alias-mailpit-1 (this project; the reset frees it)
This deletes everything in the Docker Compose project "alias":
  containers: alias-postgres-1, alias-mailpit-1
  volumes:    alias_postgres_data (all local database data)
Type yes to continue: yes
✓ Confirmed
✓ Removed containers and volumes
✓ Started Postgres and Mailpit
✓ Postgres accepts connections
✓ Applied migrations
✓ Seeded system roles and permissions

✓ Done. Local database rebuilt.
  Postgres      localhost:5433
  Mailpit SMTP  localhost:12025
  Mailpit web   http://localhost:18025
  Seeded        mandatory data only (system roles and permissions)
```

- It refuses when `NODE_ENV=production` or when `DATABASE_URL` does not point at `localhost`,
  `127.0.0.1` or `::1`, and stops with a clear message if Docker is not running.
- Before it asks or deletes anything, it checks that every host port Alias publishes
  (`POSTGRES_PORT`, `MAILPIT_SMTP_PORT`, `MAILPIT_HTTP_PORT` from `.env`, or the defaults above)
  is free or held by Alias's own containers. If another container or program holds one, or the
  operating system reserves it, it says which, and stops with nothing deleted:

  ```text
  ✗ Cannot reset: a port Alias needs is taken. Nothing was deleted.
    Port 12025 (Mailpit SMTP, MAILPIT_SMTP_PORT) is used by another container: starter_mailpit (Compose project "starter").
      → Stop it: docker stop starter_mailpit
      → Or set MAILPIT_SMTP_PORT in .env to a free port, and change SMTP_PORT to match.
  ```
- Only the Compose project `alias` (pinned with `name:` in `docker-compose.yml`) is affected,
  whatever the folder is called.
- `pnpm db:reset --yes` skips the question. Without a terminal it refuses unless `--yes` is given.
- The summary shows the ports Docker really uses and warns if `DATABASE_URL`, `SMTP_PORT` or
  `MAILPIT_API_URL` point elsewhere.

`pnpm db:reset:schema` is the lighter version: it keeps the containers, drops and recreates the
schemas in the running Postgres, then migrates and seeds. The E2E tests use it.

After a reset there are no users. Register again, or create the first super admin as described in
[Initial Super Admin Bootstrap](#initial-super-admin-bootstrap).

### Logging

The API logs with pino, at the level set by `LOG_LEVEL` (default `info`):

- `NODE_ENV=development`: one coloured line per entry through pino-pretty, for example
  `[14:03:07.183] INFO: [01a1fadf-…] HTTP request completed {"method":"GET","path":"/api/v1/me","status":401,"durationMs":13}`.
  The request id in brackets matches the `x-request-id` response header.
- `NODE_ENV=production` and `test`: one JSON object per line, for log collectors.

Every request is logged once when it completes. Cookies, authorization headers, passwords,
tokens and secrets are redacted (`[REDACTED]`) in both formats.

## Initial Super Admin Bootstrap

Register and verify a user account first, then promote it via the advisory-locked CLI bootstrap:

```sh
pnpm bootstrap:admin -- --email admin@example.com
```

## Environment-Aware Platform 2FA Policy

Platform administrator MFA enforcement is controlled by the `platform_security_settings` singleton table (`id = 'default'`) combined with a safe environment default when no database override row exists:

- **`development`:** Defaults to **OFF** (`requirePlatformMfa = false`) for frictionless local development and database resets until an administrator turns it on.
- **`production` and `test`:** Defaults to **ON** (`requirePlatformMfa = true`), requiring personal TOTP enrollment and verification before accessing `/admin` or `/api/v1/platform/*`.

A `super_admin` can toggle the policy at runtime from **Platform Security & 2FA** inside `/admin` (`PATCH /api/v1/platform/security-settings`):

- Turning **ON** requires the calling `super_admin` to have personal 2FA enabled and verified (`409 MFA_SETUP_REQUIRED_BEFORE_ENFORCEMENT` otherwise) to prevent self-lockout.
- Turning **OFF** requires `super_admin` authorization (including MFA verification when the policy is currently ON).
- Every toggle writes an immutable `platform.security.mfa_policy_updated` entry to `audit_logs` inside the same database transaction.

## Verification Commands

- Format & lint: `pnpm format:check && pnpm lint`
- Typecheck: `pnpm typecheck`
- Unit tests: `pnpm test:unit`
- PostgreSQL 18 integration tests: `pnpm test:integration`
- Production build: `pnpm build`
- Playwright E2E tests: `pnpm test:e2e`
