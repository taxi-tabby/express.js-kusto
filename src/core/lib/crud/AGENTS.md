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

- **Nothing opens unasked.** `CRUD()` without `only` or `except` throws at boot (`getEnabledActions`) and fails type checking (`CrudActionChoice`). So does opening `create`/`update` without `allowedAttributes` (`assertAttributesChosen`; with `except` only the boot check sees it), and an action that returns rows (`ROW_ACTIONS`) without a valid `serialize` (`assertFieldsChosen`). Every relation opened by `allowedIncludes`/`defaultIncludes`, prefixes included, needs its fields chosen in `serializeIncludes` (`checkRelations` at boot; one entry per model is enough and the root model is covered by `serialize`). Relations are closed unless `allowedIncludes` or `defaultIncludes` names them, and `include_deleted` unless `allowIncludeDeleted` allows it. `'all'` (`ALLOW_ALL`) is the only way to open everything: compare with it before calling `.includes()`, which also exists on strings.
- **A committed write is a success.** Nothing after the commit may turn the answer into an error: after hooks go through `finishWrite` and building the response through `savedDocument`, both of which log a failure instead of throwing. The answer then keeps its status and carries only the identifier (or, for writes that normally answer 204, becomes 200 with `meta` only: `sendEmpty`), since the hook or serializer that failed may have been the one to hide fields.
- **One rule, every entrance.** Relation reads are `show`; relationship writes are `update`; `/atomic` runs each operation as its own action. All go through `CrudRuntime` and `crudWrites`, so never call the model directly from a new route.
- **Relations are not a side door.** Soft-deleted rows disappear from list relations and `scope` applies wherever a path returns to the root model (`guarded` puts `relationGuard` in Prisma `where` after the before hook, since a hook may replace `include`; `hideOutOfScope` for to-one).
- **Writes end inside the scope.** With `scope`, create/update run in a transaction and the stored row is re-checked (`assertStoredInScope`: 403 and rollback), hook-produced values included. The row is identified by its schema keys (`storedRow`), because a `primaryKey` option field may be null. Same-model links to rows outside the scope are refused (422) inside the write transaction (`assertTargetsInScope`); so is every self reference the client decides, whether by attribute or by a relationship that shares a column (`sentSelfReferences`, checked before the write so that a unique or not-found error cannot reveal the row, and again on the stored row). A missing row must get the same answer as a hidden one, in kind and in order: single routes answer 404 first (`assertReachable`), `/atomic` checks rows and targets only at write time (`created`, the ids earlier operations create, is what marks a batch), and `explainReference` maps a foreign key violation whose target could not be known beforehand. List replacement leaves unseen links alone, decided by the database inside the write transaction (`detachChildren`, `replaceVisible`, `softReplace`) and never by comparing key values in JS: a parsed key and a driver key may differ in type. A link silently detaches the row that currently holds the target (one-to-one, or a list whose foreign key is on the related model): a hidden holder makes the link 422 (`currentHolders`), and clearing leaves it alone (`detachChildren`).
- **Function serializers see full rows.** `select` is applied after them (`projection`).
- **Hooks run only for reachable rows** (`assertReachable`; in a batch a row that is hidden or missing at that point skips its before hook and, if there is such a hook, fails with 404 when written, even if an earlier operation has moved it into the scope; an id that an earlier `add` creates, `PreparedWrite.createdId`, gets its hook).
- **Hidden means unusable.** A field removed by a serializer must not be usable in filter or sort, and is rejected with the same sentence as a missing field.
- **Client values are values.** Objects from the client never reach Prisma as nested writes or operators. Hook-produced data is trusted.
- **One row, one id.** A root-model row is identified by the router's `primaryKey` on every path: responses (`ResourceSchema.rootKey`), selected identity fields (`addIdentity`), serializer-protected keys (`identityFields`) and relationship targets (`linkKey`). The schema key is then an ordinary field that a serializer can hide; it stands in only for rows whose `primaryKey` is null.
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
- `class CrudRuntime` — `parseId`, `idFrom`, `parseQuery` (parse + policy + default includes), `relationGuard`, `readShape`, `projection`, `includedPaths`, `scope` (cached per request), `hideOutOfScope`, `assertReachable`, `whereId`, `aliveCondition`, `includesDeleted`, `explainMiss` (P2025 -> 404/410), `findForShow` (soft delete -> `beforeShow` -> `scope`), `linkKey(model)` (the field a relationship target is addressed by; undefined for composite keys).
- `guarded(find, guard)` is combined (`AND`) with a relation `where` set by a hook and never mutates the hook's object, which may be shared between requests. A hook's `_count` is limited the same way. Call it after `beforeIndex`/`beforeShow`.
- `interface CrudOptions` (untyped mirror of the public options), `type Where`.
- `scope()` returning a non-object or a condition containing `undefined` throws (500): Prisma drops `undefined` and would widen the scope.

