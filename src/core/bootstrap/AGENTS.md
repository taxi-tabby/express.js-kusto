# bootstrap/ - Application bootstrap / lifecycle orchestration

The framework's boot entry-point layer. Sequentially initializes the managers (Prisma → Repository → DI), registers Express middleware, routes, docs, and the health check, then manages the HTTP server lifecycle (start/stop/restart).

## Structure

```
bootstrap/
├── Core.ts                    # Bootstrap orchestrator singleton (init order + server lifecycle + /healthz)
├── Application.ts             # Thin facade wrapping Core (start/stop/restart, createApplication)
└── expressAppSingleton.ts     # DEPRECATED: legacy express() singleton (slated for removal)
```

## Core.ts

The central boot orchestrator. Holds the Express instance obtained via `expressApp.getApp()` and controls the entire sequence: manager initialization → Express setup → route/docs/health-check registration → server listen.

- **Main exports**
  - `Core` class (singleton; `Core.getInstance()`), `export default Core.getInstance()`.
  - `interface CoreConfig` — `basePath`/`routesPath`/`viewsPath`/`viewEngine`/`port`/`host`/`trustProxy`. Core's own default is `trustProxy = (TRUST_PROXY === 'true')` (off unless set); when on, Express `trust proxy` is set to hop count `1`. The framework entry `src/index.ts` passes `trustProxy: TRUST_PROXY !== 'false'` (on unless explicitly disabled) — a directly exposed host must set `TRUST_PROXY=false`, otherwise the requester picks `req.ip` via `X-Forwarded-For` (see `@lib/http/routing/clientIpMiddleware`). `setupExpress()` logs one boot `Warn` (`TRUST_PROXY is not set; trusting one proxy hop for req.ip. ...`) when `config.trustProxy === true` and `TRUST_PROXY` is unset or blank — i.e. trust proxy was turned on by the entry's default rather than an explicit setting.
  - `function resolveServerDefaults(): { port; host }` — resolves the fallbacks for `process.env.PORT`/`HOST` ('3000'/'0.0.0.0') as a single source. Called from both `Core.getDefaultConfig()` and `src/index.ts`.
