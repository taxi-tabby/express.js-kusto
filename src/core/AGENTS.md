# core/ - Framework Internals

All internal implementation of the express.js-kusto framework. Covers bootstrap (lifecycle), HTTP request handling/validation/serialization/errors, multi-DB and DI, the CRUD engine, dev tools, and CLI/scripts/updater.

## ⛔ Do-Not-Modify Principle (most important)

**`src/core/` is, by default, not a space for LLMs or developers to edit directly — strictly and absolutely prohibited.**

- In any **project that consumes (installs) this framework**, `src/core/` is framework internals. Do not edit it directly. Changes arrive only through `kusto update` (the framework self-update). Editing it directly means it gets overwritten or conflicts on the next update.
- **Exception — this very repo**: this repository is the source repo that *implements the framework itself*, so `src/core/` is edited directly here. However, the following discipline must be observed.
  1. Read the `AGENTS.md` of the relevant folder (and its parent tiers) before editing.
  2. Do not violate the tier dependency direction (below) — no back-references.
  3. When you change code, sync that folder's `AGENTS.md` in the same change.

> The user (developer) workspace is `src/app/`. Put all application code there.

## Structure (see each folder's AGENTS.md)

```
core/
├── index.ts        # public API barrel (curated re-exports)
├── register.ts     # project <-> core contract (leaf): interfaces the project fills, registerProject()/getProject()
├── AGENTS.md       # (this file) core root index + do-not-modify principle
├── bootstrap/      # lifecycle: Application, Core, expressAppSingleton(@deprecated) — AGENTS.md
├── external/       # 3rd-party wrappers (leaf, zero intra-core imports): winston, util, moduleAliases, nodeRequire — AGENTS.md
├── cli/            # unified `kusto` CLI (commander) over db/update/generate/monitor/extensions — AGENTS.md
├── scripts/        # standalone build/codegen/DB CLI tooling (operator-facing) — AGENTS.md
├── updater/        # framework self-update (excluded from its own deploy map) — AGENTS.md
└── lib/
    ├── http/       # request-handling tier (routing/validation/serialization/errors) — AGENTS.md
    ├── data/       # persistence tier (database/di) — AGENTS.md
    ├── crud/       # JSON:API CRUD engine — AGENTS.md
    ├── extensions/ # CoC extension system (router methods / lifecycle / build hooks) — AGENTS.md
    ├── devtools/   # DEV-only (documentation/schema-api/monitor) — AGENTS.md
    ├── config/     # environmentLoader — AGENTS.md
    └── types/      # express-extensions + re-exports of @core/register at the old generated paths — AGENTS.md
```

## Tier Dependency Direction (one-way)

`bootstrap` → tiers. Within `lib`, higher tiers depend inward on lower tiers. `external` and `register.ts` are leaves; `config` depends only on them. Reverse edges (e.g. `data` importing `http`) are prohibited. `devtools` is dev-only and may depend on runtime tiers, but never the reverse. `extensions` depends inward on `http/routing` (for `RouterContext` / `ExpressRouter.registerMethod`) and must not depend on `bootstrap`.

## Project Contract (`register.ts`)

The core never imports `src/app` or generated files (guarded by `tests/unit/register/register.test.ts`). The direction is reversed: `npm run generate` writes `.kusto/generated/`, which

- merges the project's types into the empty interfaces of `@core/register` (`ProjectDatabases`, `Injectable`, `Middleware`, `MiddlewareParams`, `MiddlewareParamMapping`, `RepositoryTypeMap`) with `declare module`, and
- calls `registerProject({ app, modules, middlewares, middlewareParams, repositories })`.

Only the bundle also needs `routes`/`extensions`: `generate --build` writes `.kusto/build/`, which adds them, and `src/index.ts` requires it when `WEBPACK_BUILD` is set.

`src/index.ts` imports it after `bootEnv` and before every other core module, because some modules read `getProject().app` when they are evaluated. A standalone script that uses the core must import `.kusto/generated` too, after `registerModuleAliases`; `RepositoryManager` and `DependencyInjector` throw when nothing is registered (`requireProject()`; a program without any calls `registerProject({})`).

`DatabaseNamesUnion` comes from `ProjectDatabases`, not from `DatabaseClientMap`, because the latter has a string index signature.

## Strict Type Check (required: core must pass `typecheck:core-strict`)

Consumers may compile with stricter compiler options than this repo's base `tsconfig.json`, so **all of `src/core/**` must pass `npm run typecheck:core-strict` with zero errors** (`tsconfig.core-strict.json`: extends the base config + `noEmit`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`; CI runs it in the `test-sqlite` job because `.kusto/generated/index.ts` imports the gitignored Prisma client).

- Fixes for these flags are **type-only — no runtime behavior change**.
- Optional property that may receive `undefined`: widen the declaration to `prop?: T | undefined` (keeps the key-present-with-`undefined` runtime shape, which matters when an object is spread over defaults — e.g. `ErrorHandler.applySecurity` overrides `stack: undefined`). Use a conditional spread (`...(x !== undefined && { x })`) only where key absence is already the intended shape.
- Indexed access: prefer an explicit guard (`if (m && m[1] !== undefined)`, `arr[i] ?? fallback` where the fallback is unreachable) over a non-null `!`; comment the guard as type-narrowing only.
- `.kusto/generated/**` is part of the file set, so the core is checked with this project's types merged in; if a generator emits code that fails, fix the generator. The core must also pass with nothing registered (`tests/unit/bundling/no-database.test.ts`).

## AGENTS.md Convention (required: reference + sync)

- **Always reference before working**: before reading/editing any file in `src/core/`, first read that folder's `AGENTS.md` (and the parent tier's `AGENTS.md`). It is the single source of truth for each file's role, exports, and dependency direction — do not start from the code alone.
- **Always sync on change**: when adding a new feature/file/export or changing behavior/dependency direction, update that folder's `AGENTS.md` in the same change. A state where the code and `AGENTS.md` diverge is treated as a defect.
