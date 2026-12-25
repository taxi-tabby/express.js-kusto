import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// 보안 코드는 Math.random 을 0 으로 고정해 'AAAA' 가 된다.
let mockAnswer = 'AAAA';
jest.mock('readline', () => ({
    createInterface: () => ({
        question: (_prompt: string, answer: (value: string) => void) => answer(mockAnswer),
        once: () => undefined,
        close: () => undefined,
    }),
}));

import { program } from '@core/scripts/kusto-db-cli';

/** 받은 인자·입력·설정 파일을 기록하고, STUB_PRISMA_FAIL 과 맞는 명령은 실패하는 가짜 Prisma. */
const STUB_PRISMA = `
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const at = args.indexOf('--config');
const call = { args, stdin: args.includes('--stdin') ? fs.readFileSync(0, 'utf8') : '',
    url: process.env.KUSTO_CLI_DATABASE_URL, config: at < 0 ? '' : fs.readFileSync(args[at + 1], 'utf8') };
fs.appendFileSync(path.join(process.cwd(), 'calls.jsonl'), JSON.stringify(call) + '\\n');
const fail = process.env.STUB_PRISMA_FAIL;
process.exit(fail && new RegExp(fail).test(args.join(' ')) ? 1 : 0);
`;
const URL = "postgresql://app:it's@db/app";
const URL_KEY = 'DEFAULT__KUSTO_RDB_URL';
const MIGRATIONS = ['20240101000000_a', '20240102000000_b', '20240103000000_c'];

interface Call {
    args: string[];
    stdin: string;
    url?: string;
    config: string;
}

