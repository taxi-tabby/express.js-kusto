# Express.js-Kusto project

A REST API server built with [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto). The framework is installed from npm as `@expressjs-kusto/core`. Your code goes in `src/app`.

## Getting started

```bash
npm install
npm run dev
```

Open http://localhost:3000 for the start page and http://localhost:3000/docs for the API documentation. The settings are in `.env`. If the file is missing, copy `.env.template` to `.env`.

To use a database, add your models to `src/app/db/default/schema.prisma` and set `DEFAULT__KUSTO_RDB_URL` in `.env`. The default is PostgreSQL. For MySQL or SQLite, first change `provider` in the schema and install `@prisma/adapter-mariadb@7` or `@prisma/adapter-better-sqlite3@7`. Then run:

```bash
npx kusto db migrate -d default -t dev -n "init"
npx kusto db generate -d default
```

Keep `prisma` and `@prisma/client` on version 7. Prisma 8 is a different ORM and does not work with this framework.

If you do not need a database, delete the `src/app/db/default` folder and `src/app/repos/example.repository.ts`.

## Folders

| Folder | Contents |
|---|---|
| `src/app/routes` | Routes. The folder structure becomes the URL: `users/[id]/route.ts` serves `/users/:id`. |
| `src/app/db` | One folder per database |
| `src/app/repos` | Repository classes for database work |
| `src/app/injectable` | Modules passed to handlers (`*.module.ts`) and named middleware for `router.WITH()` (`*.middleware.ts`) |
| `src/app/extensions` | Files that enable extensions |
| `src/app/views` | EJS templates |

Each folder has an `AGENTS.md` file that explains how to use it.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Starts the development server and restarts it when a file changes |
| `npm run build`, then `npm run serve` | Builds and runs the production bundle |
| `npm run typecheck`, `npm run lint`, `npm test` | Runs the checks. Put tests in `tests/`, named `*.test.ts`. |
| `npx kusto db <command>` | Runs Prisma tasks such as migrations. See `npx kusto db --help`. |
| `npx kusto monitor` | Shows the status of the running development server |

To update the framework, run `npm install @expressjs-kusto/core@latest`.

The `Dockerfile` is written for npm. With pnpm or yarn, change the lines that copy `package-lock.json` and run `npm ci`. `.env` is not copied into the image, so pass settings such as `DEFAULT__KUSTO_RDB_URL` when you start the container.

## Documentation

[Framework documentation](https://github.com/taxi-tabby/express.js-kusto/blob/main/docs/00-documentation-index.md) (in Korean)
