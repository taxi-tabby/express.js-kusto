/**
 * 새 템플릿 프로젝트를 저장소 밖에 만들어 `kusto migrate` 로 전환하고, 전환된 서버를 켜 본다.
 *
 *   node packages/core/smoke-migrate.js [HEAD | framework-v0.2.13 | ... | --template]
 *       [--npm | --pnpm | --yarn] [--extensions] [--docker] [--keep]
 *
 * `--template` 은 전환하는 대신 새 프로젝트 템플릿(`packages/template`)을 설치해 같은 검사를 한다.
 * `--extensions` 는 공개된 확장을 모두 설치해 다시 빌드하고 동작을 확인한다. `--docker` 는 템플릿의 Dockerfile 로
 * 이미지를 만들어 켠다(npm 만).
 *
 * 전환할 프로젝트는 `git archive` 로 만든다. 커밋한 내용만 들어간다.
 */
const { spawn, spawnSync } = require('child_process');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { build } = require('./build');
const { build: buildTemplate } = require('../template/build');

const ROOT = path.resolve(__dirname, '../..');
const PACKAGE = '@expressjs-kusto/core';
const PORT = process.env.SMOKE_PORT ?? '48923';
const BASE = `http://127.0.0.1:${PORT}`;
const template = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? 'HEAD';
const flag = (name) => process.argv.includes(`--${name}`);
const manager = ['pnpm', 'yarn'].find(flag) ?? 'npm';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-migrate-'));
const project = path.join(work, 'project');
// 저장소 안에 만들어야 CLI 의 의존성(commander)을 저장소의 node_modules 에서 찾는다.
const built = path.join(ROOT, `.kusto/package-${process.pid}`);

function run(command, args, cwd = project) {
    const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
}
function succeed(command, args, cwd) {
    const { status, output } = run(command, args, cwd);
    if (status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${status})\n${output}`);
    return output;
}
const git = (...args) =>
    succeed('git', ['-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', ...args]);
/** Windows 의 npm·pnpm·yarn 은 `.cmd` 라 셸이 필요하다(인자에 공백을 쓰지 않는다). */
function runManager(name, args, cwd) {
    const windows = process.platform === 'win32';
    return windows ? succeed('cmd', ['/c', name, ...args], cwd) : succeed(name, args, cwd);
}
const migrate = (...args) =>
    run(process.execPath, [path.join(built, 'cli/kusto.js'), 'migrate', ...args]);
const exists = (file) => fs.existsSync(path.join(project, file));

async function step(name, action) {
    const started = Date.now();
    await action();
    console.log(`ok  ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
}

async function waitForServer(alive, log) {
    const deadline = Date.now() + 60000;
    for (;;) {
        // DB 가 없으므로 healthz 는 503 이다. 템플릿의 첫 라우트가 응답하면 된다.
        const response = await fetch(`${BASE}/`).catch(() => undefined);
        if (response) return assert.equal(response.status, 200, log());
        if (!alive() || Date.now() > deadline) throw new Error(`No server\n${log()}`);
        await new Promise((resolve) => setTimeout(resolve, 300));
    }
}

