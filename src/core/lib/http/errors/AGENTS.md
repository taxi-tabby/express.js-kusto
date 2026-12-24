# errors/ - Error Codes & Formatting

The sub-tier that holds the single source of truth (SSOT) for application-wide error codes, HTTP status mappings, and Prisma error mappings, and that normalizes/sanitizes arbitrary errors and formats them into CRUD/JSON:API responses.

## Structure

```
errors/
├── errorCodes.ts     # Error-code constant SSOT + status mappings + Prisma canonical mapping
├── errorFormatter.ts # Prisma error → { code, status }
├── errorHandler.ts   # Error normalization + sanitization + CRUD/JSON:API formatting
├── errorSanitizer.ts # Sensitive-information redaction SSOT (shared by errorHandler and crudHelpers)
└── httpRejection.ts  # HttpRejection (thrown intended HTTP rejection) + rejectionToBody (its one envelope)
```

## Files

### errorCodes.ts
The SSOT that centrally defines all error-code constants. Provides per-category constant groups plus a unified map, a code→HTTP status mapping, and a Prisma code→internal error code canonical mapping.

- **Main exports**:
  - Category constants: `JSON_API_ERROR_CODES`, `CRUD_ERROR_CODES`, `PRISMA_ERROR_CODES`, `HTTP_ERROR_CODES`, `MIDDLEWARE_ERROR_CODES`, `BUSINESS_ERROR_CODES`
  - Unified: `ERROR_CODES` (spread of all categories)
  - Types: `ErrorCode`, `JsonApiErrorCode`, `CrudErrorCode`, `PrismaErrorCode`, `HttpErrorCode`, `MiddlewareErrorCode`, `BusinessErrorCode`
  - `isHttpErrorStatus(value): value is number` — the single check for "usable as an error response status": an integer in 400–599. Express 5's `res.status()` throws on non-integer / out-of-range codes, so every error path that sends a status taken from an error object goes through it (`globalErrorMiddleware`'s `errorStatusOf`, `RequestHandler.sendRejection`, `crudRouteBuilder.sendMappedCrudError`, the `HttpRejection` constructor).
  - `MULTER_ERROR_TABLE` (multer code -> `{ status, detail }` SSOT: `LIMIT_FILE_SIZE` 413 / 'File too large', every other code 400, fixed framework-owned sentences) and `multerErrorStatus(code)` (pure lookup; unknown code -> 400 / 'Invalid file upload'). This leaf does NOT import multer: callers decide `instanceof multer.MulterError` (`globalErrorMiddleware`) and never use `err.message` for the public sentence.
  - Mappings: `ERROR_STATUS_MAP` (code → HTTP status, default 500), `getHttpStatusForErrorCode(code)`, `PRISMA_CANONICAL_ERROR_MAP` (Prisma `P2xxx` → `{ errorCode, httpStatus }` canonical map — unifies the duplicate maps in errorHandler/crudHelpers. P2030/P2031 are intentionally excluded and overridden per consumer)
- **Depends on**: nothing — a pure constant/mapping module. The innermost leaf of the errors tier.

### errorFormatter.ts
A thin adapter that maps Prisma errors into the `{ code, status }` used in JSON:API responses. The only surface currently in use is `mapPrismaError`.

- **Main exports**:
  - `class ErrorFormatter` — `static mapPrismaError(error): { code; status }`. `PrismaClientValidationError` → 400; `PrismaClientKnownRequestError` P2001/P2015/P2018/P2025 → 404, P2002 → 409 (DUPLICATE_ENTRY), P2003/P2004 → 400, P2014/P2017 (required relation) and P2020/P2033 (out of range) → the code and 422 of `PRISMA_CANONICAL_ERROR_MAP`, others → DATABASE_ERROR/500. An `Invalid UUID` message → INVALID_UUID/400; unknown errors fall back to INTERNAL_ERROR/500. `static prismaClientError(error)` — the same mapping for non-CRUD routes, limited to known request errors that map to a 4xx (else `undefined`).
- **Depends on**: `@lib/http/errors/errorCodes` (`ERROR_CODES`).

### errorHandler.ts
The entry point for all error handling. Normalizes arbitrary errors into a `NormalizedError`, sanitizes sensitive information (connection strings/credentials/file paths/stacks/network) per environment, then produces a CRUD- or JSON:API v1.1-formatted response.

