import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PrismaManager } from '@lib/data/database/prismaManager';

/** 실제 schema.prisma 파일을 임시 프로젝트에 두고 provider, 어댑터, 접속 주소 해석을 확인한다. */
describe('PrismaManager datasource 해석', () => {
    const manager: any = PrismaManager.getInstance();
    let root: string;
    let cwdSpy: jest.SpyInstance;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-datasource-'));
        cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(root);
        manager.providerCache.clear();
    });

    afterEach(() => {
        cwdSpy.mockRestore();
        manager.configs = new Map();
        delete process.env.OLD_URL;
        delete process.env.SHOP__KUSTO_RDB_URL;
        fs.rmSync(root, { recursive: true, force: true });
    });

    function writeSchema(datasource: string): void {
        const folder = path.join(root, 'src', 'app', 'db', 'shop');
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(
            path.join(folder, 'schema.prisma'),
            `generator client {\n  provider = "prisma-client-js"\n  output = "client"\n}\ndatasource db {\n${datasource}\n}\n`,
        );
        manager.configs = new Map([['shop', { name: 'shop', schemaPath: '', isGenerated: true }]]);
    }

    it('generator 가 먼저 와도 datasource 의 provider 를 읽는다', () => {
        writeSchema('  provider = "sqlite"');

        expect(manager.getProviderForDatabase('shop')).toBe('sqlite');
        expect(manager.getDatabaseProviders()).toEqual([
            { database: 'shop', provider: 'sqlite', connected: false },
        ]);
    });

    it('sqlite 는 better-sqlite3 어댑터를 쓴다', async () => {
        writeSchema('  provider = "sqlite"');

        const adapter = await manager.createDriverAdapter('shop', 'file:./dev.db');

        expect(adapter.adapterName).toBe('@prisma/adapter-better-sqlite3');
    });

    it('어댑터 패키지가 없으면 설치할 이름을 알려준다', async () => {
        writeSchema('  provider = "mysql"');
        jest.doMock(
            '@prisma/adapter-mariadb',
            () => {
                throw Object.assign(new Error("Cannot find module '@prisma/adapter-mariadb'"), {
                    code: 'MODULE_NOT_FOUND',
                });
            },
            { virtual: true },
        );

        await expect(manager.createDriverAdapter('shop', 'mysql://h/db')).rejects.toThrow(
            "needs the '@prisma/adapter-mariadb' package. Run: npm install @prisma/adapter-mariadb",
        );
        jest.dontMock('@prisma/adapter-mariadb');
    });

    it('어댑터가 낸 다른 오류는 바꾸지 않고 그대로 던진다', async () => {
        writeSchema('  provider = "mysql"');
        jest.resetModules();
        jest.doMock(
            '@prisma/adapter-mariadb',
            () => ({
                PrismaMariaDb: class {
                    constructor(url: string) {
                        throw new Error(`invalid url: ${url}`);
                    }
                },
            }),
            { virtual: true },
        );

        await expect(manager.createDriverAdapter('shop', 'nonsense')).rejects.toThrow(
            'invalid url: nonsense',
        );
        jest.dontMock('@prisma/adapter-mariadb');
    });

    it('지원하지 않는 provider 면 이름을 밝히고 실패한다', async () => {
        writeSchema('  provider = "mongodb"');

        await expect(manager.createDriverAdapter('shop', 'mongodb://h')).rejects.toThrow(
            "Database 'shop' has unsupported datasource provider 'mongodb'",
        );
    });

    it('주석 처리된 url 줄보다 폴더 이름 규칙의 환경변수가 먼저다', () => {
        writeSchema('  provider = "postgresql"\n  // url = env("OLD_URL")');
        process.env.OLD_URL = 'postgresql://old/db';
        process.env.SHOP__KUSTO_RDB_URL = 'postgresql://new/db';

        expect(manager.getDatabaseUrl('shop')).toBe('postgresql://new/db');
    });
});