### crudFieldPolicy.ts
- `class CrudFieldPolicy` — `enforce(params)`, `serializersFor(path)`, `isRelationExposed(path)`, `modelAt(path)`, `selectedRelations(select)`, `hasSchema`, `isKeyedRoot(model)`, `identityFields(model)`.
- `unchosenRelations()` lists opened paths whose fields nobody chose (boot error; with `allowedIncludes: 'all'` it walks every model the schema connects, hidden or too deep ones included, since visibility differs per path), `unreachableIncludes()` the listed paths that a `pick`/`omit` or a wrong name keeps out of responses (boot warning).
- `rootSerializer`/`includeSerializers` are the options without `'all'`, which filters nothing: use these, never `options.serialize`. An `'all'` entry does not bring back what another entry for the same model hides.
- Every `serializeIncludes` entry for the same model applies, plus the root serializer when the path returns to the root model, then the exact entry. An exact `pick` stands alone.
- Without a schema, only relation paths with their own entry are open, and `select` is refused because a name may be a relation, unless `serializeIncludes` is `'all'`. Any `'all'` for relations counts only while no serializer hides anything (`trustsAll`): a path may lead back to a model another entry protects, and without a schema nobody can tell.
- A relation that only a before hook adds is unknown at boot. With `includeMerge` it is returned unfiltered unless a serializer covers its model or the root `pick` drops it.
- Function serializers are opaque: filter/sort then requires `allowedFilters`/`allowedSorts`.

### crudWrites.ts
- `prepareCreate/Update/Destroy/Recover/RelationChange(rt, req, ...)` return a `PreparedWrite` (`execute(tx)`, `explain(error)`, `after(result)`, `needsTransaction`); `runWrite` executes one and `finishWrite` runs its after hook, both returning `SavedWrite` (`row`, `stored`, `afterFailed`).
- `assertResource(data, urlId?)`, `validateRequest(rt, action, req)`, `type RelationChange`.
- `unifyForeignKeys`: Prisma refuses a scalar foreign key next to a to-one `connect`, so when the client or a before hook sets any foreign key, the engine's own to-one writes become foreign keys too, inside the write transaction: the target row is read, so composite keys, references to non-key fields, missing targets (404) and one-to-one takeover behave as `connect` does. It also runs when a relation shares a column with another one or references a nullable field, since `connect` checks neither (disagreement or an empty referenced value is 422). A foreign key set entirely by a hook wins; one set partly and disagreeing with the target is 422, never mixed column by column. Clearing keeps columns that are required or shared with another relation (`clearedKeys`); nested writes authored by the hook are left alone. An attribute and a relationship that disagree on the same key are 422 (`assertSameTarget`).
- `savingScope`: detaching runs before the row itself is saved, and the save always carries `scope`. Only when `scope` names the detached relation, which may push the row out by itself, does the save also accept the row with exactly the column values this transaction read inside `scope`. Never save by id alone: that would take back a row another request has just moved away.
- `detachChildren`: removes children that own the foreign key with `updateMany` where Prisma's `set`/`disconnect` would clear shared columns, detach unseen rows, or fail on an empty required one-to-one. `replaceVisible` covers same-model many-to-many lists.
- `beforeWrite`: hooks get copies of the engine's relationship writes; equal content coming back (even deep-copied) is still the engine's and keeps its protections, anything changed (even in place) is authored by the hook (`untouched`).
- `assertSameKey`: a relationship whose foreign key contains `primaryKey` cannot change that key (422).
- Replacing a list relation under soft delete marks removed children and restores returned ones, only when the child model has the field and owns the foreign key.

