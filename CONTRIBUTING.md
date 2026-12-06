# Contributing to Alias

`main` is the only long-lived branch. Every change, by a person or an AI agent, flows:

**issue → branch → draft PR into `main` → CI `verify` → review → squash merge (by Sakib only)**

`main` is protected by the `protect-main` ruleset: a PR is required, `verify` must pass, squash
merge only, linear history, no force push, no deletion, no bypass.

## One-time setup

1. Install Node.js >= 22.14, pnpm (the version in `package.json` `packageManager`), Docker, and the
   GitHub CLI (`gh auth login`).
2. Clone, then `pnpm install`. This also installs the Husky git hooks.
3. Copy `.env.example` to `.env` and fill it in (see `README.md`). Never commit `.env`.
4. `pnpm dev:doctor`, then `pnpm dev`.

## The task loop

1. **Issue.** Work only from a GitHub issue. Use the Feature or Bug template; the issue needs
   acceptance criteria before anyone starts.
2. **Branch** from an up-to-date `main`:

   ```sh
   git switch main
   git pull --ff-only
   git switch -c <type>/<issue>-<slug>
   ```

3. **Plan.** For anything non-trivial, post a short plan as a comment on the issue and get it
   approved.
4. **Build.** Commit as often as you like on the branch. Add tests in happy / edge / error
   sections. Update the `AGENTS.md` of every module you change.
5. **Check.** `pnpm check`, `pnpm typecheck`, `pnpm lint:arch`, `pnpm test` (the `pre-pr-check`
   skill lists every CI step). The pre-commit and pre-push hooks run part of this; never skip them
   with `--no-verify`. If a hook fails, fix the cause.
6. **PR.** Push the branch and open a **draft** PR into `main`. Fill in the template, including
   `Closes #<issue>`.
7. **Review.** CI `verify` must be green. When it is ready, Sakib reviews it, marks it ready and
   squash-merges it. The squash commit uses the PR title, so make the title a conventional commit.

Never rebase, force-push, `git reset --hard` shared work, push to `main`, or delete remote branches.
To bring in new `main` commits, merge `main` into your branch.

## Naming

| What                | Format                                             | Example                                      |
| ------------------- | -------------------------------------------------- | -------------------------------------------- |
| Branch              | `<type>/<issue>-<slug>`                            | `feat/12-intake-history`                     |
| Commit and PR title | `<type>(<scope>): <what>`                          | `feat(intake): add message history endpoint` |
| Types               | `feat`, `fix`, `chore`, `docs`, `refactor`, `test` |                                              |

## Definition of done

The PR template's checklist is the definition of done:

- the issue's acceptance criteria are met and checked in the Vercel preview;
- tests are in happy / edge / error sections;
- CI `verify` is green;
- every changed module's `AGENTS.md` is updated;
- new env vars are in `.env.example` and `turbo.json`;
- DB changes are migrations, and `pnpm db:reset` still works;
- no secrets, debug logs or unrelated changes.

## Working with AI agents

We use AI coding agents. Whoever opens a PR is responsible for every line in it, and agent-written
code meets the same review bar as hand-written code.

Agent instructions live in `AGENTS.md` and `.agents/`; see `docs/agents/README.md` for how each tool
finds them. Run `pnpm agents:sync` after editing them.

- **`/task <issue>`** (the `task` skill) runs the loop above: reads the issue, refuses a dirty tree
  or an issue without acceptance criteria, branches, posts a plan and **waits for approval**,
  implements, checks, reviews, pushes and opens a draft PR.
- **Reviewer.** In Claude Code, the `reviewer` subagent (`.claude/agents/reviewer.md`) reviews the
  branch read-only and ranks findings blocker / should-fix / nit. It is Claude Code-only: in
  Antigravity or other tools, go through `.agents/skills/task/review-checklist.md` by hand.
- **Guardrails.** In Claude Code, `.claude/settings.json` denies the forbidden commands (merge,
  ready, approve, force-push, rebase, `reset --hard`, pushing to `main`, deleting remote branches,
  `--no-verify`, reading `.env` files, and discarding uncommitted or unreachable work:
  `git switch --discard-changes`/`-f`, `git branch -D`/`-f`/`-M`/`-C`, `git checkout`,
  `git checkout-index`, `git read-tree`, `git update-ref`, `git restore --worktree`/`-W`/`.`,
  `git clean -f`, `git stash drop`/`clear`, `git reflog expire`/`delete`/`drop`, `git prune`,
  `git gc --prune`), and the `scripts/agent-guard.mjs` hook catches variants the deny rules miss
  (reordered flags, `&&` chains, `bash -c`, `$(...)`, `gh api .../merge`) and what they cannot
  express (any `git restore` without `--staged`, `git clean` other than a dry run, `git reflog`
  other than `show`/`list`/`exists`). Agent commits and PRs carry no AI attribution
  (`attribution` in the same file).

These guardrails are a **best-effort speed bump, not a security boundary**: a git alias, a script,
or a command written another way can get around them. **The real enforcement is the GitHub
`protect-main` ruleset.** Agents never merge, approve or mark a PR ready; only Sakib merges.
