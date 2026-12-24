# extensions/ - Extension Activation (convention folder)

Thin activation files that turn on Kusto framework extensions for this project. Each
`*.ts` here default-exports a `KustoExtension` (usually by calling an installed extension
package's factory). The framework discovers this folder at boot, registers any new
`ExpressRouter` methods, and runs the extensions' lifecycle hooks.

This folder is **optional**: if it is absent or empty, nothing happens. An extension only
enters your dependency tree and type graph when you install its package and add an
activation file here — so unused extensions cost nothing.

## Convention

```
src/app/extensions/
├── react.ts     # default-exports a KustoExtension (e.g. react({ ... }))
└── <name>.ts    # one activation file per extension
```

```typescript
// src/app/extensions/react.ts
import { react, type ReactRouteOptions } from '@expressjs-kusto/react';

declare module '@lib/http/routing/expressRouter' {
    interface ExpressRouter {
        GET_REACT(component: string, options?: ReactRouteOptions): this;
    }
}

export default react({ /* options */ });
```

- Only `*.ts`/`*.js` files are loaded; `index`, `AGENTS`, and `*.d.ts` are skipped.
- Files load in filename order. The default export must be a valid `KustoExtension`
  (`{ name, routerMethods?, onInit?, onBuild? }`), or boot fails with a clear error.
- An extension that adds router methods needs its type augmentation in the activation file:
  a `declare module` block as above or, if the package supports it, a
  `/// <reference types="<package>/augment" />` line at the top. The `import` alone does not
  add the types (`TS2339`).

See `docs/10-extension-system.md` for the published extensions, authoring and usage details, and
`src/core/lib/extensions/AGENTS.md` for the core implementation.
