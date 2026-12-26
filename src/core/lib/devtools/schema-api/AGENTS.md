# schema-api/ - CRUD Schema Introspection API (ENABLE_SCHEMA_API)

A sub-tier that reads the Prisma schema to register and query CRUD schema information. It provides the `/api/schema/*` endpoints and is enabled only when `NODE_ENV` is exactly `development` **and** `ENABLE_SCHEMA_API=true`. The analysis results (`PrismaModelInfo`, etc.) are shared by both the CRUD router and the `documentation/` tier.

## Structure

```
schema-api/
├── crudSchemaTypes.ts      # constants (CRUD_ACTIONS/PRISMA_TYPE_MAPPING) + all schema interfaces
├── prismaSchemaAnalyzer.ts # reads the schema embedded in a Prisma client (CRUD+docs source)
├── crudSchemaRegistry.ts   # CRUD schema register/query singleton registry + enablement gate
├── schemaApiRouter.ts      # /api/schema GET endpoint Express router (dev-only)
└── schemaApiSetup.ts       # helper that mounts the router on the Express app (prevents duplicate registration)
```

## Files

### crudSchemaTypes.ts
- **Role**: The source of constants and types for the whole tier. A pure definition file (no runtime dependencies).
- **Main exports**: Constants `CRUD_ACTIONS` (`index`/`show`/`create`/`update`/`destroy` — excluding `recover`), `PRISMA_TYPE_MAPPING` (Prisma → JS types). Interfaces `PrismaFieldMetadata`, `PrismaRelationInfo`, `PrismaIndexInfo`, `PrismaModelInfo`, `CrudEndpointInfo`, `CrudSchemaInfo`, `SchemaApiResponse<T>`, `AllSchemasResponse`.
- **Dependencies**: `@lib/crud/crudConstants` (re-exports `CRUD_ACTIONS`).

### prismaSchemaAnalyzer.ts
- **Role**: Provides model/field/relation/enum metadata (`PrismaModelInfo`) for one database. Prisma 7's `_runtimeDataModel` lacks list/required/key/enum facts, so the analyzer parses the `schema.prisma` text embedded in the client (`_engineConfig.inlineSchema`) with `parsePrismaSchema`. Relation kind and inverse come from both sides of the relation, never from names; each relation also carries the primary key fields of its target (`targetPrimaryKey`). `getModel()` accepts the model name and the client property name (`PostTag`/`postTag`). Per-DB-name instance cache.
- **Main exports**: `PrismaSchemaAnalyzer` (class — `getInstance()`/constructor, `getDatabaseName()`/`getAllModels()`/`getModel()`/`hasModel()`/`getPrimaryKeyField()`/`getRequiredFields()`/`getUpdatableFields()`/`getJsonFields()`/`isEnumType()`/`getEnumValues()`/`clearCache()`), `isRequiredOnCreate(field)`.
- **Dependencies**: `@lib/data/database/prismaSchemaParser`, `@ext/winston` (`log`), `crudSchemaTypes`. The Prisma client is received across an `any` boundary.

### crudSchemaRegistry.ts
- **Role**: A singleton that joins `CRUD()` registrations with analyzers **at read time**, so the two may arrive in any order and the mounted path is the real one. `isSchemaApiEnabled()` is the tier's single gate and is evaluated on every call. Registration copies the caller's options (never mutates `only`). Models without `CRUD()` appear with their structure only (`isAutoRegistered`, no actions, empty `basePath`). Allowed filters/sorts follow the CRUD options, else the schema and `serialize`. Allowed includes (plus `defaultIncludes`) and attributes are only what the options name; `'all'` expands from the schema. Also converts to the TypeORM-compatible format.
- **Main exports**: `CrudSchemaRegistry` (singleton class — `getInstance()`, `isSchemaApiEnabled()`, `autoRegisterAllModels(analyzer, databaseName?)`, `registerSchema(databaseName, modelName, basePath | () => basePath, options?, analyzer?)`, `getAllSchemas()`/`getSchema()`/`getSchemasByDatabase()`, `hasSchema()`/`hasModelInAnyDatabase()`, `getRegisteredModelNames()`/`getSchemaCount()`, `getTypeOrmCompatibleSchema(databaseName?, modelName?)`, `getAutoRegisteredSchemas()`/`getManualRegisteredSchemas()`, `clearAllSchemas()`/`debugRegisteredSchemas()`), `CrudRegistrationOptions` (interface).
- **Dependencies**: `crudSchemaTypes`, `prismaSchemaAnalyzer`, `@lib/crud/crudConstants` (`CRUD_ACTIONS_WITH_RECOVER`, `ALLOW_ALL`, `AllowList`), `@lib/config/environmentLoader` (`isDevelopmentEnvironment`), `@ext/util` (`createPaginationCursor`), `@ext/winston` (`log`).

