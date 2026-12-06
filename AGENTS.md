# AGENTS.md — Alias

Instructions for every AI coding agent working in this repository (Claude Code, Antigravity,
Cursor, Codex, Copilot, Gemini CLI and others). Humans: this is also the fastest onboarding read.

This file is the **single source of truth** for agent instructions. Tool-specific files
(`CLAUDE.md`, `.claude/`) are generated from it and from `.agents/` — never edit them by hand.
See `docs/agents/README.md` for how each tool finds these files.

## What Alias is

Alias is an AI marketing agency product for small businesses. A client chats with Alias; AI agents
plan, create, publish and measure campaigns; an Alias operator approves every step.

- **Client** — sees a chat with Alias, and optionally their brief, budget plan, creatives, results.
- **Operator** (`platform_admin`) — unified inbox, campaigns, all systems and agents.
- **Super admin** (`super_admin`) — everything, plus staff, security policy and settings.

Systems: S1 intake & support chat → AG-4 budget planner → S2 creative → S3 publishing & insights.
The full plan lives in the "Alias — Product & Engineering Master Plan" doc.

## Repository map

| Path | What it is |
| --- | --- |
| `apps/web` | Next.js 16 (App Router). Client chat, operator panel, super admin. Proxies `/api/*` to the API. |
| `apps/api` | Hono + OpenAPI backend. Modular monolith under `src/modules/<module>/`. |
| `packages/contracts` | Zod v4 schemas shared by web and API. The only shared types. |
| `packages/config` | TypeScript presets and ESLint architecture-boundary rules. |
| `docs/adr` | Architecture Decision Records. |
| `.agents/` | Canonical agent rules and skills (source of truth). |

## Commands

Use **pnpm** only (never npm or yarn). Node >= 22.14.

```sh
pnpm install
pnpm dev                      # dev:services, then web + api + Drizzle Studio, Turborepo terminal UI
pnpm dev:stream               # the same, plain copyable output
pnpm dev:services             # port preflight, docker compose up -d --wait (Postgres 18 + Mailpit,
                              # compose project "alias"), migrations + mandatory seeds; never deletes
pnpm db:migrate               # apply migrations and the mandatory seed data
pnpm db:studio                # Drizzle Studio alone (https://local.drizzle.studio)
pnpm dev:doctor               # check .env, Postgres, Mailpit and free ports
pnpm lint                     # Biome + architecture boundaries
pnpm typecheck
pnpm test                     # unit + integration
pnpm test:e2e                 # Playwright
pnpm test:scripts             # tests for scripts/ (agent config sync, doctor)
pnpm format                   # Biome format
pnpm agents:sync              # regenerate tool-specific agent files after editing .agents/
```

Destructive, local only, ask the user first (see Security):

```sh
pnpm db:reset                 # delete this project's containers and volumes, start fresh,
                              # migrate, mandatory seed; asks "Type yes" (--yes skips)
pnpm db:reset:schema          # drop and recreate the schemas in the running Postgres, migrate,
                              # mandatory seed; used by the E2E tests
```

Mandatory seed data (system roles and permissions) is listed in
`apps/api/src/db/mandatory-seeds.ts`. Demo data never goes there.

Before saying a task is done, run `pnpm lint`, `pnpm typecheck` and the tests for what you changed,
and report the results honestly — including failures.

## How to work here

1. **Plan first for anything non-trivial.** Read the relevant code, write a short plan (files to
   change, approach, tests), and get it approved before editing.
2. **Read the nearest `AGENTS.md`.** Before editing files in a folder, read the `AGENTS.md` closest
   to that folder (e.g. `apps/api/AGENTS.md`). It overrides this file for that area.
3. **Work only from an issue.** Every change starts from a GitHub issue and ends as a draft pull
   request into `main` (see Git). The `task` skill runs the whole loop.
4. **Keep docs true.** If your change alters what a module does or how, update that module's
   `AGENTS.md` in the same pull request. Record significant decisions as an ADR (`write-adr` skill).
5. **Never invent.** Do not invent APIs, env vars, table names or library features. Check the code
   or the official docs; if unsure, say so.

## Architecture rules

API modules have up to four layers: `domain/` (pure logic) ← `application/` (use cases) ←
`infrastructure/` (DB, external services) and `http/` (routes). See `apps/api/AGENTS.md`.

### Enforced by lint (`pnpm lint:arch`, `packages/config/eslint-arch.mjs`)

- `domain/` and `application/` never import `infrastructure/`, `http/`, `src/db`, `shared/http`,
  `shared/email`, or Hono, Drizzle, `pg`, Better Auth, nodemailer, pino or Scalar.
- A module imports another module only through its `index.ts`. This covers modules listed in
  `MODULES` in `eslint-arch.mjs`; add new modules there.
- Code in `apps/api/src` outside `modules/` (the composition root, `app.ts`, `server.ts`,
  `scripts/`, tests in `src/test/`) imports a module only through its `index.ts`. Exceptions:
  `src/db/schema.ts`, which re-exports every module's tables for drizzle-kit, and the shared table
  files in `DB_TABLE_FILES` (`src/db/audit-log-schema.ts`), which may import a module's
  `infrastructure/schema.ts` (for foreign keys).
- The shared kernel (`apps/api/src/shared/audit.ts`, `shared/unit-of-work.ts`) follows the
  `application/` bans above and imports no module at all.