describe('kusto db — Prisma 실행', () => {
    const originalCwd = process.cwd();
    const originalEnv = process.env;
    let root: string;
    let output: string;

    const dbPath = (...parts: string[]): string => path.join(root, 'src/app/db/default', ...parts);
    const schemaPath = (): string => dbPath('schema.prisma');
    const migrations = (): string[] => fs.readdirSync(dbPath('migrations')).sort();
    const calls = (): Call[] => {
        const file = path.join(root, 'calls.jsonl');
        if (!fs.existsSync(file)) return [];
        return fs
            .readFileSync(file, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Call);
    };
    /** 임시 설정 경로를 뺀 인자 */
    const commands = (): string[][] =>
        calls().map(({ args }) => {
            const at = args.indexOf('--config');
            return at < 0 ? args : args.slice(0, at);
        });
    const run = async (...args: string[]): Promise<number> => {
        process.exitCode = 0;
        await program.parseAsync(['node', 'kusto-db', ...args]);
        const code = Number(process.exitCode);
        process.exitCode = 0;
        return code;
    };

    beforeEach(() => {
        // 공백이 있는 폴더에서도 모든 명령이 동작해야 한다.
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kusto db ')));
        for (const migration of MIGRATIONS) {
            fs.mkdirSync(dbPath('migrations', migration), { recursive: true });
            fs.writeFileSync(dbPath('migrations', migration, 'migration.sql'), 'SELECT 1;');
        }
        fs.writeFileSync(schemaPath(), 'datasource db {\n  provider = "postgresql"\n}\n');
        fs.mkdirSync(path.join(root, 'node_modules/prisma'), { recursive: true });
        fs.writeFileSync(
            path.join(root, 'node_modules/prisma/package.json'),
            '{"name":"prisma","bin":{"prisma":"stub.js"}}',
        );
        fs.writeFileSync(path.join(root, 'node_modules/prisma/stub.js'), STUB_PRISMA);
        process.chdir(root);
        process.env = { ...originalEnv, [URL_KEY]: URL };
        // commander 는 옵션 값을 명령 객체에 남기므로 실행 사이에 비운다.
        for (const command of program.commands) {
            (command as unknown as { _optionValues: object })._optionValues = {};
        }
        mockAnswer = 'AAAA';
        output = '';
        jest.spyOn(Math, 'random').mockReturnValue(0);
        for (const method of ['log', 'warn', 'error'] as const) {
            jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
                output += args.join(' ') + '\n';
            });
        }
    });
    afterEach(() => {
        jest.restoreAllMocks();
        process.env = originalEnv;
        process.chdir(originalCwd);
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('Prisma 8 은 실행하지 않고 7 을 설치하라고 알린다', async () => {
        const manifest = path.join(root, 'node_modules/prisma/package.json');
        const write = (version: string): void =>
            fs.writeFileSync(manifest, JSON.stringify({ version, bin: { prisma: 'stub.js' } }));
        write('8.0.1');
        expect(await run('generate', '-d', 'default')).toBe(1);
        expect(output).toContain('npm install -D prisma@7');
        expect(calls()).toEqual([]);
        write('7.10.1');
        expect(await run('generate', '-d', 'default')).toBe(0);
    });

    describe('실패를 숨기지 않는다', () => {
        it.each([
            [['generate', '-d', 'default']],
            [['validate', '-d', 'default']],
            [['migrate', '-t', 'status', '-d', 'default']],
            [['push', '-d', 'default']],
            [['pull', '-d', 'default']],
            [['execute', '-d', 'default', '-c', 'SELECT 1']],
            [['studio', '-d', 'default']],
        ])('Prisma 가 실패하면 종료 코드 1, 성공 표시 없음: %j', async (args) => {
            process.env.STUB_PRISMA_FAIL = '.';
            expect(await run(...args)).toBe(1);
            expect(output).not.toMatch(/✅ (?!First|Both)/);
        });

        it.each([
            [['generate', '-d', 'nope']],
            [['migrate', '-t', 'bogus', '-d', 'default']],
            [['migrate', '-t', 'status']],
            [['execute', '-d', 'default']],
        ])('잘못된 사용은 종료 코드 1: %j', async (args) => {
            expect(await run(...args)).toBe(1);
            expect(calls()).toEqual([]);
        });

        it('확인 코드를 입력하지 않으면 실행하지 않고 종료 코드 1', async () => {
            mockAnswer = '';
            expect(await run('push', '-d', 'default')).toBe(1);
            expect(calls()).toEqual([]);
        });

        it('한 DB 가 실패해도 나머지를 실행하고 실패한 DB 를 알린다', async () => {
            fs.mkdirSync(path.join(root, 'src/app/db/zeta'));
            fs.copyFileSync(schemaPath(), path.join(root, 'src/app/db/zeta/schema.prisma'));
            process.env.STUB_PRISMA_FAIL = 'default';
            expect(await run('generate', '--all')).toBe(1);
            expect(output).toContain('✅ Generated client for zeta');
            expect(output).toContain('1 of 2 databases failed: default');
        });

        it('성공하면 종료 코드 0', async () => {
            expect(await run('generate', '-d', 'default')).toBe(0);
            expect(commands()).toEqual([['generate', '--schema', schemaPath()]]);
        });
    });

    describe('인자는 셸을 거치지 않고 그대로 전달된다', () => {
        it('마이그레이션 이름의 공백과 셸 문자', async () => {
            const name = 'add users & echo x > INJECTED.txt "q"';
            expect(await run('migrate', '-t', 'dev', '-d', 'default', '-n', name)).toBe(0);
            expect(commands()).toEqual([['migrate', 'dev', '--name', name]]);
            expect(fs.existsSync(path.join(root, 'INJECTED.txt'))).toBe(false);
        });

        it('SQL 은 표준 입력, 파일 경로는 인자 하나로', async () => {
            await run('execute', '-d', 'default', '-c', 'SELECT "a";');
            await run('execute', '-d', 'default', '-f', 'my q.sql');
            expect(commands()).toEqual([
                ['db', 'execute', '--stdin'],
                ['db', 'execute', '--file', 'my q.sql'],
            ]);
            expect(calls()[0]?.stdin).toBe('SELECT "a";');
        });

        it('DB 주소는 설정 파일이 아니라 환경변수로 넘기고 파일은 지운다', async () => {
            await run('migrate', '-t', 'status', '-d', 'default');
            const [call] = calls();
            expect(call?.url).toBe(URL);
            expect(call?.config).not.toContain('postgresql://');
            expect(call?.config).toContain(JSON.stringify(schemaPath()));
            expect(fs.existsSync(path.join(root, 'prisma.config.default.ts'))).toBe(false);
        });
    });

    describe('Prisma 7 이 받는 옵션만 쓴다', () => {
        it.each([
            [
                ['--from-empty', '--script'],
                () => ['--from-empty', '--to-schema', schemaPath(), '--script'],
            ],
            [
                ['--from-config-datasource', '--to-schema', 'next.prisma'],
                () => ['--from-config-datasource', '--to-schema', 'next.prisma'],
            ],
            [
                ['--from-schema', 'old.prisma', '--to-config-datasource'],
                () => ['--from-schema', 'old.prisma', '--to-config-datasource'],
            ],
        ])('migrate diff %j', async (options, expected) => {
            expect(await run('migrate', '-t', 'diff', '-d', 'default', ...options)).toBe(0);
            expect(commands()).toEqual([['migrate', 'diff', ...expected()]]);
        });

        it('migrate resolve 는 --applied 와 --rolled-back 중 하나를 요구한다', async () => {
            const resolve = ['migrate', '-t', 'resolve', '-d', 'default'];
            expect(await run(...resolve)).toBe(1);
            expect(calls()).toEqual([]);
            expect(await run(...resolve, '--rolled-back', '20240101000000_a')).toBe(0);
            expect(commands()).toEqual([
                ['migrate', 'resolve', '--rolled-back', '20240101000000_a'],
            ]);
        });

        it('studio 에는 --schema 를 붙이지 않는다', async () => {
            await run('studio', '-d', 'default');
            expect(commands()).toEqual([['studio']]);
        });
    });

    it('스키마가 정한 환경변수의 DB 를 쓴다 — 서버와 같은 규칙', async () => {
        fs.writeFileSync(
            schemaPath(),
            'datasource db {\n  provider = "postgresql"\n  url = env("OTHER_URL")\n}\n',
        );
        process.env.OTHER_URL = 'postgresql://other/app';
        await run('migrate', '-t', 'status', '-d', 'default');
        expect(calls()[0]?.url).toBe('postgresql://other/app');
    });

    it('실제 환경변수가 .env 파일보다 우선한다', async () => {
        fs.writeFileSync(path.join(root, '.env'), `${URL_KEY}=postgresql://file/app\n`);
        await run('migrate', '-t', 'status', '-d', 'default');
        expect(calls()[0]?.url).toBe(URL);
    });

    describe('rollback', () => {
        const rollback = (method: string, target: string): Promise<number> =>
            run('rollback', '-d', 'default', '-m', method, '-t', target);

        it.each(['manual', 'point-in-time'])(
            '%s: DB 주소가 없으면 마이그레이션을 건드리지 않는다',
            async (method) => {
                delete process.env[URL_KEY];
                expect(await rollback(method, '1')).toBe(1);
                expect(migrations()).toEqual(MIGRATIONS);
                expect(calls()).toEqual([]);
            },
        );

        it('DB 에 연결되지 않으면 리셋도 이동도 하지 않는다', async () => {
            process.env.STUB_PRISMA_FAIL = 'db execute';
            expect(await rollback('manual', '1')).toBe(1);
            expect(migrations()).toEqual(MIGRATIONS);
            expect(commands()).toEqual([['db', 'execute', '--stdin']]);
        });

        it('리셋이 실패하면 마이그레이션을 제자리에 돌려놓는다', async () => {
            process.env.STUB_PRISMA_FAIL = 'migrate reset';
            expect(await rollback('point-in-time', '1')).toBe(1);
            expect(migrations()).toEqual(MIGRATIONS);
            expect(
                fs.readFileSync(dbPath('migrations', MIGRATIONS[2]!, 'migration.sql'), 'utf8'),
            ).toBe('SELECT 1;');
        });

        it.each([
            ['manual', '2', MIGRATIONS.slice(0, 1), MIGRATIONS.slice(1)],
            ['point-in-time', '1', MIGRATIONS.slice(0, 1), MIGRATIONS.slice(1)],
        ])(
            '%s: 뺀 마이그레이션은 migrations/ 밖에 보관한다',
            async (method, target, kept, removed) => {
                expect(await rollback(method, target)).toBe(0);
                expect(migrations()).toEqual(kept);
                const [backup] = fs.readdirSync(dbPath('migrations-backup'));
                expect(fs.readdirSync(dbPath('migrations-backup', backup!)).sort()).toEqual(
                    removed,
                );
                expect(commands()).toEqual([
                    ['db', 'execute', '--stdin'],
                    ['migrate', 'reset', '--force'],
                ]);
            },
        );
    });
});
