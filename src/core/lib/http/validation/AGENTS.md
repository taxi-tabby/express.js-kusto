# validation/ - Request/Response Validation (Validation Engine)

The sub-tier that provides the engine responsible for the request-validation middleware and response-schema filtering of `_VALIDATED` routes, plus a field-level schema validator (type/length/pattern/enum/custom).

## Structure

```
validation/
├── requestHandler.ts   # *_VALIDATED engine (RequestConfig/ResponseConfig/ValidatedRequest)
└── validator.ts        # field schema validator (type/length/pattern/enum/custom)
```

## Files

### validator.ts
A static validator that checks data field by field against a schema (`Schema`) and returns a result containing only the fields that passed validation.

> Note: this validator intentionally does NOT do SQL/XSS/command-injection denylisting. SQL injection is structurally prevented by Prisma's parameterized queries; XSS is an output-encoding concern (handle at render time, not on input); and the request path never shells out. An input denylist here only produced false positives (on legitimate code/markdown/HTML/SQL text, and even on outbound response data) and was trivially bypassable, so it was removed. Do not re-add it.

- **Main exports**:
  - Types/interfaces: `ValidationError`, `ValidationResult`, `ValidatorType`(`string`/`number`/`boolean`/`array`/`object`/`email`/`url`/`uuid`/`file`/`binary`/`buffer`), `EnumValue`(what `enum` accepts; the odd-looking `''`/`0` next to `string & {}`/`number & {}` make TypeScript keep `enum: ['a', 'b']` as literals without `as const`), `FieldSchema`(`type`/`required`/`min`/`max`/`minLength`/`maxLength`/`default`/`protocols`/`pattern`/`enum`/`custom`/`format`/`contentType`/`mediaType`/`properties`/`items`/`example`/`sensitive`/`confidential`, etc.), `Schema`
  - `class Validator` — `static validate(data, schema, mode?: ValidationMode)`, `validateBody` / `validateQuery` / `validateParams`. The result holds only declared fields: converted values for a request, the original values for a response.
- **Rules**:
  - `number` accepts a whole decimal string only (`'5abc'`, `'0x1F'`, integers beyond the safe range are rejected); `boolean` accepts `true`/`false`. `pattern` is tested on the original value with `lastIndex` reset.
  - `properties` of an `object` is validated recursively; errors use dotted paths (`address.zip`) and undeclared nested keys are dropped.
  - `items` of an `array` validates every element as a field, after the length limits; error paths are `tags[1]`, `rows[0].id`. At most 20 element errors are collected per array (`MAX_ITEM_ERRORS`). A `null` element is rejected unless `items.required` is `false`. In a request, an `''` element is never a "clear this field" value: only a `string` element may be `''`, and every rule still applies to it. Without `items` the elements are not looked at.
  - `enum` on an array is checked per element (for a request after `items` conversion; for a response against the original elements, so prefer an `enum` inside `items`). `default` fills only `undefined` (cloned per call).
  - Optional fields: `null` always passes, and `''` passes as a "clear this field" value — except for fields with `enum`/`pattern` and the types `email`/`uuid`/`url`/`number`/`boolean`, which reject `''`.
  - `url` accepts only http/https unless `protocols` is given.
  - `sensitive`/`confidential` fields (and objects or arrays containing one) report `[REDACTED]` instead of the value.
  - `mode: 'response'`: checks never change a value. A numeric/boolean string in a `number`/`boolean` field is checked as converted but sent as the original string (a decimal string keeps its precision), and the mismatch is logged at Warn once per `FieldSchema` object, without the value. `''` is a valid value everywhere, `url` schemes are not restricted, and removed undeclared fields are logged at Warn (inside array elements once per `Schema` object).
- **Dependencies**: `@ext/winston`(logging of extra fields), `@lib/crud/primaryKeyParsers`(`UUID_REGEX`, the UUID-format SSOT). Otherwise a pure validation utility.

### requestHandler.ts
The core engine for the `_VALIDATED` family of routes. It creates the request-validation middleware and, after the handler runs, processes the response through a (serialize → schema filter/validate → send) pipeline. In development mode it statically analyzes the handler source to warn about or block status codes that are declared in `ResponseConfig` but not implemented.

