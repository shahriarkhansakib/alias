// Tests for scripts/agent-guard.mjs, the Claude Code PreToolUse hook. Uses Vitest globals (see
// scripts/vitest.config.mjs).
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCommand, runHook } from './agent-guard.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'agent-guard.mjs');

const onBranch = (branch) => ({ getCurrentBranch: () => branch });
const bash = (command, branch = 'feat/1-x') => checkCommand(command, onBranch(branch));
const pwsh = (command, branch = 'feat/1-x') =>
  checkCommand(command, { shell: 'powershell', ...onBranch(branch) });
const payload = (command, toolName = 'Bash') =>
  JSON.stringify({ tool_name: toolName, tool_input: { command }, cwd: process.cwd() });

describe('happy paths', () => {
  it.each([
    'git push -u origin feat/1-x',
    'git commit -m "feat(intake): add history"',
    'gh pr create --draft --base main --title "chore: x" --body-file pr.md',
    'git status && git diff origin/main...HEAD',
    'git switch main && git pull --ff-only && git switch -c fix/2-otp',
    'gh issue view 4 --comments',
    'gh pr view 5 --json url',
    'gh api repos/o/r/pulls/5/comments',
    'git reset HEAD~1 -- apps/web',
    'pnpm test:scripts',
  ])('allows %s', (command) => {
    expect(bash(command)).toEqual({ allowed: true });
  });

  it.each([
    ['git push --force', 'force'],
    ['git push origin main', 'main'],
    ['git rebase main', 'rebase'],
    ['git reset --hard origin/main', 'reset --hard'],
    ['git push origin --delete feat/1-x', 'deleting remote'],
    ['gh pr merge 5 --squash', 'merge'],
    ['gh pr ready 5', 'ready'],
    // amendment 1
    ['gh pr review 5 --approve', 'approving'],
    ['gh api repos/o/r/pulls/5/merge -X PUT', 'merging'],
    ['gh api repos/o/r/pulls/5/ready_for_review', 'ready'],
    // amendment 3
    ['git push origin +feat/1-x', '+refspec'],
    // amendment 4
    ['git commit --no-verify -m wip', 'no-verify'],
    ['git push --no-verify origin feat/1-x', 'no-verify'],
  ])('blocks %s', (command, why) => {
    const result = bash(command);
    expect(result.allowed).toBe(false);
    expect(result.reason.toLowerCase()).toContain(why);
  });

  it('allows a PowerShell commit with a here-string message', () => {
    expect(pwsh("git commit -m @'\nfeat: x\n\nmentions git push --force in prose\n'@")).toEqual({
      allowed: true,
    });
  });

  describe('branch commands (#6)', () => {
    it.each([
      'git switch feat/1-x',
      'git switch -c feat/2-y',
      'git switch -C feat/2-y origin/main',
      'git switch --force-create feat/2-y',
      'git switch -',
      'git branch -d merged-branch',
      'git branch --delete merged-branch',
      'git branch --show-current',
      'git branch -u origin/feat/1-x',
      'git branch -m old-name new-name',
      'git branch --format="%(refname:short)" --merged main',
      // values built at run time are fine where git reads them as option values or after --
      'git switch -c "feat/$n-x"',
      'git switch -c "$NAME" origin/main',
      'git branch -u "origin/$b"',
      'git branch --contains "$(git rev-parse HEAD)"',
      'git branch -d -- "$b"',
      // option values that only look like forbidden flags
      'git switch -cf x',
      'git switch -c -f',
      'git branch -uD x',
      'git branch --sort -committerdate',
      'git branch -- -D',
    ])('allows %s', (command) => {
      expect(bash(command)).toEqual({ allowed: true });
    });

    it.each([
      ['git switch --discard-changes main', 'throws away'],
      ['git switch -f main', 'throws away'],
      ['git branch -D feat/1-x', 'delete or overwrite'],
      ['git branch -f feat/1-x origin/feat/1-x', 'delete or overwrite'],
      ['git branch -M new-name', 'delete or overwrite'],
      ['git branch -C main copy', 'delete or overwrite'],
    ])('blocks %s', (command, why) => {
      const result = bash(command);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain(why);
    });
  });

  describe('commands that discard uncommitted or unreachable work (#16)', () => {
    it.each([
      'git restore --staged apps/api/src/app.ts',
      'git restore -S .',
      'git clean -n',
      'git clean --dry-run -d',
      'git stash',
      'git stash push -m wip',
      'git stash list',
      'git stash pop',
      'git switch x',
      'git reflog',
      'git reflog show feat/1-x',
      'git gc',
      'git gc --no-prune',
    ])('allows %s', (command) => {
      expect(bash(command)).toEqual({ allowed: true });
    });

    it.each([
      ['git checkout main', 'git switch'],
      ['git checkout -- .', 'git switch'],
      ['git restore .', 'only with `--staged`'],
      ['git clean -fd', 'dry run'],
      ['git stash drop', 'stashed work'],
      ['git stash clear', 'stashed work'],
      ['git update-ref -d refs/heads/x', 'every form'],
      ['git update-ref refs/heads/x HEAD', 'every form'],
      ['git checkout-index -f -a', 'every form'],
      ['git read-tree -u --reset HEAD', 'every form'],
      ['git reflog expire --expire=now --all', 'recover lost commits'],
      ['git reflog delete HEAD@{1}', 'recover lost commits'],
      ['git reflog drop --all', 'recover lost commits'],
      ['git prune', 'recover lost commits'],
      ['git gc --prune=now', 'recover lost commits'],
    ])('blocks %s', (command, why) => {
      const result = bash(command);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain(why);
    });
  });

  it('runHook allows a normal command with exit code 0', () => {
    expect(runHook(payload('git commit -m x'), { currentBranch: () => 'feat/1-x' })).toEqual({
      exitCode: 0,
      stderr: '',
    });
  });
});

