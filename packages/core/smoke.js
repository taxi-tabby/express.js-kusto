/**
 * 만든 패키지를 저장소 밖의 새 프로젝트에 설치해 실제로 써 본다.
 *
 *   node packages/core/smoke.js [npm|pnpm] [--keep]
 *
 * 이 저장소의 `src/index.ts`, webpack·tsconfig·jest 설정을 그대로 가져가고 코어의 위치만 바꾼다.
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { build } = require('./build');

const ROOT = path.resolve(__dirname, '../..');
const PACKAGE = '@expressjs-kusto/core';
const packageManager = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? 'npm';
const rootPackage = require(path.join(ROOT, 'package.json'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-package-'));
const project = path.join(work, 'project');
const children = new Set();

function run(command, args, { cwd = project, env = {}, shell = false } = {}) {
    const result = spawnSync(command, args, {
        cwd,
        encoding: 'utf8',
        shell,
        env: { ...process.env, ...env },
        maxBuffer: 1 << 26,
    });
    if (result.status !== 0) {
        throw new Error(
            `${command} ${args.join(' ')} failed (${result.status ?? result.error})\n${result.stdout}\n${result.stderr}`,
        );
    }
    return result.stdout;
}
/** npm·pnpm 은 Windows 에서 `.cmd` 라 셸이 필요하다. */
const runPackageManager = (name, args, cwd) =>
    process.platform === 'win32'
        ? run([name, ...args].join(' '), [], { cwd, shell: true })
        : run(name, args, { cwd });
const bin = (pkg, file) => path.join(project, 'node_modules', pkg, file);
const node = (args, env) => run(process.execPath, args, { env });

