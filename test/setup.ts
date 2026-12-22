/**
 * Preloaded before every test file (`bunfig.toml`).
 *
 * Several suites run real `git init`, `commit` and `push origin main` in temp
 * repositories. Git exports `GIT_DIR` and friends to anything it starts (`git
 * rebase -x`, hooks, `git bisect run`), and those variables beat the working
 * directory, so the suite would commit to and push the developer's own repository.
 * Refuse to run then. Deleting the variables here is not enough: `Bun.spawn`
 * without an `env` hands a child the environment this process started with.
 * `GIT_CONFIG*` is fine: it carries settings, not a location.
 */
const LOCATION_VARS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_QUARANTINE_PATH",
  "GIT_WORK_TREE",
];

const inherited = LOCATION_VARS.filter((name) => process.env[name] !== undefined);
if (inherited.length > 0) {
  console.error(
    `Refusing to run the tests: ${inherited.join(", ")} is set (by git rebase -x, a hook, or ` +
      "git bisect run), so the tests' git commands would change that repository.\n" +
      `Run: env ${inherited.map((name) => `-u ${name}`).join(" ")} bun test`,
  );
  process.exit(1);
}
