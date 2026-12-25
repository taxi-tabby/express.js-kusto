const fs = require('fs');
const path = require('path');
const { assertUniqueNames, toIdentifier, toPropertyKey } = require('./fnCamelConvert');
const { CONTRACT_MODULE } = require('./generatedOutput');

/**
 * Build the database part of `index.ts` from a list of DB folder names: the Prisma client type of each database,
 * merged into the contract's `ProjectDatabases`.
 *
 * Pure (no I/O) — the single source of truth for the codegen. An empty list is a valid state
 * (a DB-less service): no client imports, and the database name union stays `never`.
 */
function buildDatabaseTypesContent(dbFolders) {
    assertUniqueNames(
        'Database',
        dbFolders.map((dbName) => ({ name: typePrefix(dbName), file: dbName })),
    );

    const clientImports = dbFolders
        .map(
            (dbName) =>
                `import type { PrismaClient as ${typePrefix(dbName)}PrismaClient } from '@app/db/${dbName}/client';\n`,
        )
        .join('');
    const entries = dbFolders
        .map((dbName) => `    ${toPropertyKey(dbName)}: ${typePrefix(dbName)}PrismaClient;\n`)
        .join('');

    return `// Source: src/app/db/

${clientImports}
declare module '${CONTRACT_MODULE}' {
  interface ProjectDatabases {
${entries}  }
}
`;
}

/** The database part of `.kusto/generated/index.ts`, from the folders in src/app/db. */
function generateDatabaseTypes() {
    const dbPath = path.join(process.cwd(), 'src', 'app', 'db');

    // DB-less 서비스는 src/app/db 가 없을 수 있다 — 부재(또는 빈 폴더)는 빈 목록이다.
    const dbFolders = fs.existsSync(dbPath)
        ? fs
              .readdirSync(dbPath, { withFileTypes: true })
              .filter((dirent) => dirent.isDirectory())
              .map((dirent) => dirent.name)
              // schema.prisma 가 없는 폴더는 서버도 DB 로 읽지 않는다.
              .filter((name) => fs.existsSync(path.join(dbPath, name, 'schema.prisma')))
        : [];

    console.log('Found databases:', dbFolders);
    return buildDatabaseTypesContent(dbFolders);
}

/** Folder name -> type name prefix (`order-history` -> `OrderHistory`) */
function typePrefix(dbName) {
    const name = toIdentifier(dbName);
    return name.charAt(0).toUpperCase() + name.slice(1);
}

module.exports = { generateDatabaseTypes, buildDatabaseTypesContent };
