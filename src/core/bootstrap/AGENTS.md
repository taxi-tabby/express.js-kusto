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
  - `interface CoreConfig` — `basePath`/`routesPath`/`viewsPath`/`viewEngine`/`port`/`host`/`trustProxy`/`publicOptions`. `publicOptions` (default `{}`) is passed to the `express.static` that serves the `public` folder; that middleware runs before the app's own, so this is the only place to set its `Cache-Control`. Core's own default is `trustProxy = (TRUST_PROXY === 'true')` (off unless set); when on, Express `trust proxy` is set to hop count `1`. The framework entry `src/index.ts` passes `trustProxy: TRUST_PROXY !== 'false'` (on unless explicitly disabled) — a directly exposed host must set `TRUST_PROXY=false`, otherwise the requester picks `req.ip` via `X-Forwarded-For` (see `@lib/http/routing/clientIpMiddleware`). `setupExpress()` logs one boot `Warn` (`TRUST_PROXY is not set; trusting one proxy hop for req.ip. ...`) when `config.trustProxy === true` and `TRUST_PROXY` is unset or blank — i.e. trust proxy was turned on by the entry's default rather than an explicit setting.
  - `function resolveServerDefaults(): { port; host }` — resolves the fallbacks for `process.env.PORT`/`HOST` ('3000'/'0.0.0.0') as a single source. Called from both `Core.getDefaultConfig()` and `src/index.ts`.
