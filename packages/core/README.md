# @expressjs-kusto/core

The core of [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto), a TypeScript framework for building REST APIs on Express 5 and Prisma 7.

## New projects

```bash
npx create-kusto-app@latest my-app
```

This creates a complete project with this package already set up. The rest of this page is a reference, not a complete setup guide. To add the package by hand, start from the `src/index.ts`, `tsconfig.json` and `webpack.config.js` of a generated project.

## Projects with a `src/core` folder

```bash
npx @expressjs-kusto/core migrate
```

This replaces the copied framework in `src/core` with this package. By default it only shows what would change. Add `--apply` to change the files. If the project is on 0.2.12 or earlier, first run `npx kusto update apply` and follow the migration guides from 0.2.9 to 0.2.13. See the [migration guide](https://github.com/taxi-tabby/express.js-kusto/blob/main/docs/17-migration-npm-package.md) (in Korean).

## Installation

Node.js 20.19+ (20.x), 22.12+ (22.x), or 24 and later is required.

```bash
npm install @expressjs-kusto/core express@5 @prisma/client@7
npm install -D prisma@7 typescript@5 ts-node @types/node @types/express
```

**Use Prisma 7.** Without a version number, `npm install prisma` installs Prisma 8, a different ORM without `PrismaClient` that does not work with this framework. `npm audit fix --force` can also change Prisma to 8, so do not use it. Prisma 7 receives fixes until June 22, 2028; see the [plan after that](https://github.com/taxi-tabby/express.js-kusto/blob/main/docs/03-database-management.md#prisma-7-이후의-계획) (in Korean).

Install only the adapter for your database:

| Database | Package |
|---|---|
| PostgreSQL | `@prisma/adapter-pg@7` |
| MySQL | `@prisma/adapter-mariadb@7` |
| SQLite | `@prisma/adapter-better-sqlite3@7` |

With pnpm, add this to `pnpm-workspace.yaml`. The Prisma clients generated in `src/app/db` look for `@prisma/client-runtime-utils` at the top level of the project.

```yaml
publicHoistPattern: ['@prisma/client-runtime-utils']
```

## Aliases

In `tsconfig.json`, under `compilerOptions.paths`:

```json
"@core/*": ["./node_modules/@expressjs-kusto/core/*"],
"@lib/*": ["./node_modules/@expressjs-kusto/core/lib/*"],
"@ext/*": ["./node_modules/@expressjs-kusto/core/external/*"]
```

In `package.json`, under `_moduleAliases`:

```json
"@core": "./node_modules/@expressjs-kusto/core",
"@lib": "./node_modules/@expressjs-kusto/core/lib",
"@ext": "./node_modules/@expressjs-kusto/core/external"
```

Only the paths listed in this package's `exports` are supported. The aliases can also open other files, but those may change without notice.

`src/index.ts` runs before the aliases are registered, so import by package name there:

```typescript
import * as path from 'path';
import { registerModuleAliases } from '@expressjs-kusto/core/external/moduleAliases';

registerModuleAliases(path.resolve(__dirname, '..'));
```

## The `kusto` command

| Command | What it does |
|---|---|
| `npx kusto dev` | Starts the development server and restarts it when a file in `src` or a `.env*` file changes. Needs `ts-node`. `--serve` runs `dist/server.js` instead |
| `npx kusto db generate --all` | Generates the Prisma clients |
| `npx kusto db migrate -d default -t dev -n "init"` | Creates and applies a migration |
| `npx kusto generate` | Generates the framework types |
| `npx kusto extensions build` | Runs the build steps of extensions |
| `npx kusto monitor` | Shows the status of the running development server |

You can run it from any folder inside the project. File path options are relative to the folder you run it from. The project is the nearest folder whose `package.json` lists `@expressjs-kusto/core` as a dependency, so in a monorepo each app must list it.

## Updating

```bash
npm install @expressjs-kusto/core@latest
```

`kusto update` is only for projects with a `src/core` folder. Here it changes nothing, prints the command above and exits with code 1.

## Generated types

The types of your modules, repositories and databases are written to `.kusto/generated/`. They are refreshed each time you start the server from source. To refresh them yourself, run `npx kusto generate`.

## Production bundles

The webpack bundle **must include this package**. The server does not start if it is left external, because webpack must replace `process.env.NODE_ENV` and `process.env.WEBPACK_BUILD` inside it. The `webpack.config.js` of a generated project does this. If yours uses `webpack-node-externals`:

```js
externals: [nodeExternals({ allowlist: [/^@expressjs-kusto\/core(\/|$)/] })];
```

## License

MIT
