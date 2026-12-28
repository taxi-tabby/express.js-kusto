# routes/ - HTTP Routing & Global Middleware

Folder that manages Express route definitions and global middleware.

## Structure

```
routes/
├── middleware.ts   # Global middleware stack (applied to every request)
├── route.ts        # Root path (/) handler
└── api/
    └── v1/
        └── users/
            └── route.ts  # /api/v1/users handler
```

## File Convention

- **`middleware.ts`**: Array of middleware applied to that folder's path. The root (`routes/middleware.ts`) is the global policy stack, and the default is `[...defaultGlobalMiddleware()]` (helmet/CORS/cookie/body/log). **Thin and optional** — when absent, Core applies the default automatically. The essential middleware (`req.kusto`/clientIp/global error) is owned by Core, so it is not placed here.
- **`route.ts`**: HTTP endpoint definitions for that folder's path
- The folder structure is the URL path (`routes/api/v1/users/route.ts` → `/api/v1/users`)

## ExpressRouter API

```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

// Define routes with the fluent API
router
    .GET_VALIDATED(
        { query: schema },
        { 200: responseSchema },
        async (req, res, injected, repo, db) => {
            // injected: DI services, repo: repository manager, db: Prisma manager
            return { message: 'Hello' };
        },
    )
    .GET(manifestHandler, { path: '/:id/manifest' })       // explicit path via options.path
    .WITH('authJwtRequired')                                // guards ONLY the next route (POST)
    .POST(createHandler)
    .WITH('authRateLimiterDefault', { maxRequests: 100 })  // before CRUD(): guards every CRUD route
    .CRUD('default', 'user', { only: ['index', 'show', 'destroy'], serialize: { pick: ['name'] }, softDelete: { enabled: true, field: 'deletedAt' } });

export default router.build();
```

The first argument to `WITH` is the name string of a middleware registered under `injectable/`, and the second argument is the options that middleware accepts. Passing an arrow function directly is not supported.

**`WITH()` is route-scoped (breaking change in 0.2.9):** it attaches to the **next route registration only**; consecutive `WITH()` calls stack on that same route in call order; before `CRUD()` or an extension method it applies to every route that call generates; a `WITH()` left unconsumed when `build()` runs throws `[kusto] WITH() ...`. **Fail closed:** if a route registered without `WITH()` follows a `WITH()`-guarded route in the same router, `build()` throws and lists the unguarded routes (`METHOD path`) — a pre-0.2.9 file like `router.WITH('auth').GET(a).POST(b)` would otherwise silently leave `b` open. Fix it by moving file-wide guards to `USE()`/`middleware.ts`, or declare per-route intent with `new ExpressRouter({ withScope: 'route' })`. Unguarded routes registered before the first guarded one are fine. A `WITH()` before `STATIC*`/`MIDDLE_PROXY_ROUTE*` (use-based) also runs for requests that fall through to later routes. For file-wide middleware use `USE(fn)` / `MIDDLEWARE(fn)` at the top of the file (applies to every route registered after it), and for a whole folder subtree use that folder's `middleware.ts`.

Other route options:
- **`options.path`** — verb methods (`GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`HEAD`) and the `*_VALIDATED` family accept an explicit path (default `/`), e.g. `{ path: '/:id/manifest' }`. Passing it to a `*_SLUG*` method throws at registration.
- **`HEAD(handler, options?)`** — explicit HEAD handler (otherwise Express answers HEAD via the GET handler). Register it **before** the GET for the same path.
- **Parent params** — routers use `mergeParams: true`, so a parent folder segment such as `[parentId]` is visible as `req.params.parentId` in child `route.ts` handlers.
- **Uploads** — every `*_FILE` method decodes multipart params as UTF-8, so non-ASCII filenames survive in `req.file.originalname`.

## Handler Signature

```typescript
async (req: ValidatedRequest, res: Response, injected: Injectable, repo: RepositoryManager, db: PrismaManager) => any
```

Five parameters are injected automatically, and `req.validatedData` holds the validated body/query/params.

## CRUD: nothing opens unasked

Any action that returns rows (`index`, `show`, `create`, `update`, `recover`) needs `serialize`, the fields clients may see; otherwise the app does not boot. Prefer `{ pick: [...] }`: `omit` and `'all'` also publish fields added later. Never use `'all'` on a model with a secret such as `passwordHash`. A field left out cannot be filtered or sorted on either. `index` and `show` need authentication too unless the data is public.

`router.CRUD()` needs `only` or `except`. If it opens `create` or `update` it also needs `allowedAttributes`, the fields and relationships a client may set; otherwise the app does not boot. Never add fields such as `role` or an owner id there: set them in a `beforeCreate` hook. `?include_deleted=true` needs `softDelete.allowIncludeDeleted`. Use `'all'` for `allowedAttributes` or `allowedIncludes` only when every field of the models, including ones added later, may be public.

## CRUD include policy

`router.CRUD()` converts the client's `?include=author,comments.author` into a Prisma `include` and loads relations in a single query (since Prisma itself does not support lazy loading, there is no structural N+1 risk). Relations are closed until `allowedIncludes` names them, and every opened relation needs its fields chosen in `serializeIncludes` (one entry per model is enough, `'all'` = every field), otherwise the app does not boot. With a `pick` in `serialize`, name the relation there too or it is not returned. The following 4 options set the policy.

```typescript
router.CRUD('default', 'post', {
    only: ['index', 'show'],           // required: the actions to open
    serialize: { pick: ['title', 'author', 'comments'] },  // required: the fields to return
    serializeIncludes: { author: { pick: ['name'] }, comments: { pick: ['body', 'author'] } },
    maxIncludeCount: 5,                // upper limit on the number of ?include= items
    maxIncludeDepth: 3,                // upper limit on dot-path depth (a.b.c → 3)
    allowedIncludes: ['author', 'comments.author'],  // whitelist
    defaultIncludes: ['author'],       // server-forced eager-load
});
```

| Option | Behavior | On violation |
|---|---|---|
| `maxIncludeCount` | Validates the number of include items the client sent | 400 `INCLUDE_LIMIT_EXCEEDED` |
| `maxIncludeDepth` | Validates each item's dot depth | 400 `INCLUDE_DEPTH_EXCEEDED` |
| `allowedIncludes` | The relations a client may see (`'all'` = every one). When omitted, only `defaultIncludes` are open. Also applies to `select`, relation filters and sorts, and the relation routes (404). Allows an exact match or a prefix of an allowed path. Example: with `['comments.author']`, `comments` is also allowed, while `comments.posts` is rejected | 400 `INCLUDE_NOT_ALLOWED` |
| `defaultIncludes` | Merged with the client request and always loaded. Bypasses policy validation (server-trusted) | — |

Validation/merging applies to the 4 operations `index`, `show`, `create`, and `update`. **`create` / `update` also accept the `?include=` query and populate the response's `included` array.**

Note: if the client sends `?select=` at the same time, Prisma uses a select-first policy, so the eager-load effect of `defaultIncludes` is not guaranteed.
