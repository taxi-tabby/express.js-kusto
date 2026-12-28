/**
 * 만든 패키지를 저장소 밖의 새 프로젝트에 설치해 실제로 써 본다.
 *
 *   node packages/core/smoke.js [npm|pnpm] [--keep]
 *
 * 이 저장소의 `src/index.ts`, webpack·tsconfig·jest 설정을 그대로 가져가고 코어의 위치만 바꾼다.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { build, packagedEntry } = require('./build');

const ROOT = path.resolve(__dirname, '../..');
const PACKAGE = '@expressjs-kusto/core';
const packageManager = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? 'npm';
const rootPackage = require(path.join(ROOT, 'package.json'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-package-'));
const project = path.join(work, 'project');
const children = new Set();

/** 명령을 실행해 표준 출력을 돌려준다. 실패하면 출력 전체를 담아 던진다. */
function run(command, args, { cwd = project, env = {}, shell = false } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            cwd,
            shell,
            env: { ...process.env, ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        children.add(child);
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
        child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
        child.once('error', reject);
        child.once('close', (code) => {
            children.delete(child);
            if (code === 0) return resolve(stdout);
            const error = new Error(
                `${command} ${args.join(' ')} failed (${code})\n${stdout}\n${stderr}`,
            );
            reject(Object.assign(error, { stdout }));
        });
    });
}
/** npm·pnpm 은 Windows 에서 `.cmd` 라 셸이 필요하다. */
const runPackageManager = (name, args, cwd) =>
    process.platform === 'win32'
        ? run([name, ...args].join(' '), [], { cwd, shell: true })
        : run(name, args, { cwd });
const bin = (pkg, file) => path.join(project, 'node_modules', pkg, file);
const node = (args, env) => run(process.execPath, args, { env });
/** 설치된 `kusto` 명령. Windows 에서는 `.cmd` 라 셸이 필요하다(인자에 공백을 쓰지 않는다). */
const kusto = (args, cwd = project) => {
    const command = bin('.bin', 'kusto');
    return process.platform === 'win32'
        ? run([`"${command}.cmd"`, ...args].join(' '), [], { cwd, shell: true })
        : run(command, args, { cwd });
};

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

