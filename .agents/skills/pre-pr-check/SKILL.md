---
name: pre-pr-check
description: Run every check the CI runs, in the CI's order, then confirm the issue branch is safe to push and open as a draft pull request into main. Use before saying a task is finished, before pushing, and before opening a PR.
---

# Pre-PR check

## 1. Run the CI steps

These are the steps of `.github/workflows/ci.yml`, in the same order. If CI changes, follow
`ci.yml`, and update this list. Run them from the repository root and report each result
honestly, including failures. Stop at the first failure, fix it, and start again.

Steps 9, 10 and 13 need the local services: `docker compose up -d --wait` (Postgres 18 + Mailpit).

| # | CI step | Command |
| --- | --- | --- |
| 1 | Install dependencies | `pnpm install --frozen-lockfile` |
| 2 | Check formatting | `pnpm format:check` (fix with `pnpm format`) |
| 3 | Lint with Biome | `pnpm lint:biome` |
| 4 | Lint architectural boundaries | `pnpm lint:arch` |
| 5 | Check agent config is in sync | `pnpm agents:check` (if it fails, run `pnpm agents:sync` and commit the result) |
| 6 | Test repository scripts | `pnpm test:scripts` |
| 7 | Typecheck | `pnpm typecheck` |
| 8 | Run unit tests | `pnpm test:unit` |
| 9 | Run database migrations | `pnpm db:migrate` |
| 10 | Run PostgreSQL integration tests | `pnpm test:integration` (resets the local database) |
| 11 | Build packages and apps | `pnpm build` |
| 12 | Install Playwright Chromium | `pnpm --filter @alias/web exec playwright install chromium` (once per machine; CI adds `--with-deps`) |
| 13 | Run Playwright E2E tests | `pnpm test:e2e` |

## 2. Confirm before pushing

- You are on an issue branch named `<type>/<issue>-<slug>`, never `main`
  (`git branch --show-current`).
- Commits use conventional messages (`<type>(<scope>): <what>`). Several commits are fine: the PR
  is squash-merged.
- Every changed module's `AGENTS.md` still describes what the code does.
- New or changed test suites use happy / edge / error sections.
- New env vars are in `.env.example` and in `turbo.json`; DB changes are migrations and
  `pnpm db:reset` still works.
- `git diff origin/main...HEAD` contains no `.env` file, no `.env` content, no secret, key, token
  or password, no personal data, no debug logs and no unrelated changes. Never open a `.env`
  file to check; check the diff.

## 3. Push and open the draft PR

```sh
git push -u origin <type>/<issue>-<slug>
gh pr create --draft --base main --fill-first   # then edit the body to match the PR template
```

The PR body follows `.github/pull_request_template.md` and contains `Closes #<issue>`. Report the
PR URL, the check results from step 1, and anything left open.

Never push to `main`, never force-push, never rebase, amend or reset pushed commits, never skip
hooks (`--no-verify`), never mark the PR ready for review, and never merge. Only the owner merges.
If a hook fails, stop, fix the cause or ask.
