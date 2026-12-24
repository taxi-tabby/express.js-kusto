# data/database/ - Multi-DB Persistence Layer

The tier responsible for lifecycle management of multi-DB Prisma clients, the abstract repository base, distributed transaction handling, and the DB-folder-name → environment-variable conversion rule.

## Structure

```
database/
├── prismaManager.ts            # Multi-DB Prisma client singleton (lifecycle, driver adapters, reconnect, health)
├── reconnectingClient.ts       # The getWrap() proxy: which failed queries are re-sent, batch-transaction-safe promises
├── databaseErrors.ts           # Pure: connection-failure and retryable-transaction classification (SSOT)
├── baseRepository.ts           # Abstract repository base (this.client, transactions/batches)
├── repositoryManager.ts        # Loads repositories from the generated REPOSITORY_REGISTRY
├── transactionCommitManager.ts # Saga + compensating distributed transactions
├── prismaSchemaParser.ts       # Pure: the only schema.prisma text parser (SSOT)
├── databaseUrl.ts              # Which env var holds a database's URL (SSOT for server and CLI)
├── fieldTypeMap.ts             # One model's field-type map, derived from prismaSchemaParser
└── dbNaming.ts                 # Single source of truth (SSOT) for folder-name → env-var-name conversion
```

## Files

