# db/ - Database Schema Management

Multi-database support via folder-based organization. Each subfolder represents an independent database.

## Structure

```
db/
├── default/          # "default" database
│   ├── schema.prisma # Prisma schema definition
│   └── client/       # Auto-generated Prisma client (gitignored)
├── another_db/       # Additional database (example)
│   ├── schema.prisma
│   └── client/
└── ...
```

## Conventions

- **One folder = One database**: the folder name is the database identifier (`prismaManager.getWrap('default')`)
- **`schema.prisma` required**: a folder is only recognized if it contains a Prisma schema file
- **`client/` auto-generated**: running `npm run db -- generate --all` generates a type-safe Prisma client in each folder
- **Connection via environment variable**: `{FOLDER_NAME}__KUSTO_RDB_URL` (camelCase → UPPER_SNAKE_CASE, e.g. `myData` → `MY_DATA__KUSTO_RDB_URL`). Do not write `url` in `schema.prisma`: Prisma 7 rejects it
- **Prisma 7 only**: Prisma 8 is a different ORM without `PrismaClient`. Keep `prisma` and `@prisma/*` on version 7, and do not run `npm audit fix --force`, which installs 8. Plan after Prisma 7: <https://github.com/taxi-tabby/express.js-kusto/blob/main/docs/03-database-management.md>
- **Provider auto-detection**: based on the `datasource.provider` value in `schema.prisma`, the appropriate driver adapter is loaded dynamically (postgresql, mysql, sqlite)

## Type Generation

Running `npm run generate` generates the types for all databases, consolidated into `.kusto/generated/index.ts` (not committed), to support IDE autocompletion.