### crudAtomic.ts
- `atomicHandler(rt, ctx, enabledActions)` — parses all operations, checks actions, runs middleware/validation/before hooks per operation with a derived request, executes in one transaction, then runs every after hook, even when one fails, and only then builds the results.

### crudResponses.ts
- `resourceDocument`, `resourceObject`, `savedDocument`, `AFTER_COMMIT_FAILED`, `collectionDocument`, `relatedDocument`, `linkageDocument`, `baseUrlOf`.

### crudResponseSerializer.ts
- `applyPolicySerializers(data, policy, req, primaryKey, includeMerge?, path?)` — schema-aware, walks loaded relations, always keeps the identity field (not in objects merged by `includeMerge`, which carry no id; relation routes pass `false`).
- `applyCrudSerializers(data, root, includes, req, opts)` — path-keyed fallback used without a schema.

### crudErrorResponse.ts
- `rejectFormBody(req)` — 415 for form and `text/*` bodies, which another site can send with cookies and without a preflight. Used by create/update routes and `/atomic`; a body-less recover cannot be covered.
- `sendCrudError(res, error, req, source?)`, `formatCrudError(...)`, `class CrudValidationError` (422, one error per field).
- Status comes from `HttpRejection`, then a valid `statusCode`, then the Prisma mapping. Only `CrudClientError` and `HttpRejection` keep their 4xx sentence outside development; every 5xx sentence is masked.

### crudHelpers.ts
- `CrudQueryParser` (`parseQuery`, `validateIncludes`, `mergeDefaultIncludes`, `isIncludePathAllowed`), `PrismaQueryBuilder` (`buildFindManyOptions`, `buildIncludeOptions`, `buildSelectOptions`), `CrudResponseFormatter.createPaginationMeta`, `JsonApiTransformer`, and the JSON:API types.
- With a `FieldResolver`, filter values convert by schema type only, and an existing field name wins over an operator suffix (`checked_in`). With a graph, list relations become `some` and conditions that collide move into `AND`.
- `like`/`ilike` are literal substring matches (unescaped `%` is 400). `present`/`blank`/`exists` test NULL only; on required fields they are resolved without Prisma. `regex` and `size` other than 0 are 400. Array operators need a scalar list or Json field.

### crudModelGraph.ts
- `class CrudModelGraph` — `fields`, `field`, `relation`, `relationTarget`, `primaryKeys`, `identityOf` (composite keys joined with `:`), `childForeignKey`, `sameModel`, `opposite` (the other side of a relation), `crossesNullable` (a sort through an optional relation cannot use `page[cursor]`: Prisma's cursor condition drops rows). Source: `prismaManager.getFieldTypeMap`.

### crudClientError.ts
- `class CrudClientError(message, statusCode = 400, code?, source?)`, `isCrudClientError`, `interface CrudErrorSource`. Not exported from `@core`; application code throws `HttpRejection`.

### primaryKeyParsers.ts
- `parseUuid`, `parseString`, `parseInt_` and `parseBigInt` (whole integers only; `parseBigInt` also rejects values outside 64 bits), `parseIdSmart` (guess), `isUuid`, `UUID_REGEX`, `getSmartPrimaryKeyParser(primaryKey, field?)` (by schema type; guesses only without one).

### crudConstants.ts, jsonApiConstants.ts
- Leaf constants: default primary key, soft-delete field, page sizes, atomic limit, action list (`CrudAction`, `CrudActionChoice`, `ATTRIBUTE_ACTIONS`, `ROW_ACTIONS`), `AllowList`/`ALLOW_ALL`, `FieldChoice`/`isFieldChoice` (a serializer or `'all'`; `{}` and typos are not a choice); media types and JSON:API version.

## Dependency direction

- **Inbound**: `@lib/http/routing/expressRouter` creates `CrudRouteBuilder`; other tiers use `jsonApiConstants`.
- **Outbound**: `@lib/data/database`, `@lib/http/{validation,serialization,errors}`, `@lib/config`, and `@lib/devtools/{documentation,schema-api}` for development-only registration.
- **Intra-tier**: `crudRouteBuilder` -> `crudAtomic` -> `crudWrites`/`crudResponses` -> `crudRuntime` -> `crudFieldPolicy` -> `crudHelpers`/`crudModelGraph` -> leaves (`crudClientError`, constants, parsers).