- **Initialization order** (`initialize()`): `initializePrismaManager()` → `initializeRepositoryManager()` → `initializeDependencyInjector()` → `loadExtensions()` (register extension router methods, before routes) → `setupExpress()` → `setupCoreMiddleware()` → `runExtensionInit()` (extension `onInit` hooks, before routes; then `log.outputsReady()`) → `setupMonitor()` → `setupHealthCheck()` → `setupDocumentationRoutes()` → Schema API registration → `loadRoutes()` → `setupViews()` → `globalErrorMiddleware` (mounted last). Docs and the Schema API come before the app routes because an app `NOTFOUND` route catches everything registered after it; they therefore also run before the app's policy middleware (CORS, helmet). Both open only when `NODE_ENV` is exactly `development`.
- **Views**: `setupExpress()` registers the built-in EJS engine (`app.engine('ejs', ejsViewEngine(app))`), so Express never requires the `ejs` package. It must stay before `runExtensionInit()`: an extension's `onInit` may register another engine over it. `setupViews()` sets `view engine` and `views`. In the webpack bundle Express looks in `<bundle dir>/views` first (webpack copies `src/app/views` there), then in `viewsPath`; in the source tree only in `viewsPath`.
- **degraded/readiness (P0-1)**: A DB connection failure is non-fatal (it assumes serverless lazy-reconnect) but is recorded in `_degraded`. Any failure during Repository/DI initialization is fail-fast, including `BootFailure` (collected per-item loader failures, see `@lib/data/bootFailure`); `src/index.ts` logs `BOOT REFUSED` and exits 1. `getReadiness()` judges healthy/degraded from the connection state of DBs excluding those not generated (`generated=false`), and `setupHealthCheck()` registers `/healthz` before the global routes (200 when healthy / 503 when degraded). `/healthz` awaits `prismaManager.getCachedHealth()` (live `SELECT 1`, 3s limit, 5s cache) before it reads `getReadiness()`; `getReadiness()` itself sends no query and reports the last known state. The body is `{ status, ready }` plus a `prisma` readiness detail **only when `NODE_ENV === 'development'`** (fail-closed via `ErrorHandler.isSanitizing()` from `@lib/http/errors/errorHandler`; staging/test/unset hide it) — in production it never carries ORM/DB-folder names or raw boot-error text (those stay in logs and `getReadiness()`). The response is always `Cache-Control: no-store`.
- **Lifecycle**: `start()` (ensures `initialize()` runs before listen if not yet initialized; after a `stop()` it re-initializes only `PrismaManager`, since routes and repositories survive), `stop()` (always calls `prismaManager.disconnectAll()` first — even when no server is running, e.g. after `drain()` cleared `_server` — then closes the server if one exists), `restart()`, `drain(graceMs?)` and `shutdown(graceMs?)` (see Shutdown drain). getters: `app`/`server`/`config`/`isInitialized`/`isRunning`.
- **Express 5 settings** (`setupExpress()`): sets `query parser` to `'extended'` (qs) — Express 5 defaults to `'simple'`, which leaves `filter[name]=a` as a flat key; nested query objects/arrays keep their Express 4 shape. `countRoutes()` (monitor) walks `app.router.stack` (Express 5 replaced `app._router`) and every nested router's `layer.handle.stack`, because the loader mounts one router per folder.
- **Route failures refuse boot**: `loadRoutes()` throws `BootFailure` (stage `'route'`) when any route module fails to load or mount (dev and build mode, see `@lib/http/routing/AGENTS.md`); `Core.loadRoutes()` logs `Failed to load routes` and rethrows, so `initialize()`/`start()` reject before `listen` and `src/index.ts` prints `BOOT REFUSED` and exits 1.
- **Listen errors**: Express 5's `app.listen` passes listen errors (e.g. `EADDRINUSE`) to the listen callback. `start()` checks that argument: on error it logs `Server failed to start`, clears `_server` (so `start()` can be retried), and rejects — `Server started successfully` is logged only on success. After a successful listen it attaches a `server.on('error')` logger (`Server error`) for runtime server errors.
- **Server lifetime defaults**: `start()` applies `export function resolveServerTimeouts(): { keepAliveTimeout; headersTimeout }` — `KEEP_ALIVE_TIMEOUT_MS` (default 65000 — must outlive a reverse proxy's ~60s idle timeout so the proxy closes first) and `HEADERS_TIMEOUT_MS` (default keepAlive + 5000, must stay above keepAlive; 70000 when keepAlive is `0`, i.e. unlimited). Each accepts only a non-negative integer; unset/blank/fractional/negative/non-numeric falls back to the default (same rule as `resolveShutdownDrainMs`).
- **Shutdown drain**: `drain(graceMs = resolveShutdownDrainMs()): Promise<boolean>` stops accepting connections and waits for in-flight responses (counted by a `prependListener('request')` hook installed in `start()` via `trackInFlight`). Resolves `true` when all finished, `false` when the grace expired and remaining connections were cut; the same Promise on repeat calls; resolves `true` immediately with no server. It resolves only after the last response's `close` listeners ran (so work done in `res.on('close')` is complete), sets `Connection: close` on responses to requests arriving during drain, and closes idle keep-alive connections once in-flight reaches 0. In-flight state (`ServerTraffic`) is per server, so a late `close` from an old server cannot affect a restarted one, and `_server` is cleared when the drain resolves, so `start()` may follow immediately. It does NOT touch the DB (unlike `stop()`, which disconnects Prisma first). `export function resolveShutdownDrainMs()` reads `SHUTDOWN_DRAIN_MS` (non-negative integer, else 25000). The grace must be shorter than the platform's SIGTERM→SIGKILL window. `shutdown(graceMs?)` is everything to do before the process ends: `drain()` and the extensions' `onShutdown` hooks at the same time, then `stop()` (so the DB outlives both); the same Promise while it runs. It never exits the process. `src/index.ts` has the only signal handler (SIGTERM and SIGINT, not in development) and calls `app.shutdown()`; core and extensions must not install one, because with two handlers the faster one ends the process while the other still waits. The drain state fields live beside `drain()` rather than at the class head so line-number citations of `initialize()`/`setupExpress()` stay valid.
- **Dependencies**:
  - `@core/bootstrap/expressAppSingleton` (Express instance source)
  - `@lib/http/routing/loadRoutes_V6_Clean` (automatic route registration), `@lib/http/routing/expressRouter` (type `StaticOptions` only)
  - `@lib/extensions/loadExtensions`, `@lib/extensions/extensionRegistry` (CoC extension discovery + `onInit`/`onShutdown` hooks)
  - `@lib/data/database/prismaManager`, `@lib/data/database/repositoryManager`, `@lib/data/di/dependencyInjector` (manager initialization)
  - `@lib/config/environmentLoader` (`isDevelopmentEnvironment`)
  - `@lib/devtools/documentation/documentationGenerator`, `@lib/devtools/documentation/staticFileMiddleware`, `@lib/devtools/schema-api/schemaApiSetup` (dev-only — gated by `AUTO_DOCS`/`ENABLE_SCHEMA_API`)
  - `@lib/http/views/ejs` (view engine)
  - `@lib/http/routing/frameworkMiddleware`, `@lib/http/routing/clientIpMiddleware` (framework-essential middleware), `@lib/http/errors/errorHandler` (`ErrorHandler.isSanitizing` — the fail-closed environment decision for `/healthz`)
  - `@ext/winston` (log), `@ext/util` (getElapsedTimeInString), `express`, `http`, `path`

## Application.ts

A thin user-facing facade wrapping the `Core` singleton. It hides the manager-initialization details and exposes only an intuitive `start/stop/restart` interface.

- **Main exports**
  - `Application` class — captures `Core.getInstance()` in its constructor and holds a `Partial<CoreConfig>`. `start()` (= `core.start()` after `core.initialize(config)`), `stop()` (= `core.stop()`, then `log.drain()` so that external log outputs get the last lines), `drain(graceMs?)` (= `core.drain`, DB untouched), `shutdown(graceMs?)` (= `core.shutdown()`, then `log.drain()`), `restart()`, `use(...handlers)` (adds arbitrary middleware). getters: `express`/`server`/`configuration`/`isRunning`. `getHealthStatus()` reflects `core.getReadiness()` to return `healthy`/`degraded`/`stopped` + uptime/memory/version/config.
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
