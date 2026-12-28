# extensions/ - Extension System (CoC plugins)

The dependency-free core capability that lets an external npm package add `ExpressRouter`
methods, lifecycle hooks, and build hooks without modifying `src/core`. Extensions are
discovered from the convention folder `src/app/extensions/` and applied during boot.
This tier holds only the contract + a small registry/loader; the framework ships zero
extension dependencies, and an unused extension adds nothing to the project.

## Structure

```
extensions/
├── extensionTypes.ts     # contract types + defineExtension() + isKustoExtension()
├── extensionRegistry.ts  # singleton store; runs onInit/onShutdown/onBuild hooks
└── loadExtensions.ts     # CoC discovery of src/app/extensions/*.ts; applies router methods
```

## Files

### extensionTypes.ts
Defines the extension contract and the context shapes hooks receive.

- **Key exports**:
  - `interface KustoExtension` — `name`, optional `version`, `routerMethods?` (name -> impl), `onInit?`, `onShutdown?`, `onBuild?`.
  - `type RouterMethodImpl`, `interface RouterContext` (re-exported from `@lib/http/routing/expressRouter` — the single source of truth for the router context).
  - `interface ExtensionInitContext` (`app`, `config`, `registerMiddleware`, `log`; external log outputs are added here with `log.addOutput`), `interface ExtensionShutdownContext` (`graceMs`, `drained`: resolves when no request is running, `log`), `interface ExtensionBuildContext` (`rootDir`, `appDir`, `isProduction`, `log`), `interface ExtensionRuntimeConfig` (a structural subset of `CoreConfig`, declared locally to avoid a back-edge into the bootstrap tier).
  - `function defineExtension(ext)` (identity helper for authoring with full inference), `function isKustoExtension(value)` (runtime shape guard used by the loader).
- **Dependencies**: type-only `express`, `@ext/winston` (for `typeof log`), and `@lib/http/routing/expressRouter` (`RouterContext`/`RouterMethodImpl`). No runtime imports.

### extensionRegistry.ts
Singleton that stores loaded extensions and runs their hooks.

- **Key exports**: `const extensionRegistry` (`register`, `getAll`, `runInit(ctx)`, `runShutdown(ctx)`, `runBuild(ctx)`, `clear()` for tests). `onInit` and `onBuild` run in registration order and re-throw to fail-fast. `runShutdown` runs the hooks of all extensions whose `onInit` completed at the same time and never rejects: it logs a failed hook, and leaves behind one that takes 5s (`SHUTDOWN_SETTLE_MS`) longer than `graceMs`. Router methods are NOT stored here — the loader applies them directly to the `ExpressRouter` prototype.
- **Dependencies**: `@ext/winston`, type-only `@lib/extensions/extensionTypes`.

### loadExtensions.ts
Discovers and applies extensions from the convention folder, in BOTH dev and the webpack build.

- **Key exports**: `default loadExtensions(dir = './src/app/extensions'): KustoExtension[]` — validates each activation's default export with `isKustoExtension`, registers its `routerMethods` on `ExpressRouter` immediately (must precede route loading), collects it in the registry, and returns the loaded list. Activations are processed in filename order; skips `.d.ts`, `index`, `AGENTS`. Also exports `isExtensionFile(name)` (the activation-file predicate) and `bundledExtensionsToDiscovered(mod)` (the pure build-branch mapping).
- **Dual discovery (mirrors routes)**: in **dev** (`WEBPACK_BUILD !== 'true'`) it scans `src/app/extensions/*.ts`/`*.js` at runtime and `require`s each (no-op `[]` when the folder is absent). In the **webpack build** (`WEBPACK_BUILD === 'true'`) the raw activation files are NOT bundled, so a runtime fs scan + `require` fails; instead it calls `getProject().extensions`, which returns the bundled `.kusto/build/extensions-map`. That map is codegen'd at build time by `src/core/scripts/generate-extensions-map.js` (static default imports of every activation, plus a parallel `extensionSources` array used for diagnostic labels → webpack bundles them), wired into `generate.js`'s build scripts. Without this, extension methods (e.g. `GET_REACT`) are never registered in the build and routes that call them fail with "X is not a function". The build-branch mapping (`{ extensions, extensionSources }` → discovered list, with index fallback) is the pure `bundledExtensionsToDiscovered`, unit-tested by `tests/unit/extensions/bundled-extensions.test.ts`; the codegen path transform by `generate-extensions-map.test.ts`; the full build→serve wiring is covered by manual E2E.
- **SSOT note**: `isExtensionFile` is necessarily duplicated in the JS codegen (`.js` build script can't import the `.ts` runtime module); dev and build MUST classify the same files, so `tests/unit/extensions/extension-file-filter-parity.test.ts` guards their equivalence.
- **Dependencies**: `fs`/`path`, `@ext/winston`, `@lib/http/routing/expressRouter` (`ExpressRouter.registerMethod`), `@lib/extensions/extensionTypes`, `@lib/extensions/extensionRegistry`, `@core/register` (build only: `getProject().extensions`).

## Import conventions

- Canonical import path: `@lib/extensions/<file>`.
- **Outbound (one-way)**: extensions → `@lib/http/routing` (for `RouterContext`/`ExpressRouter.registerMethod`) and `@ext/winston`. It must NOT depend on the bootstrap tier (hence the local `ExtensionRuntimeConfig`).
- **Inbound**: `src/core/bootstrap/Core.ts` calls `loadExtensions()` before route loading and runs `extensionRegistry.runInit()` after Express setup and `runShutdown()` in `Core.shutdown()`; the `kusto` CLI (`kusto extensions build`) runs `extensionRegistry.runBuild()`. `src/core/index.ts` re-exports `defineExtension` and the contract types as public API.