async function step(name, action) {
    const started = Date.now();
    await action();
    console.log(`ok  ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
}

function write(files) {
    for (const [file, text] of Object.entries(files)) {
        const target = path.join(project, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
    }
}

function pack() {
    const source = path.join(work, 'package');
    build(source);
    runPackageManager('npm', ['pack', '--pack-destination', '..'], source);
    const files = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(file);
            else files.push(path.relative(source, file).replace(/\\/g, '/'));
        }
    };
    walk(source);
    const unexpected = files.filter(
        (file) =>
            !/\.(js|js\.map|d\.ts)$/.test(file) &&
            !['package.json', 'README.md', 'LICENSE'].includes(file),
    );
    assert.deepEqual(unexpected, []);
    // 빌드한 PC 의 경로가 남아 있으면 안 된다.
    const local = files.filter((file) => {
        const text = fs.readFileSync(path.join(source, file), 'utf8').replace(/\\+/g, '/');
        return text.includes(ROOT.replace(/\\/g, '/'));
    });
    assert.deepEqual(local, []);
    return path.join(
        work,
        fs.readdirSync(work).find((file) => file.endsWith('.tgz')),
    );
}

function createProject(tarball) {
    const ranges = (names) =>
        Object.fromEntries(
            names.map((name) => [
                name,
                rootPackage.dependencies[name] ?? rootPackage.devDependencies[name],
            ]),
        );
    fs.mkdirSync(project);
    for (const file of [
        'jest.config.ts',
        'public',
        'src/app/routes/middleware.ts',
        'src/app/views',
        'tsconfig.test.json',
        'tsconfig.webpack.json',
        'webpack.config.js',
    ]) {
        fs.cpSync(path.join(ROOT, file), path.join(project, file), { recursive: true });
    }
    const tsconfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8'));
    const toPackage = (target) => target.replace('./src/core', `./node_modules/${PACKAGE}`);
    for (const [alias, targets] of Object.entries(tsconfig.compilerOptions.paths)) {
        tsconfig.compilerOptions.paths[alias] = targets.map(toPackage);
    }
    write({
        'tsconfig.json': JSON.stringify(tsconfig),
        'package.json': JSON.stringify({
            name: 'smoke-app',
            version: '3.2.1',
            private: true,
            dependencies: {
                [PACKAGE]: `file:${tarball.replace(/\\/g, '/')}`,
                ...ranges(['express', '@prisma/client', '@prisma/adapter-better-sqlite3']),
                ...ranges(['better-sqlite3']),
            },
            devDependencies: ranges([
                '@types/express',
                '@types/jest',
                '@types/node',
                'copy-webpack-plugin',
                'dotenv',
                'jest',
                'prisma',
                'ts-jest',
                'ts-loader',
                'ts-node',
                'typescript',
                'webpack',
                'webpack-cli',
                'webpack-node-externals',
            ]),
            _moduleAliases: Object.fromEntries(
                Object.entries(rootPackage._moduleAliases).map(([alias, target]) => [
                    alias,
                    toPackage(target),
                ]),
            ),
        }),
        // 네이티브 모듈(better-sqlite3)과 Prisma 엔진의 설치 스크립트를 허용한다.
        // Prisma 가 `src/app/db` 에 만든 클라이언트는 자기 하위 패키지를 프로젝트 최상위에서 찾는다.
        'pnpm-workspace.yaml':
            "dangerouslyAllowAllBuilds: true\npublicHoistPattern: ['@prisma/client-runtime-utils']\n",
        '.env': `NODE_ENV=development\nAUTO_DOCS=true\nDEFAULT__KUSTO_RDB_URL=file:${path.join(project, 'dev.db').replace(/\\/g, '/')}\n`,
        'src/index.ts': fs
            .readFileSync(path.join(ROOT, 'src/index.ts'), 'utf8')
            .replaceAll("'./core/", `'${PACKAGE}/`)
            .replaceAll("'./core'", `'${PACKAGE}'`),
        'src/app/db/default/schema.prisma': `
generator client {
  provider = "prisma-client-js"
  output   = "client"
}
datasource db {
  provider = "sqlite"
}
model User {
  id    Int    @id @default(autoincrement())
  name  String
}
`,
        'src/app/injectable/greeter.module.ts':
            'export default class Greeter { hello(name: string) { return `hello ${name}`; } }',
        'src/app/injectable/tag.middleware.interface.ts': 'export interface Tag { value: string }',
        'src/app/injectable/tag.middleware.ts': `
import type { NextFunction, Request, Response } from 'express';
export default () => [
    (req: Request, res: Response, next: NextFunction) => {
        res.setHeader('x-tag', req.with.tag?.value ?? 'none');
        next();
    },
];
`,
        'src/app/repos/user.repository.ts': `
import { BaseRepository } from '@lib/data/database/baseRepository';
export default class UserRepository extends BaseRepository<'default'> {
    protected getDatabaseName(): 'default' { return 'default'; }
    count() { return this.client.user.count(); }
}
`,
        'src/app/extensions/ping.ts': `
import { defineExtension } from '@core/index';
declare module '@lib/http/routing/expressRouter' {
    interface ExpressRouter { GET_PING(path: string): this }
}
export default defineExtension({
    name: 'ping',
    routerMethods: {
        GET_PING(ctx: any, path: string) {
            ctx.router.get(path, (_req: any, res: any) => res.send('pong'));
        },
    },
});
`,
        'src/app/routes/probe/route.ts': `
import { ExpressRouter } from '@lib/http/routing/expressRouter';
import '@app/extensions/ping';
const router = new ExpressRouter();
router.GET_PING('/ping');
router.WITH('tag', { value: 'on' }).GET(async (_req, res, injected, repo) => {
    res.json({ hello: injected.greeter.hello('kusto'), users: await repo.getRepository('user').count() });
});
export default router.build();
`,
        'src/app/routes/users/route.ts': `
import { ExpressRouter } from '@lib/http/routing/expressRouter';
const router = new ExpressRouter();
router.CRUD('default', 'user', { only: ['index', 'show', 'create', 'update', 'destroy'] });
export default router.build();
`,
        // 틀린 코드가 오류로 잡히지 않으면 @ts-expect-error 자체가 오류가 된다.
        'src/app/wrong.ts': `
import { ExpressRouter } from '@lib/http/routing/expressRouter';
import { BaseRepository } from '@lib/data/database/baseRepository';
export const router = new ExpressRouter();
router.GET(async (req, _res, injected, repo, db) => {
    // @ts-expect-error 없는 모듈
    injected.missing;
    // @ts-expect-error 잘못된 인자
    injected.greeter.hello(1);
    // @ts-expect-error 없는 저장소
    repo.getRepository('missing');
    // @ts-expect-error 없는 모델
    db.getClient('default').missing;
    // @ts-expect-error 없는 요청 속성
    req.kusto.missing;
});
// @ts-expect-error 없는 미들웨어
router.WITH('missing');
// @ts-expect-error 잘못된 파라미터
router.WITH('tag', { value: 1 });
// @ts-expect-error 없는 모델
router.CRUD('default', 'missing', { only: ['index'] });
// @ts-expect-error 없는 DB
export abstract class Wrong extends BaseRepository<'missing'> {}
`,
        'tests/app.test.ts': `
import '../.kusto/generated';
import { ExpressRouter, Validator } from '@core/index';
import { getProject } from '@expressjs-kusto/core/register';
import { getProject as viaAlias } from '@core/register';
it('loads the packaged core', () => {
    expect(new ExpressRouter().GET((_req, res) => { res.end(); }).build()).toBeInstanceOf(Function);
    expect(Validator).toBeDefined();
    expect(viaAlias).toBe(getProject);
    expect(Object.keys(getProject().modules ?? {})).toEqual(['greeter']);
});
`,
    });
}

/** 테이블을 직접 만든다. 패키지 시험에 마이그레이션은 필요 없다. */
function createDatabase() {
    node([
        '-e',
        `new (require('better-sqlite3'))('dev.db').exec('DROP TABLE IF EXISTS User; CREATE TABLE User (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)')`,
    ]);
}

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer().once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

