# config/ - Environment Variable Loading SSOT

The single entry point (Single Source of Truth) tier that provides consistent environment variable loading and environment detection (production/development) across the entire project.

## Structure

```
config/
├── envFiles.ts            # loadEnvFiles(): the only .env file reader (no logger dependency)
├── bootEnv.ts             # side-effect module: loads env files before the logger is evaluated
├── environmentLoader.ts   # environment detection + get/getRequired on top of envFiles
└── packageInfo.ts         # SSOT for accessing package.json name/version/description
```

## envFiles.ts

SSOT for reading `.env` files, used by the server entry, `PrismaManager` and the `kusto db` CLI.

- **Precedence**: real environment variable > `.env.dev`/`.env.prod` > `.env`. A file never overrides a value set by the shell or by code. `.env.dev` is read when `NODE_ENV` is unset or `development`, `.env.prod` for `production`/`prod`, no extra file otherwise.
- **Main exports**: `loadEnvFiles({ cwd?, env? }): EnvFilesResult` (`{ loaded, missing }` paths; safe to call repeatedly).
- **Dependencies**: `dotenv` (`parse`), `fs`, `path`. It must not import the logger: logger settings come from these files.

## bootEnv.ts

Importing it runs `loadEnvFiles()`. `src/index.ts` imports it right after alias registration and before anything that pulls in `@ext/winston`, because the logger reads `LOG_*`/`NODE_ENV` when it is evaluated. It is an import, not a call, because bundlers run imports before statements. In the webpack bundle it first fills an unset `NODE_ENV` with the build mode, so dynamic reads agree with the value webpack inlined. A standalone script that wants `LOG_*` from `.env` must import it first too.

## environmentLoader.ts

Loads the env files once through `loadEnvFiles()`, and provides helpers for environment variable access and environment detection.

- **Responsibility**: Guarantees idempotent `.env` loading (the static `isLoaded` flag prevents duplicate loads), and every access method calls `load()` first at call time to block missed loads. Acts as the SSOT for reading environment variables.
- **Main exports**: `function isDevelopmentEnvironment(env?)` — `true` only when `NODE_ENV` is exactly `development`. It is the gate for every dev-only surface (`/docs`, `/api/schema`, monitor); never use `NODE_ENV !== 'production'`, which opens them on staging and on typos.
- `class EnvironmentLoader` (static members only)
  - `load()` — Loads the env files once. No file is not an error (`log.Debug`).
  - `reload()` — Resets `isLoaded`, then forces a reload.
  - `isProduction()` — `true` if `NODE_ENV` is `production`/`prod` (case-insensitive).
  - `isDevelopment()` — Same rule as `isDevelopmentEnvironment()`; not the negation of `isProduction()`.
  - `get(key, defaultValue?)` — Returns `string | undefined` (the default value if absent).
  - `getRequired(key)` — Required environment variable access that throws an `Error` if absent.
  - `getLoadStatus()` — A state snapshot of `{ isLoaded, nodeEnv }`.
- **Dependencies**: `envFiles` and `log` from `@ext/winston`. It is a lower (leaf) tier that does not depend on other lib tiers.

## packageInfo.ts

The single source for reading `package.json`'s `name`/`version`/`description`. It consolidates a previous problem where `crudHelpers`/`errorHandler`/`documentationGenerator` each did `require('.../package.json')` and held different fallbacks (`kusto-server` vs `kusto-api`), so the app name could be inconsistent on load failure.

- **Main exports**: `getPackageInfo()` → `{ name, version, description? }` (a single fallback of `kusto-server`/`0.0.0` on load failure, no logging), `getImplementationString()` → `"name v version"` (for JSON:API `meta.implementation`), `interface PackageInfo`.
- **Dependencies**: None (a leaf that only reads the root `package.json` via `require`). Inlined when bundled by webpack; in dev, ts-node resolves the require.

## Import Rules

The standard import paths are `@lib/config/environmentLoader` and `@lib/config/packageInfo` (single `@lib` root, with deepened tier paths).

- **Inbound (callers of this tier)**: Higher-level code that needs bootstrap/configuration (e.g. `@core/*`, the data/DI tiers, middleware, etc.) calls in for environment detection and environment variable access.
- **Outbound (what this tier uses)**: Depends only on `@ext/winston` (logging). By layering direction it sits near the very bottom and does not pull in other lib tiers.