- `authn` never imports any other module.
- A module's `infrastructure/schema.ts` may import another module only through that module's
  `infrastructure/schema.ts` (for foreign keys).
- `apps/web` never imports from `apps/api` or server libraries (Drizzle, `pg`, Hono, server-side
  Better Auth, nodemailer, pino).
- `packages/contracts` imports only `zod`.

### Conventions (not enforced; reviewers check them)

- Both apps share types only through `packages/contracts`.
- Routes parse input with contract schemas and call a use case; no business rules in routes.
- Planned, no tenant concept exists yet: once tenancy exists, every customer-owned row carries
  its tenant id and every query filters by it. Do not invent a tenant model in the meantime.
- Planned, no LLM calls exist yet: every LLM output is validated against a schema before it is
  used or stored.

## Testing

Every **new or changed** test suite has three clearly separated sections, in this order:
**happy paths**, then **edge cases**, then **error cases**:

- Vitest (API, scripts): `describe('happy paths')`, `describe('edge cases')`,
  `describe('error cases')`.
- Playwright (`apps/web/e2e/`): `test.describe('happy paths')`, and so on.

Suites written before this rule are known exceptions and are moved to the three sections when they
are next changed. API unit tests (`*.unit.test.ts`) sit next to the code; API integration tests
(`*.integration.test.ts`) live in `apps/api/src/test/` and use a real Postgres, not mocks. Use the
`api-test-suite` skill.

## Git

Trunk-based: `main` is the only long-lived branch. Every change flows
**issue → branch → draft PR into `main` → CI `verify` → review → squash merge (by the owner only)**.
Human contributors: see [`CONTRIBUTING.md`](CONTRIBUTING.md).

- Work only from an issue. Branch from an up-to-date `main`
  (`git switch main && git pull --ff-only`) as `<type>/<issue>-<slug>`, for example
  `feat/12-intake-history` or `fix/31-otp-resend`.
- Conventional commits: `<type>(<scope>): <what>` (`feat(intake): add message history endpoint`).
  Commit freely on the branch; the PR is squash-merged into one commit on `main`.
- Push the branch and open a **draft** PR into `main` with `Closes #<n>`, filling in the PR
  template. Run the `pre-pr-check` skill first.
- When a git hook fails, stop, fix the cause or ask; never skip it.

### Hard rules (agents)

Never merge a PR (including through `gh api`), never approve one, never mark a PR ready for
review, never push to `main`, never force-push (including `+refspec`), never rebase, never
`git reset --hard`, never delete remote branches, never skip hooks (`--no-verify`, `-n`), and
never read `.env*` files other than `.env.example`. Only the owner merges.

Never discard uncommitted or unreachable work:

- no `git switch --discard-changes` / `-f`, no `git branch -D` / `-f` / `-M` / `-C`;
- no `git checkout`, `git checkout-index`, `git read-tree` or `git update-ref`, in any form;
- no `git restore` except `git restore --staged` (without `--worktree` / `-W`);
- no `git clean` except a dry run (`-n`), and never with `-f`;
- no `git stash drop` / `clear`;
- no `git reflog` other than `show` / `list` / `exists` (so no `expire`, `delete` or `drop`), no
  `git prune` and no `git gc --prune` (nor the `gc.pruneExpire` / `gc.reflogExpire` settings):
  the reflog is how lost commits are recovered.

Use `git switch` to change branches, `git restore --staged` to unstage, and `git stash push` to
set work aside.

Claude Code backs these with `permissions.deny` in `.claude/settings.json` and the
`scripts/agent-guard.mjs` `PreToolUse` hook. Both are a **best-effort speed bump**, not a security
boundary: a git alias, a script or a command written another way can get around them. The real
enforcement is GitHub's `protect-main` ruleset (PR required, `verify` must pass, squash only,
linear history, no force push, no deletion, no bypass).

## Security

- **Never read, print or commit any env file other than `.env.example`, or any secret.** Use
  `.env.example` to learn which variables exist. Never paste real keys into code, tests, logs or
  chat. Claude Code also denies these reads in `.claude/settings.json`; see
  `docs/agents/README.md` for what that does and does not block.
- Never run destructive commands (`db:reset`, `db:reset:schema`, `docker compose down -v`,
  `rm -rf`, dropping tables) without explicit approval. Force-pushing is never allowed (see Git).
- `db:reset` deletes the local Docker volume, so all local database data. Never pass `--yes` on
  the user's behalf without their approval. Both resets refuse `NODE_ENV=production` and any
  non-local `DATABASE_URL` host.

## Skills available (in `.agents/skills/`)

| Skill | Use it to |
| --- | --- |
| `new-api-module` | Scaffold a new API module with layers, barrel, `AGENTS.md` and tests |
| `api-test-suite` | Write or extend tests in happy / edge / error sections |
| `db-migration` | Change the database schema safely with Drizzle |
| `write-adr` | Record an architecture decision |
| `pre-pr-check` | Run the CI steps in order and confirm the branch is safe to push and open as a draft PR |
| `task` | Take an issue from `gh issue view` to a draft PR: plan, approval, implement, test, review, push |

The `task` skill's review step uses the Claude Code reviewer subagent (`.claude/agents/reviewer.md`)
where available. Other tools (Antigravity, Cursor, Codex) run the same checklist by hand:
`.agents/skills/task/review-checklist.md`.