/** 서버를 띄워 `check(주소)` 를 실행하고 끈다. */
async function serve(args, env, check) {
    const port = await freePort();
    const child = spawn(process.execPath, args, {
        cwd: project,
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ...env },
    });
    children.add(child);
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const url = `http://127.0.0.1:${port}`;
    try {
        const deadline = Date.now() + 90000;
        for (;;) {
            if (child.exitCode !== null) throw new Error('The server exited');
            if (Date.now() > deadline) throw new Error('The server did not start');
            const ready = await fetch(`${url}/probe/ping`).catch(() => undefined);
            if (ready) break;
            await new Promise((resolve) => setTimeout(resolve, 300));
        }
        await check(url);
    } catch (error) {
        error.message += `\n--- server output ---\n${output}`;
        throw error;
    } finally {
        child.kill();
        await exited;
        children.delete(child);
    }
}

async function checkServer(url) {
    const probe = await fetch(`${url}/probe`);
    assert.equal(probe.status, 200);
    assert.equal(probe.headers.get('x-tag'), 'on');
    assert.deepEqual(await probe.json(), { hello: 'hello kusto', users: 0 });
    assert.equal(await (await fetch(`${url}/probe/ping`)).text(), 'pong');

    const send = (method, target, body) =>
        fetch(url + target, {
            method,
            headers: { 'content-type': 'application/vnd.api+json' },
            body: body && JSON.stringify(body),
        });
    const created = await send('POST', '/users', {
        data: { type: 'user', attributes: { name: 'Ann' } },
    });
    const createdBody = await created.json();
    assert.equal(created.status, 201, JSON.stringify(createdBody));
    const { id, type } = createdBody.data;
    // 앱 이름은 패키지가 아니라 프로젝트의 것이어야 한다.
    assert.match(JSON.stringify(createdBody.meta ?? createdBody.jsonapi), /smoke-app v3\.2\.1/);
    const updated = await send('PATCH', `/users/${id}`, {
        data: { type, id, attributes: { name: 'Bea' } },
    });
    assert.equal(updated.status, 200, await updated.text());
    const list = await (
        await fetch(`${url}/users?filter[name_eq]=Bea&page[number]=1&page[size]=10`)
    ).json();
    assert.deepEqual(
        list.data.map((user) => user.attributes.name),
        ['Bea'],
    );
    assert.ok((await send('DELETE', `/users/${id}`)).ok);
    assert.equal((await fetch(`${url}/users/${id}`)).status, 404);
}

async function main() {
    const core = bin(PACKAGE, '');
    let tarball;
    await step('build and pack', () => (tarball = pack()));
    await step(`install with ${packageManager}`, () => {
        createProject(tarball);
        const quiet = packageManager === 'npm' ? ['--no-audit', '--no-fund'] : [];
        runPackageManager(packageManager, ['install', '--prefer-offline', ...quiet], project);
    });
    await step('generate types', () => {
        const prisma = bin('prisma', 'build/index.js');
        node([prisma, 'generate', '--schema', 'src/app/db/default/schema.prisma']);
        node([path.join(core, 'scripts/generate.js')]);
    });
    await step('typecheck', () => {
        node([bin('typescript', 'bin/tsc'), '-p', 'tsconfig.webpack.json', '--noEmit']);
    });
    await step('typecheck the declarations', () => {
        // 평소에는 skipLibCheck 가 가리는 코어 `.d.ts` 자체의 오류. 다른 패키지의 오류는 상관없다.
        const { stdout } = spawnSync(
            process.execPath,
            [bin('typescript', 'bin/tsc'), '-p', '.', '--noEmit', '--skipLibCheck', 'false'],
            { cwd: project, encoding: 'utf8' },
        );
        const errors = stdout
            .split('\n')
            .filter((line) => /@expressjs-kusto.core.*error/.test(line));
        assert.deepEqual(errors, []);
    });
    await step('jest', () => node([bin('jest', 'bin/jest.js'), '--rootDir', project]));
    await step('development server', async () => {
        createDatabase();
        // 서버가 스스로 다시 만들어야 한다.
        fs.rmSync(path.join(project, '.kusto'), { recursive: true });
        await serve(['-r', 'ts-node/register', 'src/index.ts'], {}, async (url) => {
            await checkServer(url);
            const openapi = await (await fetch(`${url}/docs/openapi.json`)).json();
            assert.match(openapi.info.title, /smoke-app/);
            assert.equal(openapi.info.version, '3.2.1');
        });
    });
    await step('production bundle', async () => {
        createDatabase();
        node([path.join(core, 'scripts/generate.js'), '--build']);
        node([bin('webpack-cli', 'bin/cli.js'), '--mode', 'production']);
        node([path.join(core, 'scripts/clean-tmp.js')]);
        // 코어가 번들 안에 있다면 설치된 사본 없이도 뜬다.
        fs.renameSync(core, `${core}-hidden`);
        await serve(['dist/server.js'], { NODE_ENV: 'production' }, checkServer);
    });
}

main()
    .then(() => {
        if (!process.argv.includes('--keep')) fs.rmSync(work, { recursive: true, force: true });
    })
    .catch((error) => {
        for (const child of children) child.kill();
        console.error(`FAILED (${work})\n${error.stack}`);
        process.exitCode = 1;
    });
