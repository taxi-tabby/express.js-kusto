# views/ - Template Engine

The built-in EJS engine behind `res.render()`. It replaces the npm `ejs` package and matches EJS 7.0.2 (Apache-2.0, see the root `THIRD_PARTY_NOTICES.md`).

## Structure

```
views/
└── ejs.ts    # compiler, include, cache, renderFile, Express adapter
```

## ejs.ts

- **Key exports**:
  - `ejs` — the same object shape as the npm package: `compile`, `render`, `renderFile` (= `__express`), `Template`, `escapeXML`, `resolveInclude`, `clearCache`, and the replaceable `cache`, `fileLoader`, `localsName`, `promiseImpl`, `delimiter`, `openDelimiter`, `closeDelimiter`.
  - `ejsViewEngine(app)` — the Express engine. `bootstrap/Core.ts` registers it.
  - Types `EjsOptions`, `EjsData`, `EjsCache`, `EjsTemplateFunction`, `EjsCallback`, `EjsIncluderResult`.
- **How it works**: the template is split by tags, each part becomes a line of JavaScript, and `new Function` compiles the result.
- **Security rules** (each has a test in `tests/unit/http/ejs.test.ts`):
  - Every value placed in generated code is either a checked identifier (`assertIdentifier`) or a literal from `toLiteral`, which also escapes U+2028/2029 because the filename is repeated in a `//# sourceURL=` comment.
  - Options never come from render data. `ejsViewEngine` reads `view cache` and `view options` from the app it was created with, and `views` from the Express View (`this.root`, so a mounted sub-app uses its own folders). A request that fills `settings` changes nothing. A sub-app that needs its own `view options` must register `ejsViewEngine(sub)` itself.
  - A cached template is reused only when it was compiled with the same options. The function holds `escape` and `context`, so sharing by filename alone would leak them.
  - Options, locals and the cache are copied into objects without a prototype (`ownCopy`), so a polluted `Object.prototype` does not reach them.
  - `include()` accepts any path, `../` and absolute ones too, exactly like EJS. Never pass request data to it.
- **Differences from EJS 7** are listed at the top of the file. Keep that list in sync.

**Depends on**: `@ext/winston`, `node:fs`, `node:path`, Express types. **Used by**: `bootstrap/Core.ts`, `src/core/index.ts`.
