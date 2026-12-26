# packages/template/ - New Project Template

Builds the project that `create-kusto-app` downloads: this repository's app files with the core installed from npm instead of copied to `src/core`. Not part of the server runtime or of the packages. The publish workflow (`.github/workflows/npm-publish.yml`) commits the result to the generated branch `template` (betas: `template-beta`) after npm serves the published version. Never edit those branches by hand.

## Files

### build.js
- **Responsibility**: `node packages/template/build.js <outDir> [packageDir]` (default `.kusto/package`, the output of `packages/core/build.js`; its version becomes the dependency range). `outDir` must be empty or missing. Copies the git-tracked files in `COPIED`, rewrites them with the functions of `kusto migrate`, adds `files/`, and writes `package.json` with the root's version ranges for the names in `DEPENDENCIES` plus `REACT_DEPENDENCIES`, which the root does not install (update their ranges here). `pretypecheck` also generates the Prisma clients, so that `npm run typecheck` works in a fresh clone.
- Fails when a listed path or dependency no longer exists, or when a file refers to `src/core` or to this repository's `docs/`. `src/app/**` is shipped as is, so link to the documentation on GitHub there.
- When an app file, a root config or `src/index.ts` starts to import a package, add it to `DEPENDENCIES`.
- **Exports**: `build(outDir, packageDir)`.

### files/
- **Responsibility**: files that replace or have no counterpart in the root: `README.md`, `CLAUDE.md`, `.dockerignore`, `.gitattributes`, `pnpm-workspace.yaml`, and `jest.config.js` and `eslint.config.js` without the framework's own rules. Copied flat; everything in it ends up in new projects, so do not add an `AGENTS.md` there.

**Depends on**: the built core package (`cli/migrate.js`, `migration.json`), root files. Used by the publish workflow and tested by `packages/core/smoke-migrate.js --template`.

`create-kusto-app` rewrites `name`, `version` and `author`, removes the React dependencies unless `--react` is given, and copies `.env.template` to `.env`; keep those in place.
