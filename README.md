# Express.js-Kusto

A TypeScript framework for building REST APIs on Express 5. Folders become URLs, databases and services are discovered from where you put their files, and one line generates a JSON:API endpoint for a Prisma model.

[![npm](https://img.shields.io/npm/v/@expressjs-kusto/core)](https://www.npmjs.com/package/@expressjs-kusto/core)

## Features

- **Folder-based routing**: `src/app/routes/users/[id]/route.ts` serves `/users/:id`. Handlers are added with a chainable `ExpressRouter`.
- **Multiple databases (Prisma 7)**: each folder in `src/app/db/` is a separate database. PostgreSQL, MySQL and SQLite are supported.
- **Generated CRUD endpoints**: `router.CRUD()` adds JSON:API v1.1 endpoints with filtering, sorting, pagination and related resources.
- **Request validation**: methods such as `POST_VALIDATED` check the request and the response against a schema.
- **Dependency injection and repositories**: files in `src/app/injectable/` and `src/app/repos/` are found automatically and passed to handlers with generated types.
- **API documentation**: OpenAPI 3.1 and Swagger UI are generated from your routes during development.
- **Extensions**: React pages, WebSockets, scheduled jobs, a task queue, rate limiting and Prometheus metrics are [separate packages](./docs/10-extension-system.md#공개된-확장).

## Requirements

- Node.js 20.19 or later in the 20.x line, 22.12 or later in the 22.x line, or 24 and later
- Prisma 7, which new projects already include and which receives fixes until June 22, 2028. Prisma 8 is a different ORM without `PrismaClient` and [does not work with this framework](./docs/03-database-management.md#prisma-는-7-을-씁니다). See the [plan after Prisma 7](./docs/03-database-management.md#prisma-7-이후의-계획).

## Quick start

```bash
npx create-kusto-app@latest my-app
cd my-app
npm run dev
```

The first command asks a few questions. Press Enter to accept the defaults, or add `-y` to skip them. If you choose not to install dependencies, run `npm install` before `npm run dev`.

Open http://localhost:3000 for the start page and http://localhost:3000/docs for the API documentation.

The new project installs the framework from npm as [`@expressjs-kusto/core`](https://www.npmjs.com/package/@expressjs-kusto/core), so your repository contains only your own code. The settings are in `.env`, which is created from `.env.template`. Values in `.env.dev` (development) or `.env.prod` (production) replace those in `.env`, and real environment variables replace both.

### Options

| Option | Description |
|---|---|
| `--react` | React frontend (server-side or client-side rendering) |
| `--socket` | WebSocket routes |
| `--schedule` | Scheduled jobs (cron) |
| `--queue` | Background task queue (Redis or PostgreSQL) |
| `--rate-limit` | Rate limiting |
| `--metrics` | Prometheus metrics (Node.js 22, 24 or 26+) |
| `--no-install` | Do not install dependencies |
| `--no-git` | Do not create a git repository |
| `--pm <npm\|pnpm\|yarn>` | Package manager (default: detected automatically) |
| `--ref <branch\|tag>` | Template version to download (default: `template`) |
| `-y`, `--yes` | Accept the defaults without asking |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show the version |

For example, to start with a React frontend:

```bash
npx create-kusto-app@latest my-app --react
```

`npm create kusto-app@latest my-app`, `pnpm create kusto-app my-app` and `yarn create kusto-app my-app` also work. To pass options, use the `npx` form, because `npm create` does not forward them without an extra `--`.

## Your first route

Create `src/app/routes/hello/[name]/route.ts`:

```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET(async (req, res) => {
    res.json({ message: `Hello, ${req.params.name}` });
});

export default router.build();
```

`GET /hello/world` now returns `{"message":"Hello, world"}`.

Handlers receive five arguments: `(req, res, injected, repo, db)`. The last three give you your modules, repositories and database clients. In middleware, use `req.kusto` to reach the same things.

## Your first CRUD endpoint

These steps need a running PostgreSQL server. For another database, first change `provider` in `src/app/db/default/schema.prisma` and install its adapter:

| Database | `provider` | Adapter | Example URL |
|---|---|---|---|
| PostgreSQL | `postgresql` | Included in new projects | `postgresql://user:password@localhost:5432/mydb` |
| MySQL | `mysql` | `npm install @prisma/adapter-mariadb@7` | `mysql://user:password@localhost:3306/mydb` |
| SQLite | `sqlite` | `npm install @prisma/adapter-better-sqlite3@7` | `file:./dev.db` |

1. Add a model to `src/app/db/default/schema.prisma`:

    ```prisma
    model User {
      id    Int    @id @default(autoincrement())
      email String @unique
      name  String
    }
    ```

2. Set the database URL in `.env`. The variable name comes from the folder name: `src/app/db/default/` uses `DEFAULT__KUSTO_RDB_URL`, and `src/app/db/myData/` would use `MY_DATA__KUSTO_RDB_URL`.

    ```bash
    DEFAULT__KUSTO_RDB_URL=postgresql://user:password@localhost:5432/mydb
    ```

3. Create the table and generate the client:

    ```bash
    npx kusto db migrate -d default -t dev -n "init"
    npx kusto db generate -d default
    ```

4. Create `src/app/routes/users/route.ts`:

    ```typescript
    import { ExpressRouter } from '@lib/http/routing/expressRouter';

    const router = new ExpressRouter({ tag: 'Users' });

    router.CRUD('default', 'user', {
        only: ['index', 'show'],
        serialize: { pick: ['name'] }, // the only fields clients can read, besides the id
    });

    export default router.build();
    ```

This adds `GET /users` and `GET /users/:id`. `serialize` is required: it names the fields clients can read, so a `passwordHash` you add later stays private. Relations stay closed until you name them in `allowedIncludes`, and you choose their fields in `serializeIncludes`. The list requires pagination, for example `GET /users?page[number]=1&page[size]=10`.

You always choose which actions to open with `only` or `except`. If you open `create` or `update`, you also list the fields clients may set in `allowedAttributes`. CRUD endpoints have no authentication of their own: anyone can call `index` and `show` too. Read the [authentication guide](./docs/15-authentication.md) before you open data that is not public, or any of `create`, `update` and `destroy`.

## Project structure

| Folder | Contents |
|---|---|
| `src/app/routes` | Routes. Only `route.ts` and `middleware.ts` files are loaded. |
| `src/app/db` | One folder per database, each with a `schema.prisma` |
| `src/app/repos` | Repository classes (`*.repository.ts`) |
| `src/app/injectable` | Injected modules (`*.module.ts`) and named middleware (`*.middleware.ts`) |
| `src/app/extensions` | One file per enabled extension |
| `src/app/views` | EJS templates |

## Development tools

These work only when `NODE_ENV=development`.

| Tool | Where | Needs |
|---|---|---|
| API documentation | http://localhost:3000/docs | `AUTO_DOCS=true` |
| OpenAPI file | http://localhost:3000/docs/openapi.json | `AUTO_DOCS=true` |
| Route list | http://localhost:3000/docs/dev | `AUTO_DOCS=true` |
| CRUD schema API | http://localhost:3000/api/schema | `ENABLE_SCHEMA_API=true` |
| Live monitor | `npx kusto monitor` in a second terminal | A running development server |

The schema API is off in new projects. The schema API and the monitor accept requests only from the same computer.

## Production

```bash
npm run build
npm run serve
```

The build creates `dist/server.js`. It still needs `node_modules` at run time, including the development dependencies that contain Prisma. New projects include a `Dockerfile` for npm that handles this. With pnpm or yarn, change its lockfile and install steps.

## Updating

If the project installs the framework from npm:

```bash
npm install @expressjs-kusto/core@latest
```

Version 0.4.0 changes the defaults of `CRUD()`. Read the [0.4.0 migration guide](./docs/18-migration-0.4.0.md) before you upgrade from 0.3 or earlier. Version 0.5.0 no longer installs `cors`, `dotenv`, `ejs`, `winston` and some other packages for you, and views follow EJS 7: see the [0.5.0 migration guide](./docs/19-migration-fewer-dependencies.md). Version 0.6.0 checks array elements against `items` and adds fields to the 422 response: see the [0.6.0 migration guide](./docs/22-migration-0.6.0.md). Version 0.7.0 makes every `CRUD()` that returns rows name its public fields and gives validated data exact types: see the [0.7.0 migration guide](./docs/23-migration-0.7.0.md).

If the project has a `src/core` folder, [move it to the npm package](./docs/17-migration-npm-package.md):

```bash
npx @expressjs-kusto/core@latest migrate
```

If you are on 0.2.12 or earlier, first run `npx kusto update apply`, which installs 0.4.0, the last zip update, and follow the migration guides below, from 0.2.9 to 0.2.13, before you switch.

## Documentation

The detailed documentation is in Korean. Start with the [index](./docs/00-documentation-index.md).

| Guide | Topic |
|---|---|
| [Core architecture](./docs/01-core-architecture.md) | Startup and configuration |
| [Routing](./docs/02-routing-system.md) | Routes, middleware and validation |
| [Databases](./docs/03-database-management.md) | Prisma schemas, migrations and the `db` command |
| [Dependency injection](./docs/04-injectable-system.md) | Modules and named middleware |
| [Repositories](./docs/05-repository-pattern.md) | Data access classes |
| [CRUD router](./docs/06-crud-router.md) | Generated endpoints and access rules |
| [Authentication](./docs/15-authentication.md) | Login, tokens and row ownership |
| [CRUD schema API](./docs/08-crud-schema-api.md) | Reading model information during development |
| [Live monitor](./docs/09-dev-monitor.md) | The `kusto monitor` dashboard |
| [Logging](./docs/20-logging.md) | Where logs go: console, files, CloudWatch or your own |
| [Testing](./docs/21-testing.md) | Boot checks, replacing modules and middleware, requests without a port |
| [Extensions](./docs/10-extension-system.md) | Published extensions and writing your own |
| [Zip updates](./docs/07-update-system.md) | `kusto update` for projects with `src/core` |

Migration guides: [0.2.9](./docs/11-migration-0.2.9.md), [0.2.11](./docs/12-migration-0.2.11.md), [0.2.12](./docs/13-migration-0.2.12.md), [0.2.13](./docs/14-migration-0.2.13.md), [0.3.0](./docs/16-migration-core-register.md), [npm package](./docs/17-migration-npm-package.md), [0.4.0](./docs/18-migration-0.4.0.md), [0.5.0](./docs/19-migration-fewer-dependencies.md), [0.6.0](./docs/22-migration-0.6.0.md), [0.7.0](./docs/23-migration-0.7.0.md).

## Working on the framework

This repository contains the framework itself in `src/core`. To run it from source:

```bash
git clone https://github.com/taxi-tabby/express.js-kusto.git
cd express.js-kusto
npm install
cp .env.template .env
npx kusto db generate --all
npm run dev
```

Read the `AGENTS.md` file in a folder before you change anything there.

| Command | What it does |
|---|---|
| `npm test` | Runs all tests |
| `npm run test:unit` | Runs the unit tests |
| `npm run test:integration` | Runs the integration tests |
| `npm run test:cli` | Runs the command-line tests |
| `npm run test:coverage` | Runs all tests and reports coverage |
| `npm run lint`, `npm run typecheck` | Checks the code |

To make a release, use `npx kusto release`. See [Publishing](./packages/core/PUBLISHING.md) (in Korean).

Tests that need a database use temporary SQLite files. To run them on PostgreSQL, use the settings of the PostgreSQL jobs in [`test.yml`](./.github/workflows/test.yml).

To hide bulk formatting commits from `git blame`, run `git config blame.ignoreRevsFile .git-blame-ignore-revs`.

## License

[MIT](./LICENSE)