- **Main exports**:
  - Interface `NormalizedError`
  - enum `ErrorResponseFormat` (`CRUD` / `JSON_API`)
  - `GENERIC_SERVER_ERROR` (`'Internal server error'` — the only sentence a production 5xx carries) and `publicDetail(status)` (production public sentence: `GENERIC_SERVER_ERROR` for 5xx, the status text for 4xx — library messages such as JSON-parse errors are never echoed)
  - `class ErrorHandler` — `static handleError(error, options)` (the entry point that runs normalize → applySecurity → format dispatch), `normalizeError` (a non-string `message` is converted to a string), `applySecurity`, `isSanitizing(securityOptions?)` (same production/`sanitizeDetails` decision as `applySecurity`). Internals: Prisma message/code mapping (uses `PRISMA_CANONICAL_ERROR_MAP`, with P2030/P2031 override), message/stack sanitization, `formatCrudError` / `formatJsonApiError` (`meta.implementation` is derived from the package.json name/version). **When sanitizing (production)** neither format leaks internals: JSON:API `detail` = `publicDetail(status)`, `errors[0].meta` = `{ timestamp }` only, no `jsonapi.meta.implementation`; CRUD `message` = `publicDetail(status)` and no `details`. The public `code` and `errors[0].id` remain (the id correlates with the server-side log). **Exception — framework-authored 4xx**: when the caller sets `context.authoredDetail: true` (CRUD does so only for its explicitly branded `CrudClientError`, never by guessing from an error's shape) and the status is < 500, the (`applySecurity`-sanitized) message is kept as `detail`/`message`; for 5xx the flag is ignored. Library 4xx reaching `globalErrorMiddleware` (body-parser JSON errors, param parsing, ad-hoc `.status` errors) never set it and stay masked.
- **Depends on**: `@lib/http/errors/errorCodes` (`ERROR_CODES`/`PRISMA_ERROR_CODES`/`HTTP_ERROR_CODES`/`PRISMA_CANONICAL_ERROR_MAP`), `@lib/crud/crudHelpers` (`JsonApiError`/`JsonApiErrorResponse`/`ErrorSecurityOptions` types), package.json (runtime require — the implementation version string).

### errorSanitizer.ts
The single source of truth for message redaction. `errorHandler` and `crudHelpers` used to carry byte-identical copies of the same regex tables; a pattern added to only one would leak secrets through the other path, so both now delegate here.

- **Main exports**:
  - `sanitizePrismaMessage(message)` — only when the message mentions Prisma: replaces Prisma error class names and common Prisma phrases (invalid invocation, missing/unknown argument, unique/foreign-key constraint, record not found, connection string, query interpretation) with fixed user-facing phrases.
  - `removeSensitiveInformation(message)` — redacts connection strings (postgres/postgresql/mysql/mongodb/mongodb+srv/redis/sqlite/mssql/oracle), credentials (`password=`/`token=`/`api_key=`/`secret=`/bearer/authorization), home/user/system file paths, stack-trace lines (production only), and `IP:port` / `localhost:port` addresses, each replaced by `[<CATEGORY>_REDACTED]`. The pattern table is built inside the function so the `NODE_ENV`-dependent stack rule is evaluated per call.
  - `redactUrlSecrets(url)` — for logged URLs: replaces the values of secret-looking query keys (`token`, `password`, `api_key`, `signature`, …) with `[REDACTED]`; disabled by `LOG_REDACT=false`.
- **Depends on**: nothing (leaf, pure functions).

### httpRejection.ts
The "intended HTTP rejection" a handler throws: status + machine-readable code + user-facing message (+ optional structured `details`). Exists so failures get the same automatic envelope that successes get from `createHandler` — a handler writes `throw new HttpRejection(409, 'NOT_OPEN', 'closed', { field: 'x' })` instead of hand-writing `res.status(...).json(...)`.

- **Main exports**:
  - `class HttpRejection extends Error` — constructor `(status, code, message, details?)`; **throws `TypeError` at construction unless `status` passes `isHttpErrorStatus`** (a rejection is by contract a 4xx/5xx; a bad status is a route bug and surfaces as a generic 500 + Error log instead of sending the route's user-facing sentence under a wrong status); readonly `status`, `code`, `details?: Readonly<Record<string, unknown>>`. `details` is a **product contract** merged into `error` and sent in **every environment** (unlike `sendError`'s dev-only `details`). Its message is never sanitized in production — it was written for the user. Keep internal identifiers/stacks out of it (caller's responsibility).
  - `rejectionToBody(rejection)` → `{ success: false, error: { message, code, ...details }, timestamp }`. **The only place the rejection envelope shape lives**; both `RequestHandler.sendRejection` (`*_VALIDATED` path) and `globalErrorMiddleware` (verb-method path) use it, so the same throw answers with the same body regardless of how the route was registered. **Exception — CRUD routes**: an `HttpRejection` thrown from a `CRUD()` hook is answered by `crudRouteBuilder.sendMappedCrudError` in the JSON:API `errors[]` envelope (its status/code/message; `details` not carried; 5xx sentence masked) so a CRUD resource keeps one error envelope.
- **Depends on**: `@lib/http/errors/errorCodes` (`isHttpErrorStatus`, same tier) only; takes no `res`, which is what lets both `validation` and `routing` depend on it.
- **Re-exported** from `@core` (`HttpRejection`, `rejectionToBody`).

## Import conventions

- Canonical import path: `@lib/http/errors/<file>` (e.g. `@lib/http/errors/errorCodes`).
- **Outbound**: errorFormatter/errorHandler → `@lib/http/errors/errorCodes` (same-tier leaf). errorHandler additionally depends on `@lib/http/errors/errorSanitizer` (same tier) and `@lib/crud/crudHelpers` (types). errorCodes has no dependencies.
- **Inbound**: `@lib/http/validation/requestHandler` and `@lib/http/routing/frameworkMiddleware` (`httpRejection` — the rejection envelope), `@lib/http/routing/expressRouter` (CRUD error responses), `@lib/http/routing/proxyMiddleware` (502/504 codes/statuses), `@lib/crud/*` (crudHelpers → `errorSanitizer`/`errorHandler`/`errorCodes`; crudRouteBuilder → `errorHandler`/`errorFormatter`/`errorCodes`/`httpRejection`), and `@core/bootstrap/Core` (`ErrorHandler.isSanitizing` for `/healthz`) consume this tier.
