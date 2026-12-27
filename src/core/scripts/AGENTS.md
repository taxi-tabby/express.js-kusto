# scripts/ - Build / Codegen / DB CLI Tooling

Standalone operator-facing scripts run by npm scripts, the `kusto` CLI, and the build. They generate the framework's derived type files and build-time maps, clean temporary output, and implement the database CLI (`kusto db`). None of them is part of the server runtime graph, except `ensureGenerated.ts`, which does nothing in a bundle.

Because it is operator-facing terminal output, this folder is **exempt** from the runtime log conventions: `console.*`, emoji and Korean are allowed (do not normalize them).

## Structure

```
scripts/
├── generate.js                   # orchestrator: writes .kusto/generated/index.ts from the parts below (+ build maps with --build)
├── generate-db-types.js          # src/app/db/*            -> database part of index.ts
├── generate-injectable-types.js  # src/app/injectable/**   -> injectable part of index.ts
├── generate-repository-types.js  # src/app/repos/**        -> repository part of index.ts
├── generate-routes-map.js        # (build) src/app/routes/** -> .kusto/build/routes-map.ts (static imports for webpack)
├── generate-extensions-map.js    # (build) src/app/extensions/*.ts -> .kusto/build/extensions-map.ts
├── build-routes.js               # (build) prints the route files that will be bundled (informational)
├── clean-tmp.js                  # removes the build maps (end of `npm run build`)
├── generatedOutput.js            # shared by the generators: output folder, index.ts, old-file cleanup
├── ensureGenerated.ts            # imported by src/index.ts: refreshes .kusto/generated on every start from source
├── fnCamelConvert.js             # shared camelCase/PascalCase conversion for the type generators
└── kusto-db-cli.ts               # `kusto db` / `npm run db` — Prisma management CLI (commander program)
```

## Files

### generate.js
- **Responsibility**: `npm run generate` / `kusto generate`. Collects the parts from `generate-db-types`, `generate-injectable-types`, `generate-repository-types` in-process; with `--build` also runs `generate-routes-map`, `generate-extensions-map`, `build-routes` (each via `node <script>`) and writes `.kusto/build/index.ts`. Then writes `index.ts` and turns old `src/core/lib/types/generated-*.ts` content into re-exports. Exits 1 on the first failure and leaves the previous `index.ts`. A missing `src/app` is valid (empty lists).
- **Exports**: `generateAll({ build? })` (throws on failure). `package.json` runs it in `postinstall`, where a failure or a missing `src/` (Docker layer with only `package.json`) is a warning.

### generate-db-types.js
- **Responsibility**: scans `src/app/db/` folders and returns the database part (DB name -> client type, merged into `ProjectDatabases`). A folder counts as a database only when it has a `schema.prisma`. An empty DB list is valid (DB-less service: no client imports).
- **Exports** (CommonJS): `generateDatabaseTypes`, `buildDatabaseTypesContent` (pure content builder).

### generate-injectable-types.js
- **Responsibility**: scans `src/app/injectable/` for `*.module.ts`, `*.middleware.ts`, `*.middleware.interface.ts` and returns the injectable part (types, plus the `modules`/`middlewares`/`middlewareParams` lists; path -> camelCase identifiers). Named exports of a module are ignored. A middleware takes the interface with the same file name, else the folder's interface when there is exactly one. Interfaces are found with the TypeScript parser, so `export interface` inside a comment or string is ignored. Throws on a name conflict or an interface file without `export interface`.
- **Exports**: `generateInjectableTypes`. **Depends on**: `./fnCamelConvert`, `typescript` (loaded only when there is an interface file).

### generate-repository-types.js
- **Responsibility**: scans `src/app/repos/` for `*.repository.ts` and returns the repository part (types, plus the `repositories` list). Throws on a name conflict.
- **Exports**: `generateRepositoryTypes`. **Depends on**: `./fnCamelConvert`.

### generate-routes-map.js
- **Responsibility**: build-time only. Writes `.kusto/build/routes-map.ts`, a virtual file system of static imports of every `route.ts` / `middleware.ts`, so the webpack bundle can load routes without a runtime fs scan (consumed by `@lib/http/routing/loadRoutes_V6_Clean` in build mode). Only the `.ts` names count, the same rule as the source-mode loader; a leftover `route.js` is ignored. A missing routes folder or a folder that cannot be read exits 1, names the folder and deletes the `routes-map.ts` of an earlier build, so a bundle never ships without some of its routes.

### generate-extensions-map.js
- **Responsibility**: build-time only. Writes `.kusto/build/extensions-map.ts` statically importing each activation file in `src/app/extensions/` (same pattern as routes-map; consumed by `@lib/extensions/loadExtensions` in build mode).
- **Exports**: `generateExtensionsMap`, `buildExtensionsMapContent`, `resolveImportSpecifiers`, `isExtensionFile`.

### build-routes.js
- **Responsibility**: build-time informational step; lists the source route files that will be bundled via routes-map.