- **Initialization order** (`initialize()`): `initializePrismaManager()` → `initializeRepositoryManager()` → `initializeDependencyInjector()` → `loadExtensions()` (register extension router methods, before routes) → `setupExpress()` → `setupCoreMiddleware()` → `runExtensionInit()` (extension `onInit` hooks, before routes) → `setupMonitor()` → `setupHealthCheck()` → `setupDocumentationRoutes()` → `loadRoutes()` → `setupViews()` → Schema API registration → `globalErrorMiddleware` (mounted last).
- **degraded/readiness (P0-1)**: A DB connection failure is non-fatal (it assumes serverless lazy-reconnect) but is recorded in `_degraded`. Any failure during Repository/DI initialization is fail-fast, including `BootFailure` (collected per-item loader failures, see `@lib/data/bootFailure`); `src/index.ts` logs `BOOT REFUSED` and exits 1. `getReadiness()` judges healthy/degraded from the connection state of DBs excluding those not generated (`generated=false`), and `setupHealthCheck()` registers `/healthz` before the global routes (200 when healthy / 503 when degraded). The body is `{ status, ready }` plus a `prisma` readiness detail **only when `NODE_ENV === 'development'`** (fail-closed via `ErrorHandler.isSanitizing()` from `@lib/http/errors/errorHandler`; staging/test/unset hide it) — in production it never carries ORM/DB-folder names or raw boot-error text (those stay in logs and `getReadiness()`). The response is always `Cache-Control: no-store`.
- **Lifecycle**: `start()` (ensures `initialize()` runs before listen if not yet initialized), `stop()` (always calls `prismaManager.disconnectAll()` first — even when no server is running, e.g. after `drain()` cleared `_server` — then closes the server if one exists), `restart()`, `drain(graceMs?)` (see Shutdown drain). getters: `app`/`server`/`config`/`isInitialized`/`isRunning`.
- **Express 5 settings** (`setupExpress()`): sets `query parser` to `'extended'` (qs) — Express 5 defaults to `'simple'`, which leaves `filter[name]=a` as a flat key; nested query objects/arrays keep their Express 4 shape. `countRoutes()` (monitor) reads `app.router.stack` (Express 5 replaced `app._router`).
- **Route failures refuse boot**: `loadRoutes()` throws `BootFailure` (stage `'route'`) when any route module fails to load or mount (dev and build mode, see `@lib/http/routing/AGENTS.md`); `Core.loadRoutes()` logs `Failed to load routes` and rethrows, so `initialize()`/`start()` reject before `listen` and `src/index.ts` prints `BOOT REFUSED` and exits 1.
- **Listen errors**: Express 5's `app.listen` passes listen errors (e.g. `EADDRINUSE`) to the listen callback. `start()` checks that argument: on error it logs `Server failed to start`, clears `_server` (so `start()` can be retried), and rejects — `Server started successfully` is logged only on success. After a successful listen it attaches a `server.on('error')` logger (`Server error`) for runtime server errors.
- **Server lifetime defaults**: `start()` applies `export function resolveServerTimeouts(): { keepAliveTimeout; headersTimeout }` — `KEEP_ALIVE_TIMEOUT_MS` (default 65000 — must outlive a reverse proxy's ~60s idle timeout so the proxy closes first) and `HEADERS_TIMEOUT_MS` (default keepAlive + 5000, must stay above keepAlive). Each accepts only a non-negative integer; unset/blank/fractional/negative/non-numeric falls back to the default (same rule as `resolveShutdownDrainMs`).
- **Shutdown drain**: `drain(graceMs = resolveShutdownDrainMs()): Promise<boolean>` stops accepting connections and waits for in-flight responses (counted by a `prependListener('request')` hook installed in `start()` via `trackInFlight`). Resolves `true` when all finished, `false` when the grace expired and remaining connections were cut; the same Promise on repeat calls; resolves `true` immediately with no server. It resolves only after the last response's `close` listeners ran (so work done in `res.on('close')` is complete), sets `Connection: close` on responses to requests arriving during drain, and closes idle keep-alive connections once in-flight reaches 0. It does NOT touch the DB (unlike `stop()`, which disconnects Prisma first). `export function resolveShutdownDrainMs()` reads `SHUTDOWN_DRAIN_MS` (non-negative integer, else 25000). The grace must be shorter than the platform's SIGTERM→SIGKILL window. `src/index.ts` installs no SIGTERM handler (app policy); the docs show `await app.drain(); await app.stop();`. The drain state fields live beside `drain()` rather than at the class head so line-number citations of `initialize()`/`setupExpress()` stay valid.
- **Dependencies**:
  - `@core/bootstrap/expressAppSingleton` (Express instance source)
  - `@lib/http/routing/loadRoutes_V6_Clean` (automatic route registration)
  - `@lib/extensions/loadExtensions`, `@lib/extensions/extensionRegistry` (CoC extension discovery + `onInit` hooks)
  - `@lib/data/database/prismaManager`, `@lib/data/database/repositoryManager`, `@lib/data/di/dependencyInjector` (manager initialization)
  - `@lib/devtools/documentation/documentationGenerator`, `@lib/devtools/documentation/staticFileMiddleware`, `@lib/devtools/schema-api/schemaApiSetup` (dev-only — gated by `AUTO_DOCS`/`ENABLE_SCHEMA_API`)
  - `@lib/http/routing/frameworkMiddleware`, `@lib/http/routing/clientIpMiddleware` (framework-essential middleware), `@lib/http/errors/errorHandler` (`ErrorHandler.isSanitizing` — the fail-closed environment decision for `/healthz`)
  - `@ext/winston` (log), `@ext/util` (getElapsedTimeInString), `express`, `http`, `path`

## Application.ts

A thin user-facing facade wrapping the `Core` singleton. It hides the manager-initialization details and exposes only an intuitive `start/stop/restart` interface.

- **Main exports**
  - `Application` class — captures `Core.getInstance()` in its constructor and holds a `Partial<CoreConfig>`. `start()` (= `core.start()` after `core.initialize(config)`), `stop()`, `drain(graceMs?)` (= `core.drain`, DB untouched), `restart()`, `use(...handlers)` (adds arbitrary middleware). getters: `express`/`server`/`configuration`/`isRunning`. `getHealthStatus()` reflects `core.getReadiness()` to return `healthy`/`degraded`/`stopped` + uptime/memory/version/config.
  - `function createApplication(config?): Application` — a factory for simple usage.
- **Dependencies**: `@core/bootstrap/Core` (`Core`, `CoreConfig`), `@ext/winston` (log), `express`/`http` (types). It does not depend directly on any lib layer other than Core — it delegates all behavior to Core.

## expressAppSingleton.ts

**DEPRECATED.** An `express()` singleton wrapper retained for legacy compatibility; slated for removal.

- **Main exports**: the `default` is the `AppSingleton.getInstance()` instance. The `AppSingleton` class creates and holds a single `Express` instance and provides `getApp(): Express`. On creation it emits a deprecation warning via `log.Warn`.
- **Current role**: New code should use `Core`/`Application`, but `Core.ts` still obtains the Express instance through this singleton at boot (the only legitimate inbound usage). No new imports allowed.
- **Dependencies**: `express`, `@ext/winston` (log). A leaf module that does not depend on any other layer.

## Import conventions / layer direction

- The canonical import path follows the `@lib/<tier-path>/<file>` pattern, but this bootstrap layer lives under the `@core` root and so is imported as `@core/bootstrap/<file>` (`@lib` = `src/core/lib`, `@core` = `src/core`).
- **Outbound (what this layer depends on)**: `bootstrap` is the top-level assembly layer and depends downward on `@lib/data/*` (DB/DI managers), `@lib/http/routing/*` (route loader), `@lib/devtools/*` (dev-only docs/schema), and `@ext/*` (winston/util).
- **Inbound (what depends on this layer)**: the process entry point `src/index.ts` consumes `Application`/`Core` and `resolveServerDefaults()` (and handles `BootFailure` from `@lib/data/bootFailure` on boot failure). That is, the dependency direction is one-way — `index.ts → bootstrap → lib/* → ext/*` — and no lib module back-references upward into `bootstrap`.