### schemaApiRouter.ts
- **Role**: The Express router defining the `/api/schema/*` GET endpoints. It applies the enablement gate + localhost restriction via `developmentOnlyMiddleware` (the localhost check uses `isLocalRequest` from `@lib/devtools/monitor/monitorSetup` — the raw socket peer with exact matching, never `req.ip`, which may come from a trusted header or `trust proxy` — and no forwarding headers; `SCHEMA_API_ALLOW_REMOTE=true` lifts it), and responds with the schema list/detail/stats/health/help from the registry. List and detail answer in the TypeORM-compatible format, `?format=raw` in the internal one. Routes: `/`, `/databases`, `/database/:databaseName`, `/database/:databaseName/:modelName`, `/:databaseName/:modelName`, `/auto-registered`, `/manual-registered`, `/meta/health`, `/meta/help`, `/meta/stats`. The param-reading handlers type their request as `Request<{ databaseName: string; modelName?: … }>` (Express 5 types widen untyped `req.params` values to `string | string[]`).
- **Main exports**: `SchemaApiRouter` (class — sets up routes in the constructor, returns the Express `Router` via `getRouter()`).
- **Dependencies**: `express`, `@lib/devtools/schema-api/crudSchemaRegistry`, `@lib/devtools/monitor/monitorSetup` (`isLocalRequest`), `@ext/winston` (`log`), `@lib/http/errors/errorCodes` (`ERROR_CODES`).

### schemaApiSetup.ts
- **Role**: A helper that mounts `SchemaApiRouter` on the Express app. It delegates the enablement decision to `CrudSchemaRegistry.isSchemaApiEnabled()`, prevents duplicate registration with a static flag, and prints a registration log.
- **Main exports**: `SchemaApiSetup` (static class — `registerSchemaApi(app, basePath='/api/schema')`, `isSchemaApiRegistered()`, `resetRegistrationState()`).
- **Dependencies**: `express` (`Application`), `@lib/devtools/schema-api/schemaApiRouter`, `@lib/devtools/schema-api/crudSchemaRegistry`, `@ext/winston` (`log`).

## Import

The canonical import path is `@lib/devtools/schema-api/<file>` (single `@lib` root, deepened path). Write intra-folder cross-references the same way (no relative paths).

**Layering direction**:
- **Inbound**: `src/core/Core.ts` (at bootstrap, `SchemaApiSetup.registerSchemaApi` + `CrudSchemaRegistry.autoRegisterAllModels`), the CRUD router (analyzes models via `PrismaSchemaAnalyzer`), `@lib/devtools/documentation/*` (`dmmfToOpenApi`/`jsonApiSchemas`/`syncSchemas` consume `PrismaSchemaAnalyzer`·`crudSchemaTypes`).
- **Outbound**: Depends only on `@lib/data/database/prismaSchemaParser`, `@lib/crud/crudConstants`, `@lib/config/environmentLoader`, `@ext/util`, `@ext/winston`, `@lib/http/errors/errorCodes`, and the sibling `@lib/devtools/monitor/monitorSetup` (`isLocalRequest`, shared loopback gate). **This tier does not depend on the `documentation/` tier (one-way — documentation → schema-api).**
- **Internal dependency graph**: `crudSchemaTypes` (type source) ← `prismaSchemaAnalyzer` ← `crudSchemaRegistry` ← `schemaApiRouter` ← `schemaApiSetup`.