async function pack() {
    const source = path.join(work, 'package');
    build(source);
    await runPackageManager('npm', ['pack', '--pack-destination', '..'], source);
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
            ![
                'package.json',
                'migration.json',
                'README.md',
                'LICENSE',
                'THIRD_PARTY_NOTICES.md',
            ].includes(file),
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
        'jest.config.js',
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
                'jest',
                'prisma',
                'ts-jest',
                'ts-loader',
                'ts-node',
                'typescript',
                'webpack',
                'webpack-cli',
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
        'src/index.ts': packagedEntry(fs.readFileSync(path.join(ROOT, 'src/index.ts'), 'utf8')),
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
import * as fs from 'fs';
import * as path from 'path';
// 코어를 import 하지 않는다. 확장의 README 대로 쓴 활성화 파일도 그렇다.
declare module '@lib/http/routing/expressRouter' {
    interface ExpressRouter { GET_PING(path: string): this }
}
export default {
    name: 'ping',
    routerMethods: {
        GET_PING(ctx: any, path: string) {
            ctx.router.get(path, (_req: any, res: any) => res.send('pong'));
        },
    },
    async onShutdown({ drained }: { drained: Promise<boolean> }) {
        fs.writeFileSync('stopped.txt', 'requests ended: ' + (await drained));
    },
    onBuild({ rootDir, isProduction }: { rootDir: string; isProduction: boolean }) {
        fs.writeFileSync(path.join(rootDir, 'extension-build.txt'), String(isProduction));
    },
};
`,
        // 프로젝트 등록 파일과 코어를 모두 쓴다.
        'src/app/db/default/seed.ts': `
import * as path from 'path';
import { registerModuleAliases } from '@expressjs-kusto/core/external/moduleAliases';
registerModuleAliases(path.resolve(__dirname, '../../../..'));
import '../../../../.kusto/generated';
import { prismaManager } from '@lib/data/database/prismaManager';
(async () => {
    await prismaManager.initialize();
    const client = await prismaManager.getClient('default');
    await client.user.create({ data: { name: 'Seed' } });
    await prismaManager.disconnectAll();
})().catch((error) => { console.error(error); process.exit(1); });
`,
        'src/app/routes/probe/route.ts': `
import { ExpressRouter } from '@lib/http/routing/expressRouter';
import '@app/extensions/ping';
const router = new ExpressRouter();
router.GET_PING('/ping');
router.GET((_req, res) => {
    res.write('started,');
    setTimeout(() => res.end('finished'), 1500);
}, { path: '/slow' });
router.WITH('tag', { value: 'on' }).GET(async (_req, res, injected, repo) => {
    res.json({ hello: injected.greeter.hello('kusto'), users: await repo.getRepository('user').count() });
});
export default router.build();
`,
        'src/app/routes/users/route.ts': `
import { ExpressRouter } from '@lib/http/routing/expressRouter';
const router = new ExpressRouter();
router.CRUD('default', 'user', {
    only: ['index', 'show', 'create', 'update', 'destroy'],
    allowedAttributes: ['name'],
    serialize: { pick: ['name'] },
});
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
router.CRUD('default', 'missing', { only: ['index'], serialize: 'all' });
// @ts-expect-error 받을 속성을 적지 않은 쓰기
router.CRUD('default', 'user', { only: ['create'], serialize: 'all' });
// @ts-expect-error 내보낼 필드를 적지 않은 읽기
router.CRUD('default', 'user', { only: ['index'] });
// @ts-expect-error 없는 필드
router.CRUD('default', 'user', { only: ['index'], serialize: { pick: ['missing'] } });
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

/** 마이그레이션을 만들어 적용한다. `migrate -t dev` 는 터미널이 있어야 해서 쓰지 않는다. */
async function migrate() {
    const output = await kusto('db migrate -d default -t diff --from-empty --script'.split(' '));
    const sql = output.slice(output.indexOf('-- CreateTable'), output.lastIndexOf(';') + 1);
    write({
        'src/app/db/default/migrations/migration_lock.toml': 'provider = "sqlite"\n',
        'src/app/db/default/migrations/20260101000000_init/migration.sql': sql,
    });
    await kusto('db migrate -d default -t deploy'.split(' '), path.join(project, 'src/app'));
    fs.copyFileSync(path.join(project, 'dev.db'), path.join(project, 'empty.db'));
}

/** 마이그레이션만 적용된 상태로 되돌린다. */
const resetDatabase = () =>
    fs.copyFileSync(path.join(project, 'empty.db'), path.join(project, 'dev.db'));

const userNames = async () =>
    JSON.parse(
        await node([
            '-p',
            `JSON.stringify(new (require('better-sqlite3'))('dev.db').prepare('SELECT name FROM User ORDER BY id').pluck().all())`,
        ]),
    );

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
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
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
        await check(url, child);
    } catch (error) {
        error.message += `\n--- server output ---\n${output}`;
        throw error;
    } finally {
        child.kill();
        await exited;
        children.delete(child);
    }
}

/** `kusto dev` 가 하위 폴더에서도 서버를 켜고, 파일이 바뀌거나 고쳐지면 다시 켜고, 끝나면서 포트를 놓는지. */
async function checkDev() {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}/dev`;
    const route = (body) => write({ 'src/app/routes/dev/route.ts': body });
    const answer = (text) =>
        route(`
