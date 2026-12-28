# routing/ - Routing (Route Builder · Auto-Discovery · Middleware · Proxy)

The entry sub-tier of the http tier, providing a fluent route builder, folder-convention-based route auto-discovery, framework middleware wrapping, and a dependency-free reverse proxy.

**Express 5 (0.2.9).** Every string path registered here follows path-to-regexp v8 syntax: wildcards must be named (`/*name`, value is `string[]`), optional parts use `{...}`, and a bare `*`, `?`, or inline regex `(...)` in a string path throws at registration. RegExp paths are still accepted.

## Structure

```
routing/
├── expressRouter.ts          # fluent route builder (public API, ExpressRouter class)
├── loadRoutes_V6_Clean.ts    # route.ts/middleware.ts auto-discovery + mounting
├── middlewareHelpers.ts      # 6-arg framework middleware → Express RequestHandler wrapping
├── proxyMiddleware.ts        # http/https-based zero-dep reverse proxy
├── frameworkMiddleware.ts    # Core-owned essentials: req.kusto injection + global error handler
├── globalMiddleware.ts       # user-overridable policy stack: defaultGlobalMiddleware() (helmet/CORS/cookie/body/request log)
├── corsMiddleware.ts         # built-in CORS (npm `cors` feature set)
├── cookieMiddleware.ts       # built-in cookie parser (npm `cookie-parser` feature set)
└── clientIpMiddleware.ts     # Core-owned: resolves req.ip via the explicit trust path (TRUSTED_CLIENT_IP_HEADER → trust proxy → socket)
```

## Files

### expressRouter.ts
The framework's core public routing API. Defines routes via method chaining and returns an Express `Router` from a final `build()` call.

