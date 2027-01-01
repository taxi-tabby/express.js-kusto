# packages/core/ - npm Package Build

Builds `src/core` into the npm package `@expressjs-kusto/core`. The source stays in `src/core`; nothing here is part of the server runtime or of new projects (`.gitattributes` `export-ignore`). `packages/release` puts these scripts behind `kusto release`. Publishing is a separate workflow (`.github/workflows/npm-publish.yml`, see `PUBLISHING.md`): `auto-release.yml` starts it after it releases a new root version, and betas are started by hand.

## Files

### manifest.js
- **Responsibility**: what the package contains. `PUBLIC_PATHS` (supported import paths, become `exports`), `DEPENDENCIES`, `PEERS`, `OPTIONAL_PEERS`, `EXTRA_RANGES`. Version ranges come from the root `package.json`. Its `"private": true` is not copied: it only keeps `npm publish` in the repository root from publishing the whole repository (`tests/unit/core-package/root-not-publishable.test.ts`).
- When you document a new `@core/`, `@lib/` or `@ext/` import path, add it to `PUBLIC_PATHS` (`tests/unit/core-package/public-paths.test.ts`).

### build.js
- **Responsibility**: `node packages/core/build.js [outDir] [version]` (default `.kusto/package` and the root version). A beta (`1.2.3-beta.4`) may have its own version, because changing the root version publishes a stable release; a stable version must equal the root version. Compiles without `.kusto/generated`, so no project names leak into the declarations; rewrites `@core`/`@lib`/`@ext` imports to relative paths; copies the generator scripts, `README.md` and `LICENSE`; writes `migration.json` for `kusto migrate`: the hashes of every version of the framework files in the git history (so a full clone is required) and the packaged `src/index.ts` and `webpack.config.js`; writes `package.json` (`bin`: `kusto` -> `cli/kusto.js`). Compiled files sit at the package root with the layout of `src/core`, so subpaths work without `exports` support.
- Replaces `outDir` only when it is empty or holds a previous build. Fails when a packaged file imports an unpackaged one, when an imported package (including the `@types/*` of a declaration) is not declared, or when a public path is missing.
- **Exports**: `build(outDir, version?)`, `manifest(version?)`, `packagedEntry(source)` (`src/index.ts` with the core imported from the package).

### smoke.js
- **Responsibility**: `node packages/core/smoke.js [npm|pnpm] [--keep]`. Packs the build, installs it in a new project outside the repository, and runs (CI: `.github/workflows/package.yml`) the type check (right and wrong code), declaration check, jest, the installed `kusto` command (`generate`, `db generate/migrate/seed/execute`, `extensions build`, `update`, `monitor`, `dev`, also from subfolders), the development server and the production bundle, both with SQLite CRUD. `migrate -t dev` is not covered (Prisma requires a terminal); the migration is written with `-t diff` and applied with `-t deploy`. It reuses this repository's `src/index.ts` and webpack, tsconfig and jest configuration with only the core location changed. `--keep` leaves the project on disk; a failure always does.

### smoke-migrate.js
- **Responsibility**: `node packages/core/smoke-migrate.js [<git ref> | --template] [--pnpm | --yarn] [--extensions] [--docker] [--keep]` (CI: same workflow). Creates a project from `git archive <ref>` (default `HEAD`; CI also uses `framework-v0.2.13`; only committed files), checks that `kusto migrate` refuses a modified core and that the preview changes nothing, then applies it and starts the development server and the production bundle. `--template` installs the new project template (`packages/template`) instead of migrating, and also runs its lint, format check and a test. `--extensions` then installs the latest published `@expressjs-kusto/*` extensions and exercises each one in both servers; `--docker` builds and runs the template's Dockerfile (npm only).

### PUBLISHING.md
- For maintainers: the `kusto release` commands, the first manual publish, connecting npm trusted publishing, later releases and the template branches.

### README.md
- The package's npm page: installation, aliases, the `kusto` command, migration, bundling.

**Depends on**: root `package.json`, `tsconfig.json`, `LICENSE`, `THIRD_PARTY_NOTICES.md` (licenses of the packages reimplemented in `src/core`); `typescript`. Nothing depends on this folder except its test and CI.