import { ExpressRouter } from '@lib/http/routing/expressRouter';
const router = new ExpressRouter();
router.GET((_req, res) => { res.send('${text}'); });
export default router.build();
`);
    answer('one');
    const child = spawn(process.execPath, [bin(PACKAGE, 'cli/kusto.js'), 'dev'], {
        cwd: path.join(project, 'src/app'),
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
    });
    children.add(child);
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const until = async (condition, what) => {
        for (const deadline = Date.now() + 60000; !(await condition());) {
            if (child.exitCode !== null || Date.now() > deadline) {
                throw new Error(`kusto dev: ${what}\n${output}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
    };
    const fetched = () =>
        fetch(url).then(
            (response) => response.text(),
            () => undefined,
        );
    const restarts = () => output.split('Restarting').length - 1;
    try {
        await until(async () => (await fetched()) === 'one', 'did not start');
        // 스스로 만든 파일 때문에 다시 시작하면 안 된다.
        await new Promise((resolve) => setTimeout(resolve, 2500));
        assert.equal(restarts(), 0, output);
        answer('two');
        await until(async () => (await fetched()) === 'two', 'did not restart after a change');
        route('const = ;');
        await until(() => output.includes('Waiting for a file change'), 'did not report the crash');
        answer('three');
        await until(async () => (await fetched()) === 'three', 'did not recover');
        assert.equal(restarts(), 3, output);
    } finally {
        // Windows 에는 다른 프로세스에 Ctrl+C 를 보낼 방법이 없다.
        if (process.platform === 'win32') {
            await run('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        } else child.kill('SIGINT');
        const code = await exited;
        children.delete(child);
        fs.rmSync(path.join(project, 'src/app/routes/dev'), { recursive: true });
        if (process.platform !== 'win32') assert.equal(code, 0, output);
    }
    assert.equal(await fetched(), undefined, 'kusto dev left the server running');
}

/** Windows 에는 SIGTERM 이 없어 바로 죽는다. 거기서는 메시지를 받아 같은 이벤트를 낸다. */
const SIGTERM_BY_MESSAGE = "process.once('message', () => process.emit('SIGTERM'));";

/** 종료 신호를 받으면 처리 중인 응답과 확장의 일(`onShutdown`)을 마치고 끝나는지. */
async function checkShutdown(url, child) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const response = await fetch(`${url}/probe/slow`);
    if (process.platform === 'win32') child.send('stop');
    else child.kill('SIGTERM');
    assert.equal(await response.text(), 'started,finished');
    assert.equal(await exited, 0);
    assert.equal(
        fs.readFileSync(path.join(project, 'stopped.txt'), 'utf8'),
        'requests ended: true',
    );
}

