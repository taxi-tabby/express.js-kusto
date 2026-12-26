# packages/release/ - `kusto release`

Maintainer commands for the version, build outputs and publishing of the framework. `src/core/cli/kusto.ts` mounts `command.js` only when the file exists, so projects that use the framework do not have the command (`packages/` is in neither the zip update nor the npm package).

## Files

### command.js
- **Responsibility**: one entry over the existing scripts; it holds no build logic of its own.
  - `status`: the versions in `package.json`, on GitHub, on npm and in the template branches (public endpoints, no login).
  - `version <patch|minor|major|1.2.3>`: `npm version` without commit or tag. Refuses betas and older versions. Merging the change to `main` publishes everything.
  - `build [package] [template] [zip] [--as <beta>]`: writes to `.kusto/release`, replacing earlier outputs of the same kind.
  - `test [package] [template] [migrate] [--pm <name>]`: the smoke tests that CI runs.
  - `publish <version> [--yes]`: starts `.github/workflows/npm-publish.yml` on `main` with `gh`, after a typed confirmation. Never publishes from this computer.
- `npm-publish.yml` uses `release build`, so keep the output names in step with it.
- **Exports**: `releaseCommand(Command)` (takes the caller's commander class), `nextVersion`, `select`.

**Depends on**: `packages/core` (`build.js`, smoke scripts), `packages/template/build.js`, `src/core/updater/generate.ts` (loaded only by `build zip`; needs `ts-node`, which the `kusto` command registers). Used by `src/core/cli/kusto.ts` and tested by `tests/unit/core-package/release-command.test.ts`.