- **Key exports**:
  - `class ExpressRouter` — constructor `new ExpressRouter({ tag?, description?, withScope? })` (`withScope: 'route'` disables the fail-closed unguarded-after-`WITH()` build check; any other value keeps it on). Methods:
    - HTTP verb: `GET` / `POST` / `PUT` / `PATCH` / `DELETE` / `HEAD` / `NOTFOUND`. `NOTFOUND` registers `router.all(NOTFOUND_PATH)` with `NOTFOUND_PATH = '/{*notFound}'` (matches the mount root and every deeper path; its fail-closed label is `NOTFOUND /{*notFound}`). `HEAD(handler, options?)` registers an explicit HEAD handler (no `serialize`; must be registered before the GET for the same path, since a GET route registered first also answers HEAD)
    - `_SLUG` variants: `GET_SLUG` / `POST_SLUG` / `PUT_SLUG` / `PATCH_SLUG` / `DELETE_SLUG` (+ `MIDDLE_PROXY_ROUTE_SLUG` / `STATIC_SLUG`). `convertSlugsToPath` maps each slug to `/:slug` and the slug `'*'` to `SLUG_WILDCARD_PATH = '/*wildcard'` (one or more segments, `req.params.wildcard: string[]`)
    - `_VALIDATED` family: `GET_VALIDATED` / `POST_VALIDATED` / `PUT_VALIDATED` / `PATCH_VALIDATED` / `DELETE_VALIDATED` and each `_SLUG_VALIDATED` (+ `_EXACT`) variant. `*_SLUG_VALIDATED_EXACT` registers a RegExp built by `toExactRegExp` (`:name` → `([^/]+)`, `/*wildcard` → `/(.+)`, anchored `^…$`); captures are numbered (`req.params[0]`, …) and `nameExactParams` also exposes them under the slug names (`req.params.userId`; `'*'` → `wildcard: string[]`), so `params` schemas work
    - File upload (multer): `POST_SINGLE_FILE` / `POST_ARRAY_FILE` / `POST_FIELD_FILE` / `POST_ANY_FILE` (PUT equivalents)
    - Middleware: `WITH(name, params?)` / `MIDDLEWARE(fn)` / `USE(fn)` / `USE_HANDLER(fn)`. **`WITH()` is route-scoped** (0.2.9, breaking): it pushes onto a private `pendingWith` queue that the **next** route registration consumes whole (`consumeWith()`, spread between path and handlers) — every verb / `*_SLUG` / `*_VALIDATED` / `*_FILE` / `NOTFOUND` / `STATIC*` / `MIDDLE_PROXY_ROUTE*` method consumes it. Consecutive `WITH()`s stack on that same route in order. `CRUD()` and extension methods run under `withQueueAppliedDuring()`, which temporarily wraps `this.router.{get,post,put,delete,patch,all,use}` so the queue is inserted into **every** route they generate. `build()` throws `[kusto] WITH() ...` if the queue is unconsumed (`assertNoPendingWith`). **Fail-closed guard** (`assertNoUnguardedAfterWith`): `consumeWith(method, path)` records, per router, whether any registration consumed a non-empty queue; every later registration that consumes an EMPTY queue is recorded as `METHOD path` (CRUD → `CRUD <model>`, extension → its method name), and `build()` throws `[kusto] ...` listing them with both fixes (move file-wide guards to `USE()`/directory `middleware.ts`, or `new ExpressRouter({ withScope: 'route' })`). Unguarded routes registered before the first guarded one are not flagged; `CRUD()`/extension calls count as one registration (`withRegistrationDepth` suppresses their inner registrations); `USE`/`MIDDLEWARE`/`USE_HANDLER` are not registrations. While a non-empty queue is injected, `withQueueAppliedDuring` also patches `head`/`options`, and a direct `router.route(...)` call from the CRUD/extension body throws (Express's own internal `route()` call from a verb is allowed). `STATIC*`/`MIDDLE_PROXY_ROUTE*` are `router.use`-based, so a `WITH()` before them also runs for requests that fall through to later routes (fails closed). `USE`/`MIDDLEWARE`/`USE_HANDLER` call `router.use()` immediately (file-wide for routes registered after them) and do not consume the queue; **calling any of them while the `WITH()` queue is non-empty throws** `[kusto] ...` (`assertNoPendingWithBefore`) — otherwise `WITH('auth').MIDDLEWARE(loadX).GET(h)` would run `loadX` before `auth` (guard order silently inverted). `CRUD()`/extension bodies are unaffected (the queue is consumed before they run). The plain-Express-middleware wrapper that `WITH()` queues passes a returned promise to module-level `forwardRejection(result, next)`, so an async guard's rejection reaches `next(err)` (→ global error handler; an `HttpRejection` answers with its status) instead of becoming an unhandled rejection and a hung request. `WITH()` **throws when the middleware yields no guard function** (empty object, class instance with prototype-only methods, un-awaited promise). Every guard shape (plain 3-arg, 6-arg, `injectedMiddleware`) is built by the private `toGuard`, which sets `req.with[<param key>]` first
    - Proxy/static: `MIDDLE_PROXY_ROUTE(options)` / `STATIC(dir, options?)` — both take `path` (default `/`) in their options for a fixed mount prefix and return the router. The `_SLUG` forms turn every slug into a **path parameter** (`['api']` → `/:api`), not a literal segment
    - CRUD: `CRUD(dbName, modelName, options)` — generates JSON:API v1.1 endpoints; `only` or `except` is required, `serialize` when an action returns rows, `serializeIncludes` for opened relations, `allowedAttributes` for `create`/`update`
    - `build(): Router` — asserts the `WITH()` queue is empty first
    - Route options: `RouteDocOptions.path?: string` — explicit path (default `/`) for the verb methods, the `*_VALIDATED` family and the `*_FILE` methods (also used for the OpenAPI doc path). `*_SLUG*` methods throw at registration when given `options.path` (`assertNoPathSlugConflict`)
    - `this.router` is `Router({ mergeParams: true })` — parent mount params (folder `[parentId]`) are visible in child handlers
    - `*_FILE` upload options: `FileUploadOptions` = `{ fileSize?, limits? }` (+ `RouteDocOptions`). `limits` is a full multer `limits` object (resolved once at registration) or a function `(req) => limits` (resolved **per request**, a new multer instance each time; a throwing function goes to `next(error)` and the handler never runs). Legacy `fileSize` applies only when `limits.fileSize` is absent. Unset limits default to `fields: 100`, `parts: 1000` (`DEFAULT_UPLOAD_LIMITS`), and 50 MB per file for `multer.memoryStorage()`; any other storage without a static `fileSize` logs one Warn at registration. The docs request body comes from devtools `multipartBody`. All 8 methods resolve through one private helper `fileUploadMiddleware(storage, options, pick)`, so storage and `defParamCharset` are identical for the static and function forms. `consumeWith(...)` stays first, so the `WITH()` guard runs before multer parses the body. Exports `FileUploadOptions`, `FileUploadLimits`
    - Every `*_FILE` multer instance sets `defParamCharset: MULTIPART_PARAM_CHARSET` (`'utf8'`), so non-ASCII multipart filenames are decoded correctly (multer's default is latin1)
    - `wrapHandler(handler, serializer?)` — with a serializer it is applied to the returned value **and** to a direct `res.json()`/`res.send(object)` (`serializeDirectJson`); a falsy or `'route'`/`'router'` rejection becomes an `Error` (`reasonOrError`). Without a serializer the returned value is never sent: when it is a plain object or an array and no response has started (`isUnsentData`), one `Warn` per wrapped handler names the method and route path (never the value or the query string)
    - Extension support: `static registerMethod(name, impl)` — attach a fluent router method at runtime (used by the extension system; collision/idempotency guarded); `static clearExtensionMethods()` (test-only)
  - Types: `HandlerFunction`, `ValidatedHandlerFunction`, `MiddlewareHandlerFunction`, `ValidatedMiddlewareHandlerFunction`, `RouteDocOptions`, `RouterContext` (shared router-context surface — single source of truth, also aliased by CRUD as `CrudBuilderContext`), `RouterMethodImpl`
  - re-export: `middlewareHelpers`'s `MiddlewareHandler` / `ValidatedMiddlewareHandler` / `wrapMiddleware` / `wrapValidatedMiddleware` / `wrapMiddlewares` / `wrapValidatedMiddlewares` / `injectedMiddleware`
- **Dependencies**: `@lib/http/routing/proxyMiddleware` (proxy), `@lib/http/routing/middlewareHelpers` (wrapping/internal delegation), `@lib/http/validation/requestHandler` (`_VALIDATED` engine), `@lib/http/serialization/serializer` (`serialize`/`applyResponseSerializer`/`ResponseSerializer`), `@lib/http/errors/errorCodes` · `errorFormatter` · `errorHandler`, `@lib/crud/*` (CRUD builder/helpers/PK parsers/JSON:API constants), `@lib/data/di/*` · `@lib/data/database/*` (DI/prisma/repo), `@lib/devtools/documentation` · `@lib/devtools/schema-api/*` (dev-only documentation/schema registration), `@lib/types/generated-*` · `@lib/types/express-extensions`, `@ext/winston`, `multer`.

### loadRoutes_V6_Clean.ts
At bootstrap, scans the route directory to discover `route.ts`/`middleware.ts`, converts the folder structure into URL paths, and mounts them onto the Express app. In a webpack build environment it uses the build-time generated route map (`.kusto/build/routes-map`, registered as `getProject().routes`), looked up by the scanned folder key itself, never by a key rebuilt from a file path. A key that is present without a usable router or middleware array refuses boot, as in source mode.

- **Mounting model**: every folder is one Express `Router` mounted once in its parent at `/<segment>`. Inside it, in order: the folder's `middleware.ts` → child folders (static → `:param` → `*wildcard`, then by name) → the folder's own `route.ts` → its 4-argument error handlers. Hence `/users/me` wins over `/users/:userId`, a folder guard runs exactly once per request and also covers sub-paths without a `route.ts`, and the own route comes last so that a root `NOTFOUND` cannot shadow child folders. In folder middleware `req.path`/`req.baseUrl` are relative to that folder, and params of child folders are not visible. Children of a wildcard folder are mounted on the wildcard folder's parent at `/*name/<child>` (before the wildcard itself, together with its middleware and error handlers), because a wildcard mount consumes the whole remaining path.
- **Key exports**:
  - `default loadRoutes(app: Express, dir?: string, importer?): Promise<void>` — entry point for route auto-discovery/mounting (`importer` is the test seam handed to `loadDynamicRouteMap`). **A route-module failure refuses boot**: every `route.ts` / route-folder `middleware.ts` (including the root policy `middleware.ts`) that throws while loading, and every `app.use(routePath, ...)` that Express 5 rejects, is collected (`RouteModuleLoadError` carries the file; deduped by file), and after the preload pass (and again after the mount pass) a `BootFailure` with stage `'route'` naming all of them is thrown. Previously a failing `route.ts` was logged and skipped (its routes 404), a failing folder `middleware.ts` was swallowed as `[]` (its routes served unguarded), and `/healthz` stayed ready
  - `loadDynamicRouteMap(importer?)` — build mode only (`WEBPACK_BUILD=true`): loads the map the project registered (`importer` is a test seam; an unregistered map refuses boot). The map statically imports every route module, so one module's top-level throw fails the whole import — this now throws `BootFailure` (stage `'route'`, `error` = the original cause) instead of degrading to an empty route map
  - `routeModuleFromStack(error): string` — picks the `app/routes/.../(route|middleware).(ts|js)` path out of an error stack (normalized to `/`), else `'.kusto/build/routes-map'`
  - `convertFolderToUrlSegment(folder): string` — `..[^name]` → `*name` (Express 5 wildcard, one or more segments, `req.params.name` is `string[]` — deliberately not normalized), `[^name]` → `:name` (one segment; v8 rejects the old `:name([^/]+)`), `[name]` → `:name`, everything else unchanged (regex → dynamic → namedParam precedence, using `ROUTE_PATTERNS`)
  - `clearCache(): void` — clears the middleware/route/file-existence/module-resolution caches
- **Dependencies**: `@ext/winston` (logging), `@ext/util` (`normalizeSlash`/`getElapsedTimeInString`), `@lib/devtools/documentation/documentationGenerator` (dev documentation collection), Node `fs`/`path`. The mounted routes are `Router` instances produced by `expressRouter`.

### middlewareHelpers.ts
The single-source helper that wraps the framework's 6-arg middleware signature (`req,res,next,injected,repo,db`) into standard Express middleware. Forwards async rejections to `next(error)` and guards against double-next.

- `reasonOrError(reason)` — every catch that calls `next()` goes through it: Express reads a falsy value as "continue" and `'route'`/`'router'` as "skip", so forwarding such a rejection raw would open the route behind a guard.

- **Key exports**:
  - Types `MiddlewareHandlerFunction`, `ValidatedMiddlewareHandlerFunction`
  - `wrapMiddleware(handler)` / `wrapValidatedMiddleware(handler)` — single wrapping (returns `RequestHandler`), sets up `req.kusto` + injects DI modules
  - `wrapMiddlewares(handlers)` / `wrapValidatedMiddlewares(handlers)` — array wrapping
  - `injectedMiddleware(fn)` — `__kustoInjected` branding. Bypasses `WITH()`'s `fn.length >= 6` arity heuristic misclassification (default/rest parameters).
- **Dependencies**: `@lib/data/di/dependencyInjector` (`DependencyInjector`), `@lib/data/di/kustoManager` (`kustoManager`), `@lib/data/database/prismaManager` · `repositoryManager`, `@lib/http/validation/requestHandler` (`ValidatedRequest` type), `@core/register` (`Injectable`).

### frameworkMiddleware.ts
Framework-essential middleware registered by `Core` (not user-overridable).

- **Key exports**:
  - `kustoInitMiddleware` — injects `req.kusto` before every handler.
  - `globalErrorMiddleware(err, req, res, next)` — 4-arg error handler mounted last. An `HttpRejection` (thrown from a verb-method route and forwarded via `next(error)`) is answered with `rejectionToBody` (status guarded by `isHttpErrorStatus`, else 500) — the same envelope `*_VALIDATED` routes produce — and bypasses `ErrorHandler` redaction. Any other error honors a valid (`isHttpErrorStatus`) `statusCode`, else a valid `status`, else 500 (`errorStatusOf` — Express 5's `res.status()` throws on non-integer / out-of-range codes, which would otherwise escape to Express's HTML handler) and is formatted as JSON:API via `ErrorHandler.handleError` (sanitized in production); a 5xx is logged at Error level with the same `errorId` as `errors[0].id`, since the production body no longer carries the cause. A `multer.MulterError` (recognized ONLY via `instanceof`, never by `name`/`code` shape) is answered with the status from `MULTER_ERROR_TABLE` (413 `LIMIT_FILE_SIZE`, else 400; unknown code -> 400), `errors[0].code` = the multer code, and `authoredDetail: true` with a fixed framework-owned sentence from the same table (never `err.message`), so it survives production masking via the same mechanism CRUD uses. A look-alike error with `name: 'MulterError'` takes the normal masked path. A Prisma request error caused by the client (`ErrorFormatter.prismaClientError`, e.g. P2002 → 409, P2025 → 404) keeps that status and stays masked.
- **Dependencies**: `@lib/data/di/kustoManager`, `@lib/http/errors/errorHandler`, `@lib/http/errors/httpRejection`, `@lib/types/express-extensions`, `@ext/winston`.

### corsMiddleware.ts
Built-in replacement for npm `cors` 2.8 with the same options and headers; public through `@core/index`.

- **Key exports**: `cors(options | delegate)`, types `CorsOptions`, `CorsOptionsDelegate`, `StaticOrigin`, `CustomOrigin`.
- **Plain Node responses**: works without Express, like the original. Use only `getHeader`/`setHeader` here, never `res.vary()` or other Express methods.
- **Keep closed on missing values**: a falsy `origin`, including an explicit `undefined`, sends no CORS header. Only an absent key means `'*'`. Never "fix" this into a default.
- **Deliberate differences** (listed at the top of the file): unknown origin values (a Promise, a URL) allow nobody, stateless RegExp matching, `Vary: Origin` on rejected origins and origin errors, no options from `Object.prototype`.

### cookieMiddleware.ts
Built-in replacement for npm `cookie-parser` 1.4; public through `@core/index`. Reads what Express's `res.cookie()` writes, signed or not.

- **Key exports**: `cookieParser(secret?, options?)`, `parseCookies`, `JSONCookie(s)`, `signedCookie(s)`. Also declares `req.secret` and `req.signedCookies`.
- **Security rules**: signatures are compared with `timingSafeEqual`; a bad signature yields `false` in `req.signedCookies` and never reaches `req.cookies`; empty or non-string secrets throw at creation. Parsing must stay linear in the header length.
- A `j:` cookie is client-controlled JSON: `req.cookies.x` may be an object. Validate the type before using it in a query.
- **Dependencies**: `node:crypto` only.

### globalMiddleware.ts
The user-overridable policy stack (`defaultGlobalMiddleware()`: helmet → `cors` → `cookieParser` → `express.json`/`express.urlencoded` → request log).

- **Body limit**: `DEFAULT_BODY_LIMIT` (1mb, 413 above it), overridden by `bodyLimit`. Bodies are buffered before any authentication runs, so keep the default small. Multipart uploads have their own per-file limit in `expressRouter.ts`.
- **Signed cookies**: `cookieSecret` is passed to `cookieParser`. A `cookieParser(secret)` appended after this stack does nothing, because the cookies are already parsed.
- **Raw body**: both body parsers use `keepRawBodyForProxy` as `verify`, a no-op unless a proxy route is registered.
- **Request log**: one `Footwalk` line is written **after the response**: `[METHOD] i[ip] url <status> <n>ms`. If the client disconnects before `finish`, the `close` event writes `aborted` (or `aborted:<status>` when the headers were already sent). Secret-looking query values are redacted (`redactUrlSecrets`); each request logs at most once. The line is written in the async context of the request (`AsyncResource.bind`), so `AsyncLocalStorage` values are present for aborted requests too. The IP is `req.ip` (resolved by `clientIpMiddleware`).

### clientIpMiddleware.ts
Core-owned essential middleware (registered by `Core` right after `kustoInitMiddleware`) that redefines `req.ip` from an **explicit trust path only**. Client-supplied IP headers (`CF-Connecting-IP` / `True-Client-IP` / `X-Real-IP` / `X-Forwarded-For`) are **not trusted by default** — any requester can send them.

- **Resolution order**: (1) the single header named by env `TRUSTED_CLIENT_IP_HEADER` (trimmed, compared lowercase; unset = trust no header) → (2) Express's `trust proxy` value (`Core` sets hop count `1`, so proxy-addr picks the **rightmost** XFF entry — only correct when an XFF-appending proxy really sits in front) → (3) the socket peer. **Every candidate must pass `net.isIP`**, so `req.ip` is a normalized address (`::ffff:` stripped) or `undefined`, never an arbitrary string.
- **Deployment guidance**: with more than one proxy (e.g. CDN → platform edge → app) the rightmost XFF entry is a proxy, collapsing every client onto one address; set `TRUSTED_CLIENT_IP_HEADER` to the header the **nearest proxy overwrites** (not one it passes through untouched). Breaking change in 0.2.9: deployments that relied on the old header chain must set this env var.
- **`req.clientIpInfo`** (debug only, never use for security decisions): `{ trusted, trustedHeader, original, socket, headers }` — `headers` is the raw claimed values; the old resolved header-chain value (`resolved`) was removed.
- **Topology probe**: per process, the first `CLIENT_IP_TOPOLOGY_SAMPLES` (5) requests that carry any proxy header (`x-real-ip` / `cf-connecting-ip` / `x-forwarded-for`) are logged at Info as `client-ip topology sample` with the **shape only** (header name, source branch, XFF hop count, equality/IPv6 booleans) — **no addresses**. Never throws.
- **Key exports**: `clientIpMiddleware` (also default), `CLIENT_IP_TOPOLOGY_SAMPLES`, `type TrustedIpSource` (`'header' | 'trust-proxy' | 'socket' | 'none'`), `interface ClientIpTopologySample`, `type ClientIpTopologyProbe`, `createClientIpTopologyProbe(limit, sink)`.
- **Dependencies**: `express` (types), `node:net` (`isIP`), `@ext/winston`.
- **Note**: loopback gates (`/__kusto/metrics`, `/api/schema`) must not use `req.ip` — they use `isLocalRequest` (socket peer, exact match) from `@lib/devtools/monitor/monitorSetup`.

### proxyMiddleware.ts
A reverse-proxy middleware factory implemented with only Node `http`/`https` and no external dependencies.

- **Request target**: only the path+query is forwarded (the origin of an absolute-form target is dropped). A dot segment (`..`, `%2e%2e`, also behind `%2f`, `\` or `#`, multiply encoded, or with a path parameter `..;x`) is rejected with 400 before and after `pathRewrite`.
- **Headers**: hop-by-hop headers are removed. The upstream `Vary` is added to the one already set (CORS), not written over it. A header named in `Connection` is removed only when the client sent it with exactly that value, and never `content-length`/`host` — otherwise a client could strip a header set by a guard, or the body framing. `X-Forwarded-*` uses the actual TCP peer.
- **Body**: when body-parser consumed it (`req._body === true` (body-parser 1) or `req.readableEnded && req.body !== undefined` (body-parser 2)), the original bytes are sent (`keepRawBodyForProxy`); if a middleware changed `req.body`, the JSON has duplicate keys (parsers disagree on which one wins), or no raw bytes exist, `req.body` is re-serialized by content type. `content-encoding` is dropped because the parser already inflated the body. An unconsumed body is piped, with explicit `transfer-encoding: chunked` when no `content-length` remains (Node omits it for GET/DELETE, which allows request smuggling).
- **Failures**: single-settle; timeouts → 504, everything else including a throwing `onProxyRes` → 502, with already copied upstream headers removed. There is no default timeout.

- **Key exports**:
  - `interface ProxyOptions` — `target` (required), `changeOrigin?`, `pathRewrite?`, `headers?`, `secure?`, `timeout?`, `onProxyReq?`/`onProxyRes?`/`onError?`
  - `createProxyMiddleware(options): RequestHandler` — an invalid `target`, a non-http(s) one, or one with a path, query or credentials fails fast at bootstrap (throws, without printing credentials)
  - `keepRawBodyForProxy(req, res, bytes, encoding)` — body-parser `verify` hook
- **Dependencies**: `@ext/winston` (upstream-failure logging), `@lib/http/errors/errorCodes` (`ERROR_CODES`/`getHttpStatusForErrorCode` — 502/504 mapping), `httpRejection`, `errorSanitizer` (`redactUrlSecrets`), Node `http`/`https`/`url`, `qs` (form-body re-serialization).

## Import conventions

- Canonical import path: `@lib/http/routing/<file>` (e.g. `@lib/http/routing/expressRouter`).
- **Outbound (layer direction)**: routing → `@lib/http/validation` → `@lib/http/serialization`, and routing/proxy → `@lib/http/errors`. It also reaches out to `@lib/crud/*`, `@lib/data/*`, and the dev-only `@lib/devtools/*`.
- **Inbound**: `loadRoutes` is consumed by `src/core/Core.ts`, and `ExpressRouter` is consumed by `src/app/routes/**/route.ts`.
