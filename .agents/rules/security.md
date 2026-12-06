---
trigger: always_on
description: "Secrets, environment files and destructive commands."
---

# Security

- Never read, print, copy or commit any env file other than `.env.example` (`.env`, `.env.local`,
  `.env.development`, `.env.test`, `.env.staging`, `.env.production` and their `.local` forms) or
  any other file holding secrets. Learn which variables exist from `.env.example`.
- Never hard-code keys, tokens, passwords or connection strings in code, tests, fixtures or logs.
  Read them from the environment through the existing config loader.
- Never log personal data (emails, phone numbers, chat content) at `info` level or above.
- Ask before running anything destructive or irreversible: `pnpm db:reset` (deletes the local
  Docker volume; never add `--yes` without approval), `pnpm db:reset:schema`,
  `docker compose down -v`, dropping tables,
  `rm -rf`, deleting branches, or any command against a non-local database.
- Follow the hard rules in the root `AGENTS.md` (Git): never merge, approve or mark a PR ready,
  never push to `main`, never force-push, rebase or `reset --hard`, never delete remote
  branches, never skip hooks with `--no-verify`. Push only your issue branch, after the
  `pre-pr-check` skill passes.
- Never discard uncommitted or unreachable work: no `git switch --discard-changes` / `-f`,
  `git branch -D` / `-f` / `-M` / `-C`, `git checkout`, `git checkout-index`, `git read-tree`,
  `git update-ref`, `git restore` without `--staged`, `git clean` other than a dry run (`-n`),
  `git stash drop` / `clear`, `git reflog` other than `show` / `list` / `exists`, `git prune` or
  `git gc --prune`.
  Use `git switch`, `git restore --staged` and `git stash push` instead.
- Never weaken authentication, authorization, rate limiting or 2FA to make a test pass.