describe('edge cases', () => {
  it.each([
    // flags in another order, clusters, abbreviations, wrappers, chains
    'git push origin feat/1-x --force',
    'git push -uf origin feat/1-x',
    'git push --force-with-lease origin feat/1-x',
    'git push --forc origin feat/1-x',
    'git push --mirror',
    'git -C apps/api push -f',
    'git -c user.name=x push --force',
    'git status && git push -f',
    'pnpm lint; git push -f || true',
    'cd /tmp && GIT_TRACE=1 git push -f',
    'sudo git push -f',
    '/usr/bin/git push -f',
    'git.exe push -f',
    '(git push -f)',
    // pushes to main
    'git push origin HEAD:main',
    'git push origin feat/1-x:refs/heads/main',
    'git push upstream main --dry-run',
    // amendment 3: +refspec
    'git push origin +HEAD:feat/1-x',
    'git push origin +feat/1-x:feat/1-x',
    'git push origin feat/1-x +other',
    // remote deletion
    'git push origin :feat/1-x',
    'git push -d origin feat/1-x',
    'git push --prune origin',
    'gh api -X DELETE repos/o/r/git/refs/heads/feat/1-x',
    // amendment 4: hooks
    'git commit -n -m wip',
    'git commit -anm wip',
    'git commit -m wip --no-verify',
    'git commit --no-veri -m wip',
    'git -c core.hooksPath=/dev/null commit -m wip',
    // amendment 1: gh api and approvals, any method
    'gh api --method PUT /repos/o/r/pulls/5/merge',
    'gh api -XPUT repos/{owner}/{repo}/pulls/5/merge/',
    'gh api repos/o/r/pulls/5/merge?x=1',
    'gh api -X POST repos/o/r/pulls/5/ready_for_review',
    'gh api repos/o/r/merges -f base=main -f head=feat/1-x',
    'gh api repos/o/r/pulls/5/reviews -f event=APPROVE',
    'gh api graphql -f query="mutation { mergePullRequest(input: {}) { clientMutationId } }"',
    'gh api graphql -F query=@merge.graphql',
    'gh pr review 5 -a',
    'gh pr review --approve=true 5',
    'gh -R o/r pr merge 5',
    // amendment 2: inner commands
    'bash -c "git push --force"',
    "sh -c 'git status && git push -f'",
    'bash -lc "git rebase main"',
    'pwsh -c "git push --force"',
    'pwsh -NoProfile -Command git push --force',
    'powershell -Command "gh pr merge 5"',
    'powershell "git push --force"',
    'eval "git push --force"',
    'echo $(git push -f)',
    'echo "$(gh pr merge 5)"',
    'echo `git push -f`',
    'x=$(git rebase main)',
    'cmd /c "git push --force"',
    'git pull --rebase',
    'git pull -r origin main',
  ])('blocks %s', (command) => {
    expect(bash(command).allowed).toBe(false);
  });

  // Bypasses found in review: shell keywords and groups, values built at run time, hook skipping,
  // stdin shells, wrappers with values, gh api gaps, &> redirects.
  it.each([
    'if true; then git push --force; fi',
    '! git push -f',
    '{ git reset --hard; }',
    'for b in x; do git rebase main; done',
    'while false; do :; done; until true; do git push -f; done',
    'f() { git push -f; }; f',
    'git push origin "$(echo main)"',
    'git push $(printf -- --force) origin x',
    'git reset $(echo --hard)',
    'git commit $(echo -n) -m x',
    "git push origin $'main'",
    "git $'rebase' main",
    'git push {--force,} origin x',
    'git {rebase,} main',
    'C=\'git push -f\'; eval "$C"',
    'bash -c "$C"',
    'bash -c -- "git push -f"',
    'HUSKY=0 git commit -m x',
    'export HUSKY=0',
    'git config core.hooksPath /dev/null',
    'git config --global core.hooksPath /tmp',
    'git config alias.p "push --force"',
    'git config set pull.rebase true',
    'git -c alias.p="push --force" p',
    'git -c pull.rebase=true pull',
    'echo "git push -f" | bash',
    "bash <<'EOF'\ngit push -f\nEOF",
    'bash <<< "git rebase main"',
    'env -u X git push -f',
    'nice -n 5 git push -f',
    'sudo -u me git push -f',
    'timeout 10 git push -f',
    'stdbuf -oL git push -f',
    'watch git push -f',
    'find . -exec git push -f \\;',
    'pnpm exec git push -f',
    'npx git push -f',
    'echo -f | xargs git push origin x',
    'gh api https://api.github.com/graphql -f query="mutation{mergePullRequest(input:{}){clientMutationId}}"',
    'gh api -X POST repos/o/r/pulls/5/reviews/9/events -f event=APPROVE',
    'gh api graphql -f query="$Q"',
    'gh api graphql -f query="mutation{enqueuePullRequest(input:{}){clientMutationId}}"',
    'gh api -X PATCH repos/o/r/git/refs/heads/main -F force=true',
    'git push &>/dev/null --force origin x',
    'git push --al',
    'pwsh -EncodedCommand "$ENC"',
  ])('blocks %s', (command) => {
    expect(bash(command).allowed).toBe(false);
  });

  it.each([
    'if ($true) { git push --force }',
    '& { git rebase main }',
    '1 | ForEach-Object { git commit -n -m x }',
    "git push origin ('ma'+'in')",
    'git @a',
    'iex $c',
    '<# note #> git push --force',
    '$env:HUSKY=0; git push',
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "git push --force"',
    'pwsh -NoProfile -ExecutionPolicy Bypass -Command "git push --force"',
    'pwsh -WorkingDirectory C:\\x -Command "git rebase main"',
    'pwsh -cwa "git push --force"',
    "'git push --force' | pwsh -Command -",
    'pwsh -SomeNewOption x "git push --force"',
  ])('blocks PowerShell %s', (command) => {
    expect(pwsh(command).allowed).toBe(false);
  });

  it.each([
    'git switch main --force',
    'git switch main -f',
    'git switch --discard main',
    'git switch -fc feat/3-z',
    'git branch feat/1-x -D',
    'git branch -Df feat/1-x',
    'git branch -df feat/1-x',
    'git branch --delete --force feat/1-x',
    'git branch --forc feat/1-x HEAD',
    'git branch -u origin/x -D feat/1-x',
    'git switch --orphan x -f',
    'git -C apps/api branch -D feat/1-x',
    'git status && git branch -D feat/1-x',
    'bash -c "git switch -f main"',
  ])('blocks the destructive branch command %s', (command) => {
    expect(bash(command).allowed).toBe(false);
  });

  it.each(['git branch -D feat/1-x', 'git switch --discard-changes main; git status'])(
    'blocks the destructive branch command in PowerShell: %s',
    (command) => {
      expect(pwsh(command).allowed).toBe(false);
    },
  );

  describe('commands that discard uncommitted or unreachable work (#16)', () => {
    it.each([
      // the worktree flag wins over --staged
      'git restore --staged --worktree x',
      'git restore -SW x',
      'git restore -WS x',
      'git restore --staged --work x',
      'git restore --staged --no-staged x',
      'git restore --source HEAD x',
      'git restore -p x',
      'git restore -- x',
      // force anywhere, in clusters, abbreviated, or no dry run at all
      'git clean -xdf',
      'git clean -d -f',
      'git clean --forc',
      'git clean -nf',
      'git clean -n --force',
      'git clean -d',
      'git clean -i',
      'git clean -n --no-dry-run',
      'git -c clean.requireForce=false clean -d',
      // every form
      'git checkout',
      'git checkout -B feat/1-x',
      'git checkout -f',
      'git checkout HEAD~1 -- apps/web',
      'git update-ref refs/heads/tmp 0000000000000000000000000000000000000000',
      'git update-ref --stdin',
      'git -C x checkout-index -fa',
      'git read-tree HEAD',
      'git prune -n',
      'git gc --prune',
      'git gc --pru=now',
      'git gc --aggressive --prune=now',
      'git -c gc.reflogExpire=now gc',
      'git -c gc.pruneExpire=now gc',
      'git -c gc.refs/stash.reflogExpireUnreachable=now gc',
      'git config gc.reflogExpire now',
      // positions, chains, nested shells
      'git -C apps/web clean -fd',
      'git status && git stash drop',
      'pnpm lint; git restore .',
      'bash -c "git checkout ."',
      'bash -c "git read-tree -u --reset HEAD"',
      "sh -c 'git stash clear'",
      'echo $(git clean -fdx)',
      'git stash drop stash@{0}',
      // after --end-of-options, -S and -n are pathspecs, not the flags that make it safe
      'git restore --end-of-options -S x',
      'git -c clean.requireForce=false clean --end-of-options -n',
      // a global option whose value would otherwise be read as the subcommand
      'git --attr-source HEAD checkout .',
      'git --attr-source HEAD clean -fdx',
      'git --shallow-file x stash drop',
      'git --some-future-option x status',
      // reflog subcommands other than show / list / exists, including ones git adds later
      'git reflog write HEAD x y msg',
      'git reflog some-new-subcommand',
      'git reflog main', // a lowercase ref looks like a subcommand: write `git reflog show main`
    ])('blocks %s', (command) => {
      expect(bash(command).allowed).toBe(false);
    });

    it.each([
      'git restore .',
      'git clean -fd',
      'git checkout main',
      'git stash drop',
      'git -C apps/web checkout-index -fa',
      'git status; git update-ref -d refs/heads/x',
    ])('blocks PowerShell %s', (command) => {
      expect(pwsh(command).allowed).toBe(false);
    });

    it.each([
      // option values and look-alikes
      'git restore --staged --source HEAD~1 apps/web',
      'git restore -s HEAD --staged x',
      'git restore -sW --staged x',
      'git restore --staged -- "$f"',
      'git clean -e f -n',
      'git clean -nefoo',
      'git clean -n -- -f', // the hook allows it; the `git clean * -f*` deny rule still denies it
      'git restore --st x',
      'git clean --dry',
      'git stash -m drop',
      'git stash --message="$m"',
      'git reflog HEAD',
      'git reflog show --all',
      'git reflog list',
      'git --no-pager log --oneline -3',
      'git --attr-source=HEAD status',
      'git --git-dir .git --work-tree . status',
      'git stash push -m "git stash drop"',
      'git stash show -p stash@{0}',
      'git stash apply',
      'git stash branch feat/2-y',
      'git reflog show --date=iso expire',
      'git reflog exists HEAD',
      'git gc --auto',
      'git prune-packed',
      'git commit -m "docs: never run git checkout or git clean -fd"',
    ])('allows %s', (command) => {
      expect(bash(command)).toEqual({ allowed: true });
    });
  });

  it('blocks a bare push or a push of HEAD when the branch cannot be read', () => {
    expect(bash('git push', null).allowed).toBe(false);
    expect(bash('git push origin HEAD', null).allowed).toBe(false);
  });

  it('blocks a base64 -EncodedCommand that pushes with --force', () => {
    const encoded = Buffer.from('git push --force', 'utf16le').toString('base64');
    expect(bash(`pwsh -EncodedCommand ${encoded}`).allowed).toBe(false);
  });

  it.each([
    '& git push --force',
    'git push origin feat/1-x; git push -f',
    'Invoke-Expression "git push --force"',
    "iex 'gh pr merge 5'",
    'git commit -n -m wip',
  ])('blocks PowerShell %s', (command) => {
    expect(pwsh(command).allowed).toBe(false);
  });

  it('blocks a bare push or a push of HEAD only while on main', () => {
    expect(bash('git push', 'main').allowed).toBe(false);
    expect(bash('git push origin', 'main').allowed).toBe(false);
    expect(bash('git push origin HEAD', 'main').allowed).toBe(false);
    expect(bash('git push')).toEqual({ allowed: true });
    expect(bash('git push origin HEAD')).toEqual({ allowed: true });
  });

  it.each([
    // text that only looks like a forbidden command
    'git commit -m "docs: never run git push --force"',
    "git commit -m 'fix: block gh pr merge'",
    "git commit -F - <<'EOF'\nchore: x\n\ngit push --force is blocked\nEOF",
    'git commit -m "$(cat <<\'EOF\'\nchore: x\n\ngit rebase and gh pr merge are blocked\nEOF\n)"',
    'git commit -m "-n is a flag" -m body',
    "git commit -m $'it\\'s fine'",
    'git push -u origin "$(git branch --show-current)"',
    'git -C /c/projects/x status',
    'if git diff --quiet; then echo clean; fi',
    'for f in a b; do echo $f; done',
    'git config --get pull.rebase',
    'git config user.name "Someone"',
    'gh api repos/o/r/pulls?state=merged',
    'gh api graphql -f query="query { viewer { login } }" --jq .data',
    'bash scripts/build.sh',
    'git status &>/dev/null && echo ok',
    'timeout 10 git status',
    'pnpm exec vitest run',
    'cmd /c echo hello',
    'git commit -C HEAD~1 --amend',
    'git push -o ci.skip origin feat/1-x',
    'git push --dry-run origin feat/1-x',
    'git push -u origin "$(git branch --show-current)"',
    'git pull --rebase=false',
    'git log --grep="--force"',
    'echo git push --force',
    'grep -rn "gh pr merge" docs',
    'gh pr view 5 >/dev/null 2>&1 || echo nope',
    'gh pr review 5 --comment -b "looks fine"',
    'gh pr review 5 -b approve',
    'gh api repos/o/r/pulls/5/reviews -f event=COMMENT -f body=x',
    'gh api graphql -f query="query { viewer { login } }"',
    'gh api repos/o/r/git/refs/heads/feat/1-x',
    'github-cli --version',
    '',
  ])('allows %s', (command) => {
    expect(bash(command)).toEqual({ allowed: true });
  });
});