### `prismaManager.ts`
- **Responsibility**: Singleton that finds `{name}/` folders under `getAppDbBasePath()`, creates one Prisma client per database, and owns connect, reconnect, health and disconnect. All folder/schema/client paths go through `getAppDbBasePath()` (SSOT).
- **Paths**: inside the webpack bundle (`WEBPACK_BUILD === 'true'`) the DB base is `<__dirname>/src/app/db`, independent of the working directory; a production run of the source tree with a built `dist/server.js` uses `<cwd>/dist/src/app/db`; otherwise `<cwd>/src/app/db`. **DB-less services are supported**: a missing folder logs a `Warn` with the path, an empty one an `Info`, and both boot healthy with zero databases.
- **Boot**: `$connect()` plus `SELECT 1`, up to 3 tries 1s apart (the pg adapter's `$connect()` succeeds without contacting the server, so the ping is what proves reachability). An unreachable database logs an `Error` but **its client stays registered**: `CRUD()` calls `getWrap()` at route registration, and the client recovers on its own when the server returns. Never remove a client from the map because a ping failed.
- **Reconnect** (`reconnectDatabase(name): Promise<boolean>`): one shared in-flight reconnect per database. It pings the existing client (3s limit) and keeps it if it answers; otherwise it creates a new client and swaps only after that one answers. A replacement that fails is closed. 3 failures start a 30s cooldown. A client replaced because its ping only timed out (possibly a saturated pool) is closed 60s later, or on `disconnectAll()`, so queued queries can finish. `$extends`/`$on`/`$connect`/`$disconnect` run on the real client; an extended client has no reconnect.
- **Health**: `healthCheck()` pings every configured database in parallel (3s limit each); databases without a client count as `not-connected` in `overall`; zero databases is `healthy`. `getCachedHealth()` shares one check for 5s (used by `/healthz`). `isConnected(name)` means "a client is registered"; `getStatus().databases[].connected` is the result of the last ping (boot, reconnect or health check).
- **Driver adapters**: `postgresql` → `@prisma/adapter-pg`, `mysql` → `@prisma/adapter-mariadb` (`PrismaMariaDb(url)`), `sqlite` → `@prisma/adapter-better-sqlite3` (`PrismaBetterSqlite3({ url })`). The mysql and sqlite packages are optional and are loaded with `@ext/nodeRequire`, so a project without them still typechecks and bundles, and a bundle loads them from its own `node_modules`; never `import()` them. `@prisma/adapter-pg` is always installed and imported normally. A missing package produces an error with the install command; any other adapter error is rethrown unchanged; other providers are rejected by name.
- **Main exports**: `class PrismaManager` (`getInstance`, `initialize`, `disconnectAll`, `getClient` (async, raw client, **no** reconnection), `getClientSync` (raw), `getWrap` (reconnecting), `getAvailableDatabases`, `isConnected`, `getStatus`, `healthCheck`, `getCachedHealth`, `reconnectDatabase`, `getProviderForDatabase`, `getDatabaseProviders`, `getFieldTypeMap`), `const prismaManager` (singleton), `interface DatabaseConfig`, `interface DatabaseHealth`, `function listDatabaseFolders(dbPath)` (missing directory → `[]`), `function getAppDbBasePath(cwd?, bundleDir?)`, and `folderNameToEnvVarName` re-exported from `dbNaming`. `initialize()` may be called again after `disconnectAll()` (server restart).
  - `getFieldTypeMap(databaseName, modelName)`: returns the model's `Map<fieldName, {isList,kind,type}>` (or `null` on failure), parsed from the database's `schema.prisma` (read the same way as `getProviderForDatabase`, via `getAppDbBasePath()`) and cached per `db.model`. Delegates parsing to the pure `fieldTypeMap.buildFieldTypeMapFromSchema`. Consumed by the CRUD engine (`@lib/crud`) to validate that array operators (`all`/`elemMatch`/`size`) target scalar-list/Json fields only — a runtime-legal alternative to the dev-only `PrismaSchemaAnalyzer` (no `crud → devtools` edge). NOTE: it parses the `.prisma` text rather than the client's `_runtimeDataModel` because Prisma 7's runtime data model omits `isList` (it can't distinguish `String[]` from `String`); the schema file is the authoritative source and is copied into `dist` by the webpack build.
- **Dependencies**: `prismaSchemaParser`, `databaseUrl`, `reconnectingClient`, `fieldTypeMap`, `dbNaming` (all in this folder), `@lib/config/envFiles`, `@lib/types/generated-db-types`, `@ext/nodeRequire`, `@ext/util` (`withTimeout`), `@ext/winston`, `fs`/`path`.

### `reconnectingClient.ts`
- **Responsibility**: The proxy returned by `getWrap()`. On a connection failure it reconnects and re-sends (up to 3 times, 2s/3s/4.5s apart), but only what cannot run twice: `never-sent` failures for any query, `ambiguous` failures for reads only (`findUnique(OrThrow)`, `findFirst(OrThrow)`, `findMany`, `count`, `aggregate`, `groupBy`). Raw queries count as writes. `$transaction(callback)` is retried only for a `never-sent` failure before the callback started.
- **Promises**: queries return a lazy `PrismaPromise`-compatible object, not a plain Promise, so `$transaction([...])` and relation chaining (`findUnique(...).posts()`) work. A query nobody awaits starts itself on a microtask. A batch element that already started alone makes `$transaction([...])` throw instead of running it twice.
- **Main exports**: `function createReconnectingClient(source)`, `interface ReconnectingClientSource` (`current()`, `reconnect()`).
- **Dependencies**: `databaseErrors`, `@ext/winston`.

### `databaseErrors.ts`
- **Responsibility**: SSOT for "may this be sent again?". Pure; walks `cause` and `meta.driverAdapterError` from the outside in and reads Prisma codes, SQLSTATEs, Node codes, adapter `kind`s and three known `pg` messages.
- **Main exports**: `type ConnectionFailure` (`'never-sent' | 'ambiguous'`), `classifyConnectionFailure(error)` (or `null`), `isRetryableTransactionError(error)` (rolled-back failures: `P2034`, `P2028`, `40001`, `40P01`, `55P03`; message matching only on Prisma/driver errors, never on domain errors).
- **Dependencies**: None.

### `prismaSchemaParser.ts`
- **Responsibility**: The only parser of `schema.prisma` text (models, views, enums, datasource). Handles comments, strings containing braces, and multi-line attributes. Never write another regex over schema text; add what you need here. It reads the text because Prisma 7's runtime data model omits `isList`.
- **Main exports**: `parsePrismaSchema(content): PrismaSchemaSpec`, `findPrismaModel(schema, name)` (accepts `Post` and `post`), and the `PrismaFieldSpec`/`PrismaModelSpec`/`PrismaRelationSpec`/`PrismaDatasourceSpec`/`PrismaSchemaSpec`/`PrismaFieldKind` types.
- **Dependencies**: None.

### `databaseUrl.ts`
- **Responsibility**: Decides which environment variable holds a database's URL, for both the server and the `kusto db` CLI. Order: `url = env("NAME")` in the schema → `{FOLDER}__KUSTO_RDB_URL` → (legacy) `NAME` from a commented-out url line when the convention variable is empty; the last one is reported as `origin: 'commented-url'` and callers must log a warning.
- **Main exports**: `resolveDatabaseUrl(schemaContent, folderName, env?)`, `interface DatabaseUrlResolution`.
- **Dependencies**: `dbNaming`, `prismaSchemaParser`.

### `fieldTypeMap.ts`
- **Responsibility**: Summarizes one model's fields (`{ isList, kind, type }`) from `prismaSchemaParser`, so the CRUD engine can restrict array operators to scalar-list/Json fields without a `crud → devtools` edge. The model name may be written `Post` or `post`.
- **Main exports**: `interface FieldTypeInfo`, `function buildFieldTypeMapFromSchema(schemaContent, modelName): Map<string, FieldTypeInfo> | null` (`null`, never a throw, when the model is not found).
- **Dependencies**: `prismaSchemaParser`.

### `baseRepository.ts`
- **Responsibility**: The abstract base that app repositories (`src/app/repos/*`) extend. It enforces, in the constructor, that subclasses implement `getDatabaseName()`, and provides a type-safe Prisma client via `this.client` (= `PrismaManager.getWrap()`). It includes transaction/batch helpers.
- **Main exports**: `abstract class BaseRepository<T extends DatabaseNamesUnion>` (protected `getDatabaseName()`, protected get `client`, `getAsyncClient()`, `$createDistributedOperation()`, `$transaction()`, `$batchOperation()`, `$runDistributedTransaction()`), `interface DistributedTransactionOperation` (its type parameter accepts any `string`, because `DatabaseNamesUnion` is `never` in a DB-less project and this file must still compile there).
- **Dependencies**: `@lib/data/database/databaseErrors`, `@lib/data/database/prismaManager` (`prismaManager`/`PrismaManager`), `@lib/data/database/transactionCommitManager` (delegation of distributed transactions), `@lib/types/generated-db-types`, `@ext/winston`.
- **`$transaction()` error contract**: the value thrown to the caller is the **original error object** (class identity preserved, so `instanceof` on a domain error thrown inside the callback keeps working). `transactionId`/`attempts` are attached best-effort (a frozen error is thrown as-is); only non-`Error` primitives are wrapped in a new `Error`. Option `isExpectedError?: (e) => boolean` lets the caller opt in to lowering the failure log from `log.Error` to `log.Debug` for expected business rejections (the framework never guesses from the message). Covered by `tests/unit/repository/base-repository-transaction.test.ts`.
- **`$transaction()` retry**: `retryAttempts` (default 1) re-runs the callback only when `isRetryableTransactionError` says the transaction was rolled back; explicit `0` values for `maxWait`/`timeout`/`retryDelay` are honoured. A throwing `isExpectedError` counts as `false` and never replaces the original error.
- **`$batchOperation(operations, batchSize = 100)`**: one transaction per batch, not one overall. `batchSize` must be an integer >= 1 (`RangeError`). When a batch fails, `completedCount`/`completedResults` of the committed batches are attached to the thrown error.
- **Caution**: `$createDistributedOperation()`/`$runDistributedTransaction()` are unreliable due to Prisma connection pool limitations, so avoid using them (see CLAUDE.md).

### `repositoryManager.ts`
- **Responsibility**: Dynamically imports and instantiates every repository in the generated `REPOSITORY_REGISTRY` (injecting `PrismaManager` into the constructor) and provides lookup/reload by name. Singleton.
- **Boot failure**: a repository that throws during load or whose export is not a constructor does not abort the loop; every failure is collected (`stage: 'repository'`) and, if any, `initialize()` throws `BootFailure` at the end and stays uninitialized.
- **Main exports**: `class RepositoryManager` (`getInstance`, `initialize`, `getRepository`, `hasRepository`, `getLoadedRepositoryNames`, `reloadRepository`, `getStatus`), `const repositoryManager` (singleton).
- **Dependencies**: `@lib/data/database/prismaManager` (singleton for injection), `@lib/data/bootFailure` (`BootFailure`/`BootFailureItem`), `@lib/types/generated-repository-types` (`REPOSITORY_REGISTRY`/`RepositoryName`/`GetRepositoryType`), `@ext/winston`.

### `transactionCommitManager.ts`
- **Responsibility**: A distributed transaction executor based on the Saga pattern + compensating transactions. Because true 2PC is impossible given Prisma connection pool constraints, it operates in the order Phase 1 (side-effect-free validation) → Phase 2 (sequential commit) → compensation on failure. Compensation runs in the exact reverse of the commit order (priority, then input order), and a participant's own `timeout` wins over `commitTimeout`. The `prepareTimeout` timer is cleared as soon as Phase 1 settles. It guarantees eventual consistency and Durability, but Atomicity/Isolation are only partially guaranteed.
- **Main exports**: `class TransactionCommitManager` (`executeDistributedTransaction`), `enum TransactionState`, `interface TransactionParticipant`, `interface TransactionCommitOptions`, `interface TransactionCommitResult`.
- **Dependencies**: `@lib/data/database/prismaManager` (`PrismaManager` injection), `@lib/types/generated-db-types`, `@ext/util` (`withTimeout`), `@ext/winston`. It is instantiated and used by `baseRepository`.

### `dbNaming.ts`
- **Responsibility**: The single source of truth (SSOT) for converting a DB folder name into its connection environment-variable name. It inserts `_` at camelCase/PascalCase boundaries, converts to UPPER_SNAKE, and then appends the `__KUSTO_RDB_URL` suffix (e.g., `myDatabase` → `MY_DATABASE__KUSTO_RDB_URL`). Separated out as a dependency-free module, it is imported by both `prismaManager` (runtime) and the CLI (`kusto-db-cli`).
- **Main exports**: `function folderNameToEnvVarName(folderName: string): string`.
- **Dependencies**: None (a pure function with no external dependencies). `prismaManager` re-exports it.

## Import note

The canonical import path is of the form `@lib/data/database/<file>` (single `@lib` root, only the path deepened).
Example: `@lib/data/database/prismaManager`, `@lib/data/database/baseRepository`.

- Inbound: app repositories (`src/app/repos/*`) extend `baseRepository`, and `RepositoryManager`/`KustoManager` (`@lib/data/di`) consume `prismaManager`·`repositoryManager`. `Core` initialization calls them in the order `PrismaManager → RepositoryManager`.
- Outbound: depends only on generated types (`@lib/types/generated-*`), env file loading (`@lib/config/envFiles`) and logging (`@ext/winston`). It does not back-reference the higher routing/DI/documentation tiers. `dbNaming` is the lowest (dependency-free) module within this tier.
