// lint-staged runs this on `git commit` (.husky/pre-commit).
//
// The task is a function so lint-staged does not append every staged path to the command line:
// with many staged files that line grew past the Windows limit ("command line too long"). Biome
// reads the staged files from git itself (`--staged`, which needs `vcs.enabled` in biome.json).
// lint-staged still hides unstaged changes while it runs and re-stages the fixes afterwards, but
// only for files matching the glob, so the glob lists every file type Biome formats here.
export default {
  '*.{ts,tsx,js,jsx,mjs,cjs,json,jsonc,css,graphql,gql}': () =>
    'biome check --staged --write --no-errors-on-unmatched',
};
