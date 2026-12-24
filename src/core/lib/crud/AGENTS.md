# crud/ - CRUD engine (JSON:API v1.1)

Generates the JSON:API endpoints behind `router.CRUD(db, model, options)`. User-facing behaviour is documented in `docs/06-crud-router.md`; the option types live on `ExpressRouter.CRUD`.

## Structure

```
crud/
├── crudRouteBuilder.ts        # Which routes exist, and request -> rules -> response order
├── crudRuntime.ts             # One CRUD() call resolved: keys, query parsing, scope, soft delete, single-row lookup
├── crudFieldPolicy.ts         # Which fields/relations a client may name (include/select/filter/sort) and which serializers guard a path
├── crudWrites.ts              # Shared write pipeline: check -> validate -> before hook -> execute -> after hook
├── crudAtomic.ts              # POST /atomic on top of the write pipeline
├── crudResponses.ts           # Documents, links, pagination, related/linkage responses
├── crudResponseSerializer.ts  # User serializers (pick/omit/function) on raw rows
├── crudErrorResponse.ts       # The single exit for CRUD errors
├── crudHelpers.ts             # Query parser, Prisma query builder, JSON:API transformer, JSON:API types
├── crudModelGraph.ts          # schema.prisma facts: fields, relations, keys, foreign keys
├── crudClientError.ts         # Brand for CRUD-authored 4xx
├── crudConstants.ts           # Default names, limits, action list
├── primaryKeyParsers.ts       # Pure id parsers
└── jsonApiConstants.ts        # JSON:API media types and version
```

## Rules this tier must keep

- **One rule, every entrance.** Relation reads are `show`; relationship writes are `update`; `/atomic` runs each operation as its own action. All go through `CrudRuntime` and `crudWrites`, so never call the model directly from a new route.
- **Relations are not a side door.** Soft-deleted rows disappear from list relations and `scope` applies wherever a path returns to the root model (`relationGuard` in Prisma `where`, `hideOutOfScope` for to-one).
- **Writes end inside the scope.** With `scope`, create/update run in a transaction and the stored row is re-checked (`assertStoredInScope`: 403 and rollback), hook-produced values included. Same-model links to rows outside the scope are refused (422), also through a foreign key attribute, and re-checked inside the write transaction, (`assertTargetsInScope`). A missing target must get the same answer as a hidden one, in kind and in order: `/atomic` therefore checks targets only at write time (`inBatch`), and a foreign key violation is mapped by `explainReference`; list replacement leaves unseen links alone, decided inside the write transaction (`replaceVisible`, `softReplace`).
- **Function serializers see full rows.** `select` is applied after them (`projection`).
- **Hooks run only for reachable rows** (`assertReachable`).
- **Hidden means unusable.** A field removed by a serializer must not be usable in filter or sort, and is rejected with the same sentence as a missing field.
- **Client values are values.** Objects from the client never reach Prisma as nested writes or operators. Hook-produced data is trusted.
- **Schema, not shape.** Types, relations and ids come from `CrudModelGraph`. Shape-based guessing remains only for the case where `schema.prisma` cannot be read (`policy.hasSchema === false`).
- **Throw, do not send.** Handlers throw; `sendCrudError` answers. Register with `router.<verb>(path, ...)`, never `router.route()`: `WITH()` wraps the verb methods.

## Files

### crudRouteBuilder.ts
- `class CrudRouteBuilder` — `build(databaseName, modelName, options?)`; everything else is private.
- `type CrudBuilderContext` — alias of `RouterContext` (`@lib/http/routing/expressRouter`).
- `assertPagination(page, maxPageSize)` — 400 when paging is missing or invalid.
- `GET /:id/:relationName` calls `next('route')` for names that are not exposed relations, so later user routes such as `/:id/stats` still work.
- Also registers OpenAPI docs per route and the CRUD schema (`schemaRegistry.registerSchema`, which gates itself).

### crudRuntime.ts
- `class CrudRuntime` — `parseId`, `idFrom`, `parseQuery` (parse + policy + default includes), `relationGuard`, `readShape`, `projection`, `includedPaths`, `scope` (cached per request), `hideOutOfScope`, `assertReachable`, `whereId`, `aliveCondition`, `includesDeleted`, `explainMiss` (P2025 -> 404/410), `findForShow` (soft delete -> `beforeShow` -> `scope`).
- `interface CrudOptions` (untyped mirror of the public options), `type Where`.
- `scope()` returning a non-object or a condition containing `undefined` throws (500): Prisma drops `undefined` and would widen the scope.

