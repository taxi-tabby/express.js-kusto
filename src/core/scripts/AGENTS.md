# scripts/ - Build / Codegen / DB CLI Tooling

Standalone operator-facing scripts run by npm scripts, the `kusto` CLI, and the build. They generate the framework's derived type files and build-time maps, clean temporary output, and implement the database CLI (`kusto db`). None of them is part of the server runtime graph (except that the build bundles the maps they generate).

Because it is operator-facing terminal output, this folder is **exempt** from the runtime log conventions: `console.*`, emoji and Korean are allowed (do not normalize them).

## Structure

```
scripts/
├── generate.js                   # orchestrator: runs the generators below (base set, or + build set with --build)
├── generate-db-types.js          # src/app/db/*            -> src/core/lib/types/generated-db-types.ts
├── generate-injectable-types.js  # src/app/injectable/**   -> src/core/lib/types/generated-injectable-types.ts
├── generate-repository-types.js  # src/app/repos/**        -> src/core/lib/types/generated-repository-types.ts
├── generate-routes-map.js        # (build) src/app/routes/** -> src/core/tmp/routes-map.ts (static imports for webpack)
├── generate-extensions-map.js    # (build) src/app/extensions/*.ts -> src/core/tmp/extensions-map.ts
├── build-routes.js               # (build) prints the route files that will be bundled (informational)
├── clean-tmp.js                  # removes src/core/tmp/ (end of `npm run build`)
├── fnCamelConvert.js             # shared camelCase/PascalCase conversion for the type generators
└── kusto-db-cli.ts               # `kusto db` / `npm run db` — Prisma management CLI (commander program)
```

## Files

### generate.js
- **Responsibility**: `npm run generate` / `kusto generate`. Runs `generate-db-types`, `generate-injectable-types`, `generate-repository-types` (each via `node <script>`); with `--build` also `generate-routes-map`, `generate-extensions-map`, `build-routes`. Exits 1 on the first failure.

### generate-db-types.js
- **Responsibility**: scans `src/app/db/` folders and writes `generated-db-types.ts` (DB name union + client type map). An empty DB list is valid (DB-less service: `DatabaseNamesUnion = never`, no client imports).
- **Exports** (CommonJS): `generateDatabaseTypes`, `buildDatabaseTypesContent` (pure content builder).

### generate-injectable-types.js
- **Responsibility**: scans `src/app/injectable/` for `*.module.ts`, `*.middleware.ts`, `*.middleware.interface.ts` and writes `generated-injectable-types.ts` (path -> camelCase identifiers, middleware param mapping).
- **Exports**: `generateInjectableTypes`. **Depends on**: `./fnCamelConvert`.

### generate-repository-types.js
- **Responsibility**: scans `src/app/repos/` for `*.repository.ts` and writes `generated-repository-types.ts`.
- **Exports**: `generateRepositoryTypes`. **Depends on**: `./fnCamelConvert`.

### generate-routes-map.js
- **Responsibility**: build-time only. Writes `src/core/tmp/routes-map.ts`, a virtual file system of static imports of every `route.ts` / `middleware.ts`, so the webpack bundle can load routes without a runtime fs scan (consumed by `@lib/http/routing/loadRoutes_V6_Clean` in build mode).

### generate-extensions-map.js
- **Responsibility**: build-time only. Writes `src/core/tmp/extensions-map.ts` statically importing each activation file in `src/app/extensions/` (same pattern as routes-map; consumed by `@lib/extensions/loadExtensions` in build mode).
- **Exports**: `generateExtensionsMap`, `buildExtensionsMapContent`, `resolveImportSpecifiers`, `isExtensionFile`.

### build-routes.js
- **Responsibility**: build-time informational step; lists the source route files that will be bundled via routes-map.

### clean-tmp.js
- **Responsibility**: `npm run clean` — deletes `src/core/tmp/` (generated maps) after the webpack build.

### fnCamelConvert.js
- **Responsibility**: word-aware camelCase/PascalCase conversion (acronym detection, compound splitting) — the single naming rule shared by the injectable and repository generators.
- **Exports**: `analyzeWordType`, `smartSplit`, `toCamelCase`, `toPascalCase`.

### kusto-db-cli.ts
- **Responsibility**: the Prisma management CLI. Registers module aliases first, then defines commands `studio`, `list`, `generate`, `migrate`, `rollback`, `pull`, `push`, `seed`, `execute`, `validate`, `version`, `debug`, `help` over the per-folder databases in `src/app/db/`. Dangerous operations require a typed security code; `execute` passes user SQL via stdin, never through a shell string. DB URLs resolve through `folderNameToEnvVarName` (`@lib/data/database/dbNaming`) or the schema's `url = env(...)`; a temporary `prisma.config.ts` is written per invocation and removed afterwards.
- **Exports**: `program` (mounted by `cli/kusto.ts` as `kusto db`) plus testable helpers (`buildExecuteArgs`, `generateSecurityCode`, `promptSecurityCode`, `checkSecurityConfirmation`, `getDatabaseDirs`, `getSchemaPath`, `cleanupClientSchemaFiles`, `getMigrationsPath`, `getMigrationDirectories`, `parseMigrationName`, `displayMigrations`, `validateMigrationTarget`, `generateRollbackSQL`, `extractTableName`, `extractAlterAddColumn`, `extractIndexName`, `getDatabaseEnvVarName`, `getDatabaseUrl`, `commandNeedsDatabaseUrl`, `createTempPrismaConfig`, `removeTempPrismaConfig`).

## Dependency direction

- **Outbound**: the `.js` generators depend only on Node built-ins (and `./fnCamelConvert`); they read `src/app/**` and write `src/core/lib/types/generated-*.ts` or `src/core/tmp/*`. `kusto-db-cli.ts` depends on `@ext/moduleAliases`, `@lib/data/database/dbNaming`, `commander`, `dotenv`, and the Prisma CLI (child process).
- **Inbound**: npm scripts (`generate`, `clean`, `db`, `build`), `@core/cli/kusto` (`kusto db`, `kusto generate`). No runtime module imports this folder; the runtime consumes only the files these scripts generate.
- Generated files are do-not-edit: change the generator (or the `src/app` source) and regenerate.
