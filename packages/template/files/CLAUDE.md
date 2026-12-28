# CLAUDE.md

This project is a REST API server built with [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto), a convention-over-configuration layer on Express 5 and Prisma. The framework is the npm package `@expressjs-kusto/core`; all project code is in `src/app/`.

## Rules

- Never edit `node_modules/@expressjs-kusto/core` or `.kusto/` (generated). Extend the framework from `src/app/` instead.
- Read the `AGENTS.md` of a folder in `src/app/` before you change files there. It describes the conventions of that folder.
- Express 5 route syntax: named wildcards (`/*name`), optional groups (`{...}`). `req.body` is `undefined` when no body parser matched.
- `router.CRUD()` requires `only` or `except`, and `allowedAttributes` when it opens `create` or `update`. Any action that returns rows also requires `serialize`, the fields clients may see: use `{ pick: [...] }`, since `'all'` and `omit` also publish fields added later, and never `'all'` on a model with a secret such as `passwordHash`. Relations stay closed unless `allowedIncludes` names them, and each opened relation needs its fields in `serializeIncludes`. `WITH()` guards only the next route; use the folder's `middleware.ts` for a whole folder.
- Do not use `$runDistributedTransaction()`.
- In server code, log with `log` from `@ext/winston`, not `console`.

## Commands

```bash
npm run dev          # development server, restarts on changes
npm run build        # production bundle in dist/ (generates Prisma clients and types first)
npm run serve        # run the bundle
npm run typecheck
npm run lint
npm test             # jest, tests/**/*.test.ts
npm run generate     # types of src/app/{db,injectable,repos} into .kusto/generated/
npm run db -- generate --all
npm run db -- migrate -t dev -n "name" -d default
```

## Layout

- `src/app/routes/**/route.ts`: the folder path is the URL (`users/[userId]/route.ts` -> `/users/:userId`). Each file does `export default router.build()`.
- `src/app/routes/**/middleware.ts`: middleware of that folder. The one at the top is the global stack.
- `src/app/db/<name>/schema.prisma`: one database per folder. The URL comes from `<NAME>__KUSTO_RDB_URL`, never from the schema.
- `src/app/repos/*.repository.ts`: repositories, `repo.getRepository('name')`.
- `src/app/injectable/**`: `*.module.ts` services (`injected.name`) and `*.middleware.ts` (`router.WITH('name')`).
- `src/app/extensions/*.ts`: one file per enabled framework extension.

Handlers receive `(req, res, injected, repo, db)`.

Import the framework through `@core/*`, `@lib/*` and `@ext/*`, for example `@lib/http/routing/expressRouter`. Only the paths in the `exports` of the core's `package.json` are supported. To add an alias, change both `paths` in `tsconfig.json` and `_moduleAliases` in `package.json`.

A script or test that uses modules or repositories without starting the server must import `.kusto/generated` before the core.

Framework documentation: https://github.com/taxi-tabby/express.js-kusto/blob/main/docs/00-documentation-index.md
