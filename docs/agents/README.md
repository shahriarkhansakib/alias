# How AI coding agents find their instructions in this repo

We write agent instructions **once**, in tool-neutral files, and generate the few tool-specific
files some agents need. Edit only the sources; run `pnpm agents:sync`; CI runs `pnpm agents:check`
and fails if the generated files are out of date.

## Sources (edit these)

| File                     | Purpose                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `AGENTS.md` (root)       | Project-wide instructions: commands, architecture, testing, git, security.                           |
| `<folder>/AGENTS.md`     | Extra instructions for one area (`apps/api`, `apps/web`, `packages/contracts`, each API module).     |
| `.agents/rules/*.md`     | Short, focused rules. Frontmatter `trigger: always_on`, or `trigger: glob` with `globs` (see below). |
| `.agents/skills/<name>/` | `SKILL.md` plus any files it needs: procedures an agent loads when the task matches (Agent Skills).  |
| `.agents/claude-code.md` | Claude-Code-only notes, appended to the root `CLAUDE.md`.                                            |

`globs` must be **one comma-separated string** (`globs: "apps/web/**, packages/ui/**"`). Antigravity
breaks on a YAML list, so `pnpm agents:sync` rejects the list form. A pattern can therefore not
contain a comma (no `src/{a,b}/**`); write two patterns instead.

`.claude/agents/` (Claude Code subagents, such as `reviewer.md`) is hand-written, not generated:
other tools have no subagent equivalent. Keep any checklist a subagent uses in `.agents/` so other
tools can follow it by hand (the reviewer uses `.agents/skills/task/review-checklist.md`).

The Claude-Code-only file is `claude-code.md`, not `claude.md`: on Windows and macOS file names
ignore case, so Claude Code would load a `claude.md` as a nested `CLAUDE.md`.

## Generated (never edit)

| File                                 | Generated from           | Why it exists                                                                               |
| ------------------------------------ | ------------------------ | ------------------------------------------------------------------------------------------- |
| `CLAUDE.md` next to each `AGENTS.md` | `AGENTS.md`              | Claude Code reads `CLAUDE.md`, not `AGENTS.md`; the file just imports it with `@AGENTS.md`. |
| `.claude/rules/*.md`                 | `.agents/rules/*.md`     | Claude Code's rule format uses `paths:` instead of `trigger`/`globs`.                       |
| `.claude/skills/<name>/`             | `.agents/skills/<name>/` | Claude Code looks for skills in `.claude/skills/`.                                          |
| `.claude/.generated-manifest.json`   | the sync script          | Lists every generated file, so the script knows what it may delete.                         |

We generate copies instead of using symlinks because symlinks need administrator rights or
Developer Mode on Windows. `.gitattributes` marks the generated files `linguist-generated`, so
GitHub collapses them in pull request diffs.

How `scripts/sync-agent-config.mjs` behaves (tests: `pnpm test:scripts`):

- Text files (`.md`, `.markdown`, `.txt`) are read with any UTF-8 BOM removed and CRLF turned into
  LF, and written with LF. Other skill files (images, scripts) are copied byte for byte.
- It deletes a generated file only when the manifest lists it and its source is gone.
- Any other file in `.claude/rules/` or `.claude/skills/` is reported as unexpected and never
  deleted; the script exits 1 until you move it into `.agents/` or delete it yourself.
- `--check` changes nothing and exits 1 if a generated file is missing, out of date, stale or
  unexpected.

## Claude Code permissions (`.claude/settings.json`)

- `attribution`: `commit` and `pr` are empty strings, so Claude Code adds no `Co-Authored-By`
  trailer to commits and no footer to pull requests. `sessionUrl: false` also drops the
  `Claude-Session` trailer and PR session link, which only web and Remote Control sessions add.
  Whoever opens the PR owns it (see `CONTRIBUTING.md`).
