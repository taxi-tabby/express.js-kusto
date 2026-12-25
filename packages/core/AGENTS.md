# packages/core/ - npm Package Build

Builds `src/core` into the npm package `@expressjs-kusto/core`. The source stays in `src/core`; nothing here is part of the server runtime, of the zip update package, or of new projects (`.gitattributes` `export-ignore`). Nothing here publishes.

## Files

### manifest.js
- **Responsibility**: what the package contains. `PUBLIC_PATHS` (supported import paths, become `exports`), `DEPENDENCIES`, `PEERS`, `OPTIONAL_PEERS`, `EXTRA_RANGES`, `UNPACKAGED` (`src/core` entries left out, zip update only: `updater`, `cli/zipUpdate.ts`). Version ranges and the package version come from the root `package.json`.
- When you document a new `@core/`, `@lib/` or `@ext/` import path, add it to `PUBLIC_PATHS` (`tests/unit/core-package/public-paths.test.ts`).

### build.js
- **Responsibility**: `node packages/core/build.js [outDir]` (default `.kusto/package`). Compiles without `.kusto/generated`, so no project names leak into the declarations; rewrites `@core`/`@lib`/`@ext` imports to relative paths; copies the generator scripts, `README.md` and `LICENSE`; writes `package.json` (`bin`: `kusto` -> `cli/kusto.js`). Compiled files sit at the package root with the layout of `src/core`, so subpaths work without `exports` support.
- Replaces `outDir` only when it is empty or holds a previous build. Fails when a packaged file imports an unpackaged one, when an imported package (including the `@types/*` of a declaration) is not declared, or when a public path is missing.
- **Exports**: `build(outDir)`, `manifest()`.

### smoke.js
- **Responsibility**: `node packages/core/smoke.js [npm|pnpm] [--keep]`. Packs the build, installs it in a new project outside the repository, and runs (CI: `.github/workflows/package.yml`) the type check (right and wrong code), declaration check, jest, the installed `kusto` command (`generate`, `db generate/migrate/seed/execute`, `extensions build`, `update`, `monitor`, also from subfolders), the development server and the production bundle, both with SQLite CRUD. `migrate -t dev` is not covered (Prisma requires a terminal); the migration is written with `-t diff` and applied with `-t deploy`. It reuses this repository's `src/index.ts` and webpack, tsconfig and jest configuration with only the core location changed. `--keep` leaves the project on disk; a failure always does.

### README.md
- The package's npm page: installation, aliases, the `kusto` command, bundling.

**Depends on**: root `package.json`, `tsconfig.json`, `LICENSE`; `typescript`. Nothing depends on this folder except its test and CI.