async function checkServer(args, check) {
    const child = spawn(process.execPath, args, {
        cwd: project,
        env: { ...process.env, HOST: '127.0.0.1', PORT },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
        await waitForServer(
            () => child.exitCode === null,
            () => output,
        );
        await check?.();
    } catch (error) {
        error.message += `\n--- server output ---\n${output}`;
        throw error;
    } finally {
        child.kill();
        await exited;
    }
}

function write(files) {
    for (const [file, text] of Object.entries(files)) {
        const target = path.join(project, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
    }
}

const EXTENSIONS = ['react', 'socket', 'schedule', 'rate-limit', 'metrics', 'queue'];

/** 각 확장의 README 에 있는 방식 그대로 켠다. */
function writeExtensions() {
    const router = "import { ExpressRouter } from '@lib/http/routing/expressRouter';\n";
    const route = (body, imports = '') =>
        `${router}${imports}const router = new ExpressRouter();\n${body}\nexport default router.build();\n`;
    fs.appendFileSync(path.join(project, '.env'), '\nQUEUE_BROKER=memory\nMETRICS_TOKEN=smoke\n');
    write({
        'src/app/extensions/react.ts': `
import { react } from '@expressjs-kusto/react';
import type { ReactRouteOptions } from '@expressjs-kusto/react';
declare module '@lib/http/routing/expressRouter' {
    interface ExpressRouter { GET_REACT(component: string, options?: ReactRouteOptions): this }
}
export default react({});
`,
        'src/app/views/Smoke.tsx':
            'export default function Smoke(props: { name?: string }) { return <h1>Hello {props.name}</h1>; }\n',
        'src/app/routes/ext/page/route.ts': route(
            "router.GET_REACT('Smoke', { ssr: true, props: { name: 'kusto' } });",
        ),
        'src/app/extensions/socket.ts': `
import { socket } from '@expressjs-kusto/socket';
import type { SocketHandlers, SocketRouteOptions } from '@expressjs-kusto/socket';
declare module '@lib/http/routing/expressRouter' {
    interface ExpressRouter {
        WS(handlers: SocketHandlers, options?: SocketRouteOptions): this;
        WS(path: string, handlers: SocketHandlers, options?: SocketRouteOptions): this;
    }
}
export default socket();
`,
        'src/app/routes/ext/live/route.ts': route(
            "router.WS({ open: (client) => { client.send('hello'); } });",
        ),
        'src/app/extensions/rateLimit.ts': `
/// <reference types="@expressjs-kusto/rate-limit/augment" />
import { rateLimit } from '@expressjs-kusto/rate-limit';
export default rateLimit({ defaults: { windowMs: 60_000 } });
`,
        'src/app/routes/ext/limited/route.ts': route(
            'router.RATE_LIMIT({ max: 1 }, (r) => r.GET((_req, res) => { res.send("ok"); }));',
        ),
        'src/app/extensions/metrics.ts': `
import { metrics } from '@expressjs-kusto/metrics';
export default metrics({ token: process.env.METRICS_TOKEN });
`,
        'src/app/jobs/smoke.ts': `
import { defineJob } from '@expressjs-kusto/schedule';
export default defineJob({ name: 'smoke', cron: '0 3 * * *', async run({ log }) { log.Info('ran'); } });
`,
        'src/app/extensions/schedule.ts': `
import { schedule } from '@expressjs-kusto/schedule';
import smoke from '../jobs/smoke';
export default schedule({ jobs: [smoke] });
`,
        'src/app/routes/ext/job/route.ts': route(
            "router.POST(async (_req, res) => { res.json({ status: (await jobs.trigger('smoke')).status }); });",
            "import jobs from '@app/extensions/schedule';\n",
        ),
        'src/app/tasks/smoke.ts': `
import { defineTask } from '@expressjs-kusto/queue';
export const done: string[] = [];
export default defineTask({
    name: 'smoke',
    async run({ word }: { word: string }) { done.push(word); },
});
`,
        'src/app/extensions/queue.ts': `
import { queue } from '@expressjs-kusto/queue';
import smoke from '../tasks/smoke';
export default queue({ broker: process.env.QUEUE_BROKER, tasks: [smoke] });
`,
        'src/app/routes/ext/task/route.ts': route(
            "router.POST(async (_req, res) => { await smoke.delay({ word: 'done' }); res.sendStatus(202); });\nrouter.GET((_req, res) => { res.json(done); });",
            "import smoke, { done } from '@app/tasks/smoke';\n",
        ),
    });
}

async function checkExtensions() {
    const page = await fetch(`${BASE}/ext/page`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Hello/);
    const script = /src="([^"]*client[^"]*\.js[^"]*)"/.exec(html);
    assert.ok(script, html);
    assert.equal((await fetch(new URL(script[1], BASE))).status, 200);

    const message = await new Promise((resolve, reject) => {
        const socket = new WebSocket(`${BASE.replace('http', 'ws')}/ext/live`);
        const timer = setTimeout(() => reject(new Error('No socket message')), 10000);
        socket.onerror = () => reject(new Error('The socket failed'));
        socket.onmessage = ({ data }) => {
            clearTimeout(timer);
            socket.close();
            resolve(data);
        };
    });
    assert.equal(message, 'hello');

    const limited = [await fetch(`${BASE}/ext/limited`), await fetch(`${BASE}/ext/limited`)];
    assert.deepEqual(
        limited.map(({ status }) => status),
        [200, 429],
    );

    const headers = { authorization: 'Bearer smoke' };
    assert.match(await (await fetch(`${BASE}/metrics`, { headers })).text(), /\/ext\/limited/);

    const job = await fetch(`${BASE}/ext/job`, { method: 'POST' });
    assert.deepEqual(await job.json(), { status: 'success' });

    assert.equal((await fetch(`${BASE}/ext/task`, { method: 'POST' })).status, 202);
    for (let left = 30; ; left--) {
        const done = await (await fetch(`${BASE}/ext/task`)).json();
        if (done.length) break;
        assert.ok(left, 'The queued task did not run');
        await new Promise((resolve) => setTimeout(resolve, 300));
    }
}

