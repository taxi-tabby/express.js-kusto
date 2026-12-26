# types/ - global type extensions

Ambient extensions to the Express request object. The types generated from `src/app` no longer live here: `npm run generate` writes them to `.kusto/generated/`, where they are merged into the empty interfaces of `@core/register`.

## Structure

```
types/
├── express-extensions.ts            # ambient extension of Express.Request with .with / .kusto
├── generated-db-types.ts            # re-export of @core/register, kept for existing imports
├── generated-injectable-types.ts    # same
└── generated-repository-types.ts    # same
```

## express-extensions.ts

Uses `declare global` to extend the `Express.Request` interface, injecting framework-specific properties at the type level.

- **Main exports**: none (only secures module scope via `export {}`). As a side effect, it adds the following to `Express.Request`:
  - `with: { [K in MiddlewareParamName]?: MiddlewareParams[K] }` — per-middleware parameters.
  - `kusto: KustoManager` — unified accessor for injectable/repo/db.
- **Dependencies** (type-only): `@core/register`, `@lib/data/di/kustoManager`.

## generated-*-types.ts

Up to 0.2.x these held the generated types. They now only re-export `@core/register`, so app code that imports the old paths keeps its types. New code imports from `@core/register`. The runtime registries (`MODULE_REGISTRY`, `MIDDLEWARE_REGISTRY`, `REPOSITORY_REGISTRY`, `MIDDLEWARE_PARAM_MAPPING`) are gone; use `getProject()`.

The zip updates (up to 0.4.0) neither wrote nor deleted these three paths, so `generate.js` turns old generated content into the same re-export (`replaceLegacyTypeFiles`).
