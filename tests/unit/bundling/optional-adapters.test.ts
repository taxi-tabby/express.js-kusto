import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { bundle, cleanUp, makeConfig, projectRoot, run, workDir, writeFiles } from './_bundle';
import { typecheckCore } from './_typecheck';

/**
 * DB 어댑터는 그 DB 를 쓰는 프로젝트만 설치한다. 없을 때는 타입 검사와 번들이 그대로
 * 통과해야 하고, 있을 때는 운영 번들이 Node 의 진짜 require 로 실제 패키지를 실어야 한다.
 */
const OPTIONAL_ADAPTERS = [
    '@prisma/adapter-better-sqlite3',
    '@prisma/adapter-mariadb',
    '@prisma/adapter-pg',
];

const schema = (provider: string): string =>
    `generator client {\n  provider = "prisma-client-js"\n  output = "client"\n}\ndatasource db {\n  provider = "${provider}"\n}\n`;

/** DB 하나(`shop`)를 띄워 질의 결과를 찍는 서비스. */
const main = (query: string): string => `
    const { prismaManager } = require('@lib/data/database/prismaManager');
    (async () => {
        await prismaManager.initialize();
        const client = prismaManager.getWrap('shop');
        console.log(JSON.stringify(await ${query}));
        await prismaManager.disconnectAll();
    })().catch((error) => console.log('FAILED ' + error.message));
`;

/** 받은 어댑터가 무엇인지만 알려 주는 생성 클라이언트 대역. */
const STUB_CLIENT = {
    'src/app/db/shop/client/package.json': '{ "main": "index.js" }',
    'src/app/db/shop/client/index.js': `
        exports.PrismaClient = class {
            constructor({ adapter }) { this.adapter = adapter; }
            async $connect() {}
            async $disconnect() {}
            async $queryRawUnsafe() { return [this.adapter]; }
        };
    `,
};

afterAll(cleanUp);

it('선택 어댑터가 설치되지 않아도 core 타입 검사가 통과한다', () => {
    expect(typecheckCore({ missingPackages: OPTIONAL_ADAPTERS })).toEqual([]);
}, 60000);

it('선택 어댑터가 설치되지 않아도 번들이 만들어지고, 그 DB 를 쓸 때만 설치할 이름을 알려준다', async () => {
    const [externalPackages] = makeConfig({}, { mode: 'production' }).externals;
    const file = await bundle(
        'absent',
        'production',
        {
            'main.js': `
                const { prismaManager } = require('@lib/data/database/prismaManager');
                prismaManager.createDriverAdapter('shop', 'mysql://u@h/db')
                    .catch((error) => console.log(error.message));
            `,
            'src/app/db/shop/schema.prisma': schema('mysql'),
        },
        {
            // 이 저장소에는 sqlite 어댑터가 있으므로, 없는 패키지처럼 해석에 실패하게 만든다.
            externals: [
                ({ request }: { request: string }, callback: (error?: Error) => void) =>
                    OPTIONAL_ADAPTERS.includes(request)
                        ? callback()
                        : externalPackages({ request }, callback),
            ],
            alias: Object.fromEntries(
                OPTIONAL_ADAPTERS.map((name) => [name, path.join(workDir, 'not-installed', name)]),
            ),
        },
    );
    expect(run(file, '')).toBe(
        "Database 'shop' (mysql) needs the '@prisma/adapter-mariadb' package. Run: npm install @prisma/adapter-mariadb",
    );
}, 60000);

it('운영 번들이 sqlite 데이터베이스를 연다', async () => {
    const dir = path.join(workDir, 'sqlite');
    writeFiles(dir, {
        'src/app/db/shop/schema.prisma': `${schema('sqlite')}model Item {\n  id Int @id\n  name String\n}\n`,
    });
    const generated = spawnSync(
        process.execPath,
        [
            path.join(projectRoot, 'node_modules/prisma/build/index.js'),
            'generate',
            '--schema',
            path.join(dir, 'src/app/db/shop/schema.prisma'),
        ],
        { cwd: projectRoot, encoding: 'utf8' },
    );
    if (generated.status !== 0) throw new Error(generated.stderr);

    const databaseFile = path.join(dir, 'shop.db');
    const Database = require('better-sqlite3');
    const database = new Database(databaseFile);
    database.exec(
        `CREATE TABLE "Item" ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL); INSERT INTO "Item" VALUES (1, 'real row')`,
    );
    database.close();

    const file = await bundle('sqlite', 'production', {
        'main.js': main('client.item.findMany()'),
    });
    const url = `file:${databaseFile.replace(/\\/g, '/')}`;
    expect(run(file, `SHOP__KUSTO_RDB_URL=${url}\n`)).toBe('[{"id":1,"name":"real row"}]');
}, 120000);

it.each([
    ['mysql', 'adapter-mariadb', 'PrismaMariaDb', '(url)', 'url'],
    ['postgresql', 'adapter-pg', 'PrismaPg', '({ connectionString })', 'connectionString'],
])(
    '운영 번들이 %s 의 어댑터를 번들 옆의 node_modules 에서 싣는다',
    async (provider, name, exported, params, url) => {
        const file = await bundle(name, 'production', {
            'main.js': main("client.$queryRawUnsafe('SELECT 1')"),
            'src/app/db/shop/schema.prisma': schema(provider),
            ...STUB_CLIENT,
            [`node_modules/@prisma/${name}/package.json`]: '{ "main": "index.js" }',
            [`node_modules/@prisma/${name}/index.js`]: `
            exports.${exported} = class { constructor${params} { this.loadedWith = ${url}; } };
        `,
        });
        expect(run(file, `SHOP__KUSTO_RDB_URL=${provider}://u@h/db\n`)).toBe(
            `[{"loadedWith":"${provider}://u@h/db"}]`,
        );
    },
    60000,
);