- **Main exports**:
  - Interfaces: `RequestConfig`(`body`/`query`/`params`: `Schema`), `ResponseConfig`(`{ [statusCode]: Schema }` plus the config-level `__skipImplementationCheck?: readonly number[]` — status codes the static implementation scan skips; only numeric keys are treated as status codes), `HandlerConfig`(`request`/`response`/`serialize`/`sourceInfo`), `ValidatedRequest<TConfig>`(`req.validatedData.{body,query,params}` type inference), `ApiResponse`
  - Types: `ValidatedData<TSchema>`(public: the data a request schema yields, for `ValidatedData<typeof schema>` with a schema declared `satisfies Schema`), `ExtractFieldType<T>`(field → TS type inference: `enum` becomes a union of its values, `properties` and `items` become typed, an `object` without `properties` is `any`; optional fields inside an object include `null`, because the validator lets it through), `ResponseBody<TConfig, TStatus>`(type-only: what a handler may return for a status, for `return {...} satisfies ResponseBody<typeof response, 200>`; string fields also accept values serialized to a string: BigInt/Date/`toJSON`/bytes), `InvalidField`
  - `class RequestHandler` — `static validateRequest(config)`(422 validation middleware; validates `req.body ?? {}` — under Express 5 / body-parser 2 `req.body` is `undefined` when no parser matched, so a missing body yields 422 for required fields rather than a 500; the 422 always carries `error.code: 'VALIDATION_ERROR'` and `error.fields: [{ source, field }]`, while the sent values and reasons stay in the development-only `details`), `validateAndFilterResponse(data, schema)` (per element for an array), `sendSuccess` (serializes BigInt/Date/`toJSON`/bytes **before** validation; `success` is `statusCode < 400`; unless `NODE_ENV === 'development'` — fail-closed via `ErrorHandler.isSanitizing()` — its 500s for an undeclared status code / failed response validation say only `GENERIC_SERVER_ERROR`) / `sendError(res, status, message, code?, details?, fields?)` (optional machine-readable `code` is the 4th arg; dev-only `details` moved to 5th; **0.2.8 compat shim**: a non-string 4th arg is treated as `details`, never emitted as `error.code`; `details` is sent only when `ErrorHandler.isSanitizing()` is false, i.e. `NODE_ENV === 'development'`), `sendRejection(res, rejection)` (sends an `HttpRejection` via `rejectionToBody` — details survive in production; a status that fails `isHttpErrorStatus` (mutated after construction) is sent as 500 instead of making Express 5's `res.status()` throw), `validateHandlerImplementation`(static-analysis heuristic, per-entry `__skipImplementationCheck: true` or config-level `__skipImplementationCheck: [codes]` opt-out / `STRICT_STATUS_CODE_CHECK` enforcement; also recognizes `throw new X(<code>, ...)` even when Prettier wraps the arguments across lines, and a literal inside a condition: `status(ok ? 200 : 409)`), `createHandler(config, handler)`(validation + DI + serialize + response wrapper; with `serialize`, a direct `res.json()` is refined too; a handler that sets 204/205/304 and returns nothing ends the response — any other `undefined` is left open because the handler may still be streaming; its catch answers a client-caused Prisma error with its mapped 4xx (`ErrorFormatter.prismaClientError`, sentence masked outside development), an `HttpRejection` with its own status/code/message at Debug log level, and any other error with a 500 logged at Error level — the error's message is shown only in `development`, every other `NODE_ENV` gets `Internal server error`), `withValidation` / `withFullValidation`
  - Binding convenience functions: `createValidatedHandler`, `withValidation`, `withFullValidation`, `sendSuccess`, `sendError`
- **Dependencies**: `@lib/http/validation/validator`(`Validator`/`Schema`/`FieldSchema`), `@lib/http/serialization/serializer`(`ResponseSerializer`/`applyResponseSerializer` — serialize is applied before response-schema validation), `@lib/data/di/dependencyInjector`(DI module injection), `@lib/data/database/prismaManager` · `repositoryManager`, `@core/register`(`Injectable`), `@lib/http/errors/httpRejection`(`HttpRejection`/`rejectionToBody`), `@lib/http/errors/errorHandler`(`GENERIC_SERVER_ERROR`, `ErrorHandler.isSanitizing` — the fail-closed environment decision), `@lib/http/errors/errorCodes`(`ERROR_CODES`/`isHttpErrorStatus`), `@ext/winston`.

## Import Conventions

- Canonical import path: `@lib/http/validation/<file>` (e.g. `@lib/http/validation/requestHandler`).
- **Outbound (layer direction)**: requestHandler → `@lib/http/validation/validator` → (pure), and requestHandler → `@lib/http/serialization/serializer`. requestHandler → `@lib/http/errors/httpRejection` and `@lib/http/errors/errorHandler` (`GENERIC_SERVER_ERROR`, `ErrorHandler.isSanitizing`) — errors never imports validation, so no back-edge.
- **Inbound**: `@lib/http/routing/expressRouter` uses `RequestConfig`/`ResponseConfig`/`createHandler` in its `_VALIDATED` method implementations, and `middlewareHelpers` references the `ValidatedRequest` type.