/** `kusto monitor` 가 하위 폴더에서도 프로젝트 `.env` 의 포트를 읽어 이 서버의 화면을 그리는지. */
async function checkMonitor(url) {
    fs.appendFileSync(path.join(project, '.env'), `PORT=${new URL(url).port}\n`);
    const env = { ...process.env };
    delete env.PORT;
    const child = spawn(process.execPath, [bin(PACKAGE, 'cli/kusto.js'), 'monitor'], {
        cwd: path.join(project, 'src/app'),
        env,
    });
    children.add(child);
    let output = '';
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await new Promise((resolve, reject) => {
        const fail = (reason) => reject(new Error(`kusto monitor ${reason}\n${output}`));
        const timer = setTimeout(() => fail('did not show the server'), 20000);
        child.once('exit', () => fail('exited'));
        child.stdout.on('data', (chunk) => {
            output += chunk;
            if (!output.includes('READY')) return;
            clearTimeout(timer);
            resolve();
        });
    });
    child.kill();
    await exited;
    children.delete(child);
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
    await step('build and pack', async () => (tarball = await pack()));
    await step(`install with ${packageManager}`, async () => {
        createProject(tarball);
        const quiet = packageManager === 'npm' ? ['--no-audit', '--no-fund'] : [];
        await runPackageManager(packageManager, ['install', '--prefer-offline', ...quiet], project);
    });
    await step('generate types', async () => {
        await kusto(['db', 'generate', '--all']);
        await kusto(['generate']);
        assert.ok(fs.existsSync(path.join(project, '.kusto/generated/index.ts')));
    });
    // `migrate -t deploy` 는 30초를 기다리므로 서로 상관없는 검사를 함께 돌린다.
    await Promise.all([
        step('migrate', migrate),
        step('typecheck', () =>
            node([bin('typescript', 'bin/tsc'), '-p', 'tsconfig.webpack.json', '--noEmit']),
        ),
        step('jest', () => node([bin('jest', 'bin/jest.js'), '--rootDir', project])),
    ]);
    await Promise.all([
        step('typecheck the declarations', async () => {
            // 평소에는 skipLibCheck 가 가리는 코어 `.d.ts` 자체의 오류. 다른 패키지의 오류는 상관없다.
            const args = ['-p', '.', '--noEmit', '--skipLibCheck', 'false'];
            const output = await node([bin('typescript', 'bin/tsc'), ...args]).catch((error) => {
                if (!error.stdout) throw error;
                return error.stdout;
            });
            const errors = output
                .split('\n')
                .filter((line) => /@expressjs-kusto.core.*error/.test(line));
            assert.deepEqual(errors, []);
        }),
        step('kusto db seed', async () => {
            await kusto(['db', 'seed', '-d', 'default']);
            assert.deepEqual(await userNames(), ['Seed']);
        }),
        step('kusto update', async () => {
            assert.equal((await kusto(['--version'])).trim(), rootPackage.version);
            const read = () => fs.readFileSync(path.join(project, 'package.json'), 'utf8');
            const before = read();
            for (const args of [['update'], ['update', 'check'], ['update', 'apply', '--yes']]) {
                await assert.rejects(kusto(args), /npm install @expressjs-kusto\/core@latest/);
            }
            assert.equal(read(), before);
        }),
    ]);
    await step('kusto in a subfolder', async () => {
        // Prisma 가 만든 client 폴더에는 다른 package.json 이 있다.
        const folder = path.join(project, 'src/app/db/default/client');
        assert.match(await kusto(['db', 'list'], folder), /- default/);
        const generated = path.join(project, '.kusto/generated/index.ts');
        fs.rmSync(generated);
        await kusto(['generate'], folder);
        assert.ok(fs.existsSync(generated));
        await kusto(['extensions', 'build', '--production'], folder);
        assert.equal(fs.readFileSync(path.join(project, 'extension-build.txt'), 'utf8'), 'true');
        // 파일 옵션은 실행한 폴더가 기준이다.
        write({ 'src/app/add.sql': "INSERT INTO User (name) VALUES ('Sql');" });
        await kusto('db execute -d default -f add.sql'.split(' '), path.join(project, 'src/app'));
        assert.deepEqual(await userNames(), ['Seed', 'Sql']);
        assert.ok(!fs.existsSync(path.join(project, 'prisma.config.default.ts')));
        await assert.rejects(kusto(['db', 'list'], work), /No project found/);
    });
    await step('development server', async () => {
        resetDatabase();
        // 서버가 스스로 다시 만들어야 한다.
        fs.rmSync(path.join(project, '.kusto'), { recursive: true });
        await serve(['-r', 'ts-node/register', 'src/index.ts'], {}, async (url) => {
            await checkServer(url);
            const openapi = await (await fetch(`${url}/docs/openapi.json`)).json();
            assert.match(openapi.info.title, /smoke-app/);
            assert.equal(openapi.info.version, '3.2.1');
            await checkMonitor(url);
        });
    });
    await step('kusto dev', checkDev);
    await step('production bundle', async () => {
        resetDatabase();
        await kusto(['generate', '--build']);
        await node([bin('webpack-cli', 'bin/cli.js'), '--mode', 'production']);
        await node([path.join(core, 'scripts/clean-tmp.js')]);
        // 코어가 번들 안에 있다면 설치된 사본 없이도 뜬다.
        fs.renameSync(core, `${core}-hidden`);
        const production = { NODE_ENV: 'production' };
        await serve(['dist/server.js'], production, checkServer);
        const args = ['-e', `${SIGTERM_BY_MESSAGE} require('./dist/server.js')`];
        await serve(args, production, checkShutdown);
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