async function checkDocker(tarball) {
    // 아직 배포하지 않은 패키지라 압축 파일을 이미지 안으로 옮겨야 한다. 배포한 뒤에는 필요 없는 부분이다.
    fs.copyFileSync(tarball, path.join(project, 'core.tgz'));
    runManager('npm', ['install', '--no-audit', '--no-fund', './core.tgz']);
    const dockerfile = path.join(project, 'Dockerfile');
    const original = fs.readFileSync(dockerfile, 'utf8');
    const changed = original.replace('package-lock.json ./', 'package-lock.json core.tgz ./');
    assert.notEqual(changed, original);
    fs.writeFileSync(dockerfile, changed);
    if (!exists('.dockerignore')) {
        write({ '.dockerignore': 'node_modules\n.git\ndist\n.kusto\nsrc/app/db/*/client\n' });
    }
    const image = `kusto-smoke-${process.pid}`;
    succeed('docker', ['build', '-q', '-t', image, '.']);
    const options = ['-p', `127.0.0.1:${PORT}:3000`, '--env-file', '.env'];
    const env = ['-e', 'NODE_ENV=production', '-e', 'HOST=0.0.0.0', '-e', 'PORT=3000'];
    succeed('docker', ['run', '-d', '--name', image, ...options, ...env, image]);
    try {
        await waitForServer(
            () =>
                run('docker', ['inspect', '-f', '{{.State.Running}}', image]).output.trim() ===
                'true',
            () => run('docker', ['logs', image]).output,
        );
    } finally {
        run('docker', ['rm', '-f', image]);
        run('docker', ['rmi', '-f', image]);
    }
}

async function createFromTemplate(tarball) {
    await step('create a project from the template', () => {
        buildTemplate(project, built);
        fs.copyFileSync(path.join(project, '.env.template'), path.join(project, '.env'));
        git('init', '-q');
        // 이 버전은 아직 npm 에 없으므로 만든 파일을 가리키게 한다.
        const file = path.join(project, 'package.json');
        const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
        pkg.dependencies[PACKAGE] = `file:${tarball.replace(/\\/g, '/')}`;
        fs.writeFileSync(file, JSON.stringify(pkg, null, 4) + '\n');
        runManager(manager, ['install']);
        git('add', '-A');
        git('commit', '-qm', 'init');
    });
    await step('type check before the first build', () => {
        runManager(manager, ['run', 'typecheck']);
    });
    await step('build, lint and test', () => {
        runManager(manager, ['run', 'build']);
        assert.ok(exists('dist/server.js') && !exists('src/core'));
        for (const name of ['lint', 'format:check']) runManager(manager, ['run', name]);
        write({
            'tests/router.test.ts': `
import '../.kusto/generated';
import { ExpressRouter } from '@lib/http/routing/expressRouter';
import route from '@app/routes/route';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';

test('the aliases reach the core and the app', async () => {
    expect(typeof new ExpressRouter().build()).toBe('function');
    expect(typeof route).toBe('function');
    await DependencyInjector.getInstance().initialize();
});
`,
        });
        runManager(manager, ['run', 'test']);
        fs.rmSync(path.join(project, 'tests'), { recursive: true });
        assert.equal(git('status', '--porcelain'), '');
    });
}