describe('error cases', () => {
  it.each([
    'git commit -m "unterminated',
    "bash -c 'git push",
    'echo $(git status',
    'echo `git status',
    'git commit -F - <<EOF\nnever closed',
    'git $SUB --force',
    'gh $(echo pr) merge 5',
    '$(echo git) push --force',
    'gh api "$URL"',
  ])('fails closed on %s', (command) => {
    expect(bash(command).allowed).toBe(false);
  });

  it('fails closed on git nested deeper than it inspects', () => {
    const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
    let command = 'git status';
    expect(bash(command)).toEqual({ allowed: true });
    for (let level = 0; level < 7; level++) command = `bash -c ${quote(command)}`;
    expect(bash(command).allowed).toBe(false);
  });

  it.each([
    'git branch $(echo -D) feat/1-x',
    'git switch $FLAG main',
    'git branch "$OPT" feat/1-x',
  ])('fails closed on a branch command built at run time: %s', (command) => {
    expect(bash(command).allowed).toBe(false);
  });

  it.each([
    'git clean $FLAGS',
    'git stash $(echo drop)',
    'git restore "$OPT" x',
    'git restore --staged "$f"',
    'git reflog $(echo expire) --all',
    'git gc $OPTS',
  ])('fails closed on a discarding command built at run time: %s', (command) => {
    expect(bash(command).allowed).toBe(false);
  });

  it('allows an unparseable command that runs neither git nor gh', () => {
    expect(bash('echo "unterminated')).toEqual({ allowed: true });
  });

  it.each([
    ['not json', 'could not parse'],
    ['{"tool_name":"Bash"}', 'no command'],
    ['{"tool_name":"Bash","tool_input":{"command":42}}', 'no command'],
    ['', 'could not parse'],
  ])('lets a malformed payload through with a warning: %s', (input, warning) => {
    const result = runHook(input);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(warning);
  });

  it('runHook exits 2 with the reason and the rule to follow', () => {
    const result = runHook(payload('git push --force'), { currentBranch: () => 'feat/1-x' });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('force-pushing is forbidden');
    expect(result.stderr).toContain('AGENTS.md');
  });

  it('runHook checks PowerShell tool commands with PowerShell rules', () => {
    expect(runHook(payload('& git push --force', 'PowerShell')).exitCode).toBe(2);
  });

  it('the script blocks a forbidden command when Claude Code runs it as a hook', () => {
    const run = (command) =>
      spawnSync(process.execPath, [SCRIPT], { input: payload(command), encoding: 'utf8' });
    const blocked = run('git push --force');
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain('agent-guard blocked this command');
    expect(run('git push -u origin feat/1-x').status).toBe(0);
  });
});