- `ask`: `git push` (Bash and PowerShell) always asks for approval, even in Auto mode.
- `deny`: `Read` rules for `.env`, `.env.local`, `.env.development`, `.env.test`, `.env.staging`,
  `.env.production` and their `.local` forms, at any depth. Claude Code applies them to its file
  tools and, in shell commands it can analyse, to `<` redirects and to commands it recognises such
  as `cat`, `head`, `tail`, `sed` and `tee`.
- `deny`: Bash and PowerShell rules for any command that names one of those files as an argument
  (`cat .env`, `source apps/api/.env`, `Get-Content .env.local`). This also blocks
  `cp .env.example .env`; a person runs that setup step.

What these rules do **not** block: commands that read a file without naming it (`grep -r SECRET .`),
programs that open files themselves (a Node or Python script), the same command written another way
(`sh -c '…'`, a full program path, a variable holding the file name), and files outside the folder
Claude Code was started in. Permission rules match command text; they are not a security boundary.
If we need real enforcement later, the answer is Claude Code's sandbox (OS-level file and network
isolation for shell commands) with the unsandboxed retry turned off.

### Git and GitHub guardrails

- `deny`: Bash and PowerShell prefix rules for the hard rules in the root `AGENTS.md`:
  `gh pr merge`, `gh pr ready`, `gh pr review … --approve`, `gh api …merge…`, force-pushes
  (`--force`, `-f`, `--mirror`, `+refspec`), pushes to `main`, `git push --delete`/`-d`/`:branch`,
  `--no-verify` on push and commit, `git rebase`, `git pull --rebase`, `git reset --hard`,
  `git switch --discard-changes` / `-f` / `--force`, `git branch -D` / `-f` / `--force`,
  `git checkout` and `git update-ref` (every form), `git checkout-index…`, `git read-tree…`,
  `git restore .` / `-- …` / `-W` / `--worktree`, `git clean -f` / `--force` (separate flag),
  `git stash drop` / `clear`, `git reflog expire` / `delete` / `drop`, `git prune`,
  `git gc --prune`. The hook also blocks `git branch -M` / `-C`, and what prefix rules cannot
  express: `git restore` without `--staged` (a deny rule for plain `git restore <path>` would
  also deny `git restore --staged`), `-f` inside a `git clean` cluster (`-xdf`), `git clean`
  without a dry run, any other `git reflog` subcommand except `show` / `list` / `exists` (so one
  a later git adds, as 2.51 added `drop`), and `git -c` / `git config` for `gc.pruneExpire` /
  `gc.reflogExpire`. A global git option it does not know (`git --attr-source HEAD checkout .`
  hides the subcommand behind the option's value) makes it fail closed. PowerShell rules match
  without regard to case, so `PowerShell(git branch -D*)` also denies the safe `git branch -d`
  from the PowerShell tool (checked live); use the Bash tool for it, where rules are
  case-sensitive. For `git commit`, the deny rules match `--no-verify` / `-n` only right after
  `commit`: a pattern like `git commit * -n*` would also match the commit message text and block
  ordinary commits. The hook catches the flag in any other position.
- `hooks.PreToolUse` runs `node "$CLAUDE_PROJECT_DIR/scripts/agent-guard.mjs"` before every Bash
  and PowerShell command. It parses the full command line: chains, `{ }` groups and script blocks,
  `if`/`for`/`while` bodies, subshells, `$(...)`, backticks, heredocs, `bash -c`, `pwsh -Command` /
  `-EncodedCommand` (with any other pwsh options), `eval`, `iex`, wrappers (`sudo`, `env`, `nice`,
  `timeout`, `stdbuf`, `watch`, `pnpm exec`, `npx`), `git -C`, reordered or abbreviated flags. It
  exits 2 with the reason for anything forbidden, including what the deny rules cannot express: a
  bare `git push` while on `main`, `gh api` paths ending in `/merge`, `/merges` or
  `/ready_for_review` with any method, approving reviews through the REST API or GraphQL,
  `HUSKY=0`, and `git config` / `git -c` for `core.hooksPath`, `alias.*`, `pull.rebase` and push
  settings.
- **Fail closed:** it blocks a git or gh command that cannot be parsed, or whose options or
  refspecs are only known at run time (`git push origin "$BRANCH"`, `$(...)`, brace expansion,
  `$'…'`, PowerShell `@splat` or `(expression)`). The one exception is the refspec
  `"$(git branch --show-current)"`. It also blocks `eval`, `bash -c` and `iex` with a run-time
  payload, a shell that reads git or gh commands from stdin, and `xargs` or `find -exec` running
  git or gh. A bare push is blocked when the current branch cannot be read.
- **Fail open:** a malformed hook payload is allowed with a warning. Tests:
  `scripts/agent-guard.test.mjs`.
- Checked on Windows 11 in the Claude Code desktop app: `$CLAUDE_PROJECT_DIR` resolves in the
  hook shell, and the hook blocks commands from both the Bash and the PowerShell tool.

Both layers are a **best-effort speed bump**. Known gaps: a git or gh alias that already exists,
a script file (`bash deploy.sh`, `pwsh -File x.ps1`, `node x.js`) that runs git itself, `cd` into
another repository before a bare `git push` (the branch is read from the session's folder), and
`push.default` or `remote.<name>.push` settings that were set before the session. **The real
enforcement is GitHub's `protect-main` ruleset** (PR required, `verify` must pass, squash only,
linear history, no force push, no deletion, no bypass).

The hook blocks the discarding git commands we know of. Git has many plumbing commands that write
refs or the working tree (#16 found `update-ref`, `checkout-index` and `read-tree`), so a denylist
will keep finding new ones; an allowlist of git subcommands for agents is the stronger design if
this list keeps growing. Known discarding commands not blocked yet: `git rm -f` (deletes files
with uncommitted changes), `git repack -a -d` / `-A -d --unpack-unreachable=now` (drops
unreachable objects like `git prune`), and `git stash export --to-ref` (can overwrite a ref; the
ref's reflog can recover it).

## What each tool reads

| Tool                                                                                                     | Reads                                                                                                                                      | Notes                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code                                                                                              | `CLAUDE.md` (root at launch; nested ones when it reads files in that folder), `.claude/rules/`, `.claude/skills/`, `.claude/settings.json` | Rules with `paths` load only when matching files are read.                                                                                                                                                 |
| Antigravity                                                                                              | `AGENTS.md` / `GEMINI.md` in the workspace folder and its parents, `.agents/rules/*.md`, `.agents/skills/`                                 | Does **not** load `AGENTS.md` from subfolders; the root `AGENTS.md` therefore tells every agent to read the nearest `AGENTS.md` before editing. Rule files without a valid `trigger` are silently ignored. |
| Codex, Cursor, GitHub Copilot coding agent, Gemini CLI, Windsurf, Zed, JetBrains Junie, Aider and others | `AGENTS.md`; the nearest one in the folder tree wins                                                                                       | Listed as supporting AGENTS.md at agents.md. Each may also have its own rules folder; we do not maintain those.                                                                                            |

## Adding things

- **A rule:** create `.agents/rules/<topic>.md` with `trigger: always_on` (use sparingly: it costs
  context on every turn) or `trigger: glob`. For knowledge needed only sometimes, write a skill.
- **A skill:** create `.agents/skills/<name>/SKILL.md` with `name` and `description` frontmatter.
  The description decides when agents load it, so say what it does and when to use it.
- **A module's instructions:** create `<module>/AGENTS.md` with What it does / How it works / Why.

Then run `pnpm agents:sync` and commit everything, including the generated files.

## Why the file name is `AGENTS.md`

`AGENTS.md` (upper case, plural) is the open convention agents look for. An `agent.md` would be
found by no tool automatically.