async function createByMigrating(tarball) {
    await step('create a project', () => {
        fs.mkdirSync(project);
        const archive = path.join(work, 'template.tar');
        succeed('git', ['archive', '--format=tar', '-o', archive, template], ROOT);
        succeed('tar', ['-xf', '../template.tar']);
        fs.copyFileSync(path.join(project, '.env.template'), path.join(project, '.env'));
        git('init', '-q');
        if (manager === 'npm') {
            runManager('npm', ['ci', '--no-audit', '--no-fund', '--prefer-offline']);
        } else {
            fs.rmSync(path.join(project, 'package-lock.json'));
            // pnpm 에서 이 템플릿을 쓰는 데 필요한 설정(packages/core/README.md 참고).
            if (manager === 'pnpm') {
                write({
                    'pnpm-workspace.yaml':
                        "dangerouslyAllowAllBuilds: true\npublicHoistPattern: ['@prisma/client-runtime-utils']\n",
                });
            }
            runManager(manager, ['install']);
        }
        git('add', '-A');
        git('commit', '-qm', 'init');
    });
    await step('refuse a modified core', () => {
        const file = path.join(project, 'src/core/lib/crud/crudHelpers.ts');
        fs.appendFileSync(file, '// mine\n');
        assert.match(migrate('--apply').output, /Commit or discard these changes first/);
        git('commit', '-qam', 'modify the core');
        const { status, output } = migrate('--apply');
        assert.equal(status, 1);
        assert.match(output, /your changes[^]*src\/core\/lib\/crud\/crudHelpers\.ts/);
        assert.equal(git('status', '--porcelain'), '');
        git('reset', '-q', '--hard', 'HEAD~1');
    });
    await step('preview changes nothing', () => {
        const { status, output } = migrate();
        assert.equal(status, 0, output);
        assert.doesNotMatch(output, /You need to do/);
        assert.equal(git('status', '--porcelain'), '');
    });
    await step('migrate and build', () => {
        const { status, output } = migrate('--apply', '--core', tarball);
        assert.equal(status, 0, output);
        assert.ok(!exists('src/core') && !exists('bin'));
        assert.ok(exists(`node_modules/${PACKAGE}/index.js`) && exists('dist/server.js'));
        assert.doesNotMatch(
            JSON.stringify(require(path.join(project, 'package.json'))),
            /src\/core/,
        );
    });
}

async function main() {
    let tarball;
    await step('build and pack', () => {
        build(built);
        runManager('npm', ['pack', '--pack-destination', work], built);
        tarball = path.join(
            work,
            fs.readdirSync(work).find((file) => file.endsWith('.tgz')),
        );
    });
    await (flag('template') ? createFromTemplate : createByMigrating)(tarball);
    await step('development server', () => checkServer(['-r', 'ts-node/register', 'src/index.ts']));
    await step('production bundle', () => checkServer(['dist/server.js']));
    if (flag('extensions')) {
        await step('install the extensions and build', () => {
            runManager(manager, [
                manager === 'npm' ? 'install' : 'add',
                ...EXTENSIONS.map((name) => `@expressjs-kusto/${name}`),
                ...['react', 'react-dom', 'react-router-dom', '@types/react', '@types/react-dom'],
            ]);
            writeExtensions();
            runManager(manager, ['run', 'build']);
        });
        await step('extensions in development', () =>
            checkServer(['-r', 'ts-node/register', 'src/index.ts'], checkExtensions),
        );
        await step('extensions in production', () =>
            checkServer(['dist/server.js'], checkExtensions),
        );
    }
    if (flag('docker')) await step('docker image', () => checkDocker(tarball));
}

main()
    .then(() => {
        fs.rmSync(built, { recursive: true, force: true });
        if (!flag('keep')) fs.rmSync(work, { recursive: true, force: true });
    })
    .catch((error) => {
        console.error(`FAILED (${work})\n${error.stack}`);
        process.exitCode = 1;
    });
