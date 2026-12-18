# data/ - Persistence Tier

The framework's persistence layer. A higher-level tier that groups multi-DB Prisma client management, repository-based data access, and dependency injection; composed of two sub-tiers.

## Structure

```
data/
├── bootFailure.ts   # BootFailure error: boot loaders collect item failures and refuse boot
├── database/   # Prisma multi-DB management · repository base · distributed transactions · DB naming SSOT
└── di/         # injectable module/middleware loader (DependencyInjector) · req.kusto facade (KustoManager)
```

## Sub-tiers

- **`database/`** — `PrismaManager` (multi-DB singleton, `getWrap` auto-reconnect), `BaseRepository` (abstract repository base), `RepositoryManager` (loads repositories from the generated registry), `TransactionCommitManager` (Saga/compensating transactions), `dbNaming` (single source of truth for folder-name → env-var conversion). See `database/AGENTS.md` for details.
- **`di/`** — `DependencyInjector` (dynamic loading of `*.module.ts`/`*.middleware.ts`), `KustoManager` (provides injected/repo/db proxies via the `req.kusto` facade). See `di/AGENTS.md` for details.

## Files

### `bootFailure.ts`
- **Responsibility**: The error thrown when a boot loader (repository / injectable module / injectable middleware / route module) fails to load one or more items. Loaders keep loading the remaining items, collect every failure, and throw a single `BootFailure` at the end (instead of only logging per-item errors and booting with the item missing, which made its routes return 500 at request time). `Core.initialize()` rethrows it and `src/index.ts` logs `BOOT REFUSED` then exits with code 1. Extends `Error` (not `AggregateError`, since tsconfig `lib` is es6); the causes are in `failures[].error`. Leaf module: no imports.
- **Main exports**: `type BootFailureStage` (`'repository' | 'module' | 'middleware' | 'route'` — `'route'` names a failing `route.ts` / route-folder `middleware.ts` path, or in build mode the route module found in the routes-map import error's stack, else `@core/tmp/routes-map`), `interface BootFailureItem` (`{ stage, name, error }`), `class BootFailure` (`failures: readonly BootFailureItem[]`). Re-exported from `@core` (`src/core/index.ts`).
- **Consumers**: `database/repositoryManager`, `di/dependencyInjector`, `@lib/http/routing/loadRoutes_V6_Clean` (stage `'route'`; an inward http → data edge, allowed); handled in `src/index.ts`.

## Layering

- Inbound: the `Core` initialization sequence calls in the order `PrismaManager → RepositoryManager → DependencyInjector`, and route handlers access this tier through `KustoManager` (`req.kusto`). App code under `src/app/repos/*` extends `@lib/data/database/baseRepository`.
- Outbound: depends only on the generated types (`@lib/types/generated-*`) and logging (`@ext/winston`). It does not reach back up to the routing/documentation tiers.

## Import note

The canonical import path has the form `@lib/data/<sub-tier>/<file>` (single `@lib` root, only the path deepens).
Example: `@lib/data/database/prismaManager`, `@lib/data/di/kustoManager`.