### crudFieldPolicy.ts
- `class CrudFieldPolicy` — `enforce(params)`, `serializersFor(path)`, `isRelationExposed(path)`, `modelAt(path)`, `selectedRelations(select)`, `hasSchema`.
- Every `serializeIncludes` entry for the same model applies, plus the root serializer when the path returns to the root model, then the exact entry. An exact `pick` stands alone.
- Without a schema, a router that uses serializers opens only relation paths that have their own entry.
- Function serializers are opaque: filter/sort then requires `allowedFilters`/`allowedSorts`.

### crudWrites.ts
- `prepareCreate/Update/Destroy/Recover/RelationChange(rt, req, ...)` return a `PreparedWrite` (`execute(tx)`, `explain(error)`, `after(result)`, `needsTransaction`); `runWrite` executes one.
- `assertResource(data, urlId?)`, `validateRequest(rt, action, req)`, `type RelationChange`.
- Replacing a list relation under soft delete marks removed children and restores returned ones, only when the child model has the field and owns the foreign key.

### crudAtomic.ts
- `atomicHandler(rt, ctx, enabledActions)` — parses all operations, checks actions, runs middleware/validation/before hooks per operation with a derived request, executes in one transaction, then runs after hooks.

### crudResponses.ts
- `resourceDocument`, `resourceObject`, `collectionDocument`, `relatedDocument`, `linkageDocument`, `baseUrlOf`.

### crudResponseSerializer.ts
- `applyPolicySerializers(data, policy, req, primaryKey, path?)` — schema-aware, walks loaded relations, always keeps key fields.
- `applyCrudSerializers(data, root, includes, req, opts)` — path-keyed fallback used without a schema.

### crudErrorResponse.ts
- `sendCrudError(res, error, req, source?)`, `formatCrudError(...)`, `class CrudValidationError` (422, one error per field).
- Status comes from `HttpRejection`, then a valid `statusCode`, then the Prisma mapping. Only `CrudClientError` and `HttpRejection` keep their 4xx sentence outside development; every 5xx sentence is masked.

### crudHelpers.ts
- `CrudQueryParser` (`parseQuery`, `validateIncludes`, `mergeDefaultIncludes`, `isIncludePathAllowed`), `PrismaQueryBuilder` (`buildFindManyOptions`, `buildIncludeOptions`, `buildSelectOptions`), `CrudResponseFormatter.createPaginationMeta`, `JsonApiTransformer`, and the JSON:API types.
- With a `FieldResolver`, filter values convert by schema type only, and an existing field name wins over an operator suffix (`checked_in`). With a graph, list relations become `some` and conditions that collide move into `AND`.
- `like`/`ilike` are literal substring matches (unescaped `%` is 400). `present`/`blank`/`exists` test NULL only; on required fields they are resolved without Prisma. `regex` and `size` other than 0 are 400. Array operators need a scalar list or Json field.

### crudModelGraph.ts
- `class CrudModelGraph` — `fields`, `field`, `relation`, `relationTarget`, `primaryKeys`, `identityOf` (composite keys joined with `:`), `childForeignKey`, `sameModel`. Source: `prismaManager.getFieldTypeMap`.

### crudClientError.ts
- `class CrudClientError(message, statusCode = 400, code?, source?)`, `isCrudClientError`, `interface CrudErrorSource`. Not exported from `@core`; application code throws `HttpRejection`.

### primaryKeyParsers.ts
- `parseUuid`, `parseString`, `parseInt_` and `parseBigInt` (whole integers only), `parseIdSmart` (guess), `isUuid`, `UUID_REGEX`, `getSmartPrimaryKeyParser(primaryKey, field?)` (by schema type; guesses only without one).

### crudConstants.ts, jsonApiConstants.ts
- Leaf constants: default primary key, soft-delete field, page sizes, atomic limit, action list; media types and JSON:API version.

## Dependency direction

- **Inbound**: `@lib/http/routing/expressRouter` creates `CrudRouteBuilder`; other tiers use `jsonApiConstants`.
- **Outbound**: `@lib/data/database`, `@lib/http/{validation,serialization,errors}`, `@lib/config`, and `@lib/devtools/{documentation,schema-api}` for development-only registration.
- **Intra-tier**: `crudRouteBuilder` -> `crudAtomic` -> `crudWrites`/`crudResponses` -> `crudRuntime` -> `crudFieldPolicy` -> `crudHelpers`/`crudModelGraph` -> leaves (`crudClientError`, constants, parsers).
