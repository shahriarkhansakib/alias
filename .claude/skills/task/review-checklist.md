# Review checklist

Review `git diff origin/main...HEAD` (and `git log origin/main..HEAD`) against the issue. Report
each finding as **blocker**, **should-fix** or **nit**, with `file:line` and one sentence on what
is wrong and why. Report "no findings" for a section only after checking it.

## Correctness

- Does the change do what the issue's acceptance criteria say, and nothing unrelated?
- Error paths, empty inputs, `null`/`undefined`, off-by-one, time zones, concurrency.
- Contract changes update every producer, consumer and test.

## Security

- Authorization: every new route or use case checks permissions server-side (`authz`), not only
  in the web app.
- Secrets: no keys, tokens, passwords, connection strings or `.env` content in code, tests, logs
  or docs. No personal data logged at `info` or above.
- Injection: SQL only through Drizzle or parameterised queries; no shell strings built from input;
  output escaped in the web app.
- Auth, rate limiting and 2FA are not weakened.

## Architecture (root `AGENTS.md`)

- Layering: `domain/` and `application/` import no infrastructure, HTTP or server libraries.
- Cross-module imports only through `index.ts`; `authn` imports no other module.
- Shared types only through `packages/contracts`; routes parse with contract schemas and call a
  use case.
- New modules are listed in `MODULES` in `packages/config/eslint-arch.mjs`.
- DB changes are Drizzle migrations; merged migrations are not edited.

## Tests

- New or changed behaviour has tests; new or changed suites use **happy paths**, **edge cases**,
  **error cases** sections, in that order.
- Integration tests use real Postgres, not mocks.

## Docs

- Every changed module's `AGENTS.md` still describes what the code does.
- New env vars are in `.env.example` and `turbo.json`.
- Edits to agent instructions are in `AGENTS.md` / `.agents/`, with `pnpm agents:sync` run.