### clean-tmp.js
- **Responsibility**: `npm run clean` — after the webpack build, deletes `.kusto/build/`, keeping `.kusto/generated/` for the dev server and the editor. Also deletes `src/core/tmp/`, where 0.2.x kept the maps.

### generatedOutput.js
- **Responsibility**: the one place that knows the output folders (`<cwd>/.kusto/generated`, and `<cwd>/.kusto/build` for the bundle-only maps, which a plain `generate` never touches), the contract module name (`@core/register`), and the shape of both `index.ts` files. All types and lists are in the single `generated/index.ts`: when `ensureGenerated.ts` creates the folder during boot, ts-node has already cached it as missing and could not resolve sibling files. Unchanged files are not rewritten. Each folder ignores itself in git (`.gitignore` with `*`).
- **Exports**: `BUILD_DIR`, `CONTRACT_MODULE`, `outputPath`, `writeOutput`, `writeIndex(parts)`, `writeBuildIndex`, `replaceLegacyTypeFiles`.

### ensureGenerated.ts
- **Responsibility**: side-effect module imported by `src/index.ts` right before `.kusto/generated`. Runs `generate.js` on every start, because the folder is not committed and a pull can bring new modules. When generation fails (e.g. a read-only container), it warns and uses the existing files, or throws if there are none. The project root comes from `resolveProjectRoot` (`../external/projectRoot`, relative import; the cwd when installed as the npm package). `kusto db seed` runs it too. No `@` aliases; no-op in a webpack bundle.

### fnCamelConvert.js
- **Responsibility**: word-aware camelCase/PascalCase conversion (acronym detection, compound splitting) — the naming rules shared by the three type generators, including valid identifiers/property keys and the name-conflict check.
- **Exports**: `assertUniqueNames`, `toIdentifier`, `toPropertyKey`, `analyzeWordType`, `smartSplit`, `toCamelCase`, `toPascalCase`.

### kusto-db-cli.ts
- **Responsibility**: the Prisma management CLI. Registers module aliases first (not needed in the npm package), then defines commands `studio`, `list`, `generate`, `migrate`, `rollback`, `pull`, `push`, `seed`, `execute`, `validate`, `version`, `debug`, `help` over the per-folder databases in `src/app/db/`.
  - **Failure**: every failure sets exit code 1. A command over several databases continues with the others and names the failed ones. A cancelled or unanswered security code is also exit code 1.
  - **Running Prisma**: Prisma 8 or later (no `PrismaClient`) is refused with the command that installs 7. Prisma's JS entry runs with `process.execPath` and an argument array, never through a shell; user SQL goes via stdin. A temporary `prisma.config.<db>.ts` (removed afterwards) names the schema and migrations; the DB URL is passed in the child environment and never written to disk.
  - **DB URL**: `loadEnvFiles` + `resolveDatabaseUrl`, the same rules as the server.
  - **Options**: only those Prisma 7 accepts (in the npm package, file paths are resolved while parsing, before `kusto` moves to the project root; `migrate -t diff` takes `--from-*`/`--to-*`, `migrate -t resolve` needs `--applied` or `--rolled-back`).
  - **rollback**: checks the URL and the connection before touching files, moves the removed migrations to `src/app/db/<db>/migrations-backup/<timestamp>/`, resets, and puts them back if the reset fails. Generated down SQL keeps quoted names, reverses the statement order, and lists what it cannot reverse as `-- NOT REVERSED:` comments. The plan is printed before the security code is asked; `--preview` asks for no code. A name that matches several migrations is refused (`matchMigration`: exact name first).
- **Exports**: `program` (mounted by `cli/kusto.ts` as `kusto db`) plus testable helpers (`buildExecuteArgs`, `generateSecurityCode`, `promptSecurityCode`, `checkSecurityConfirmation`, `getDatabaseDirs`, `getSchemaPath`, `cleanupClientSchemaFiles`, `getMigrationsPath`, `getMigrationDirectories`, `parseMigrationName`, `displayMigrations`, `validateMigrationTarget`, `generateRollbackSQL`, `getDatabaseEnvVarName`, `getDatabaseUrl`, `commandNeedsDatabaseUrl`, `createTempPrismaConfig`, `removeTempPrismaConfig`).

## Dependency direction

- **Outbound**: the `.js` generators depend only on Node built-ins (and `./fnCamelConvert`, `./generatedOutput`; `generate-injectable-types.js` also on `typescript`); they read `src/app/**` and `package.json` and write `.kusto/{generated,build}/*`. `kusto-db-cli.ts` depends on `@ext/moduleAliases`, `@ext/projectRoot`, `@lib/data/database/{dbNaming,databaseUrl}`, `@lib/config/envFiles`, `commander`, and the Prisma CLI (child process).
- **Inbound**: npm scripts (`generate`, `clean`, `db`, `build`), `@core/cli/kusto` (`kusto db`, `kusto generate`). `src/index.ts` imports `ensureGenerated.ts`; no core runtime module imports this folder.
- Generated files are do-not-edit: change the generator (or the `src/app` source) and regenerate.
