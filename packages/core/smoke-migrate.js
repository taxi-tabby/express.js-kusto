/**
 * 새 템플릿 프로젝트를 저장소 밖에 만들어 `kusto migrate` 로 전환하고, 전환된 서버를 켜 본다.
 *
 *   node packages/core/smoke-migrate.js [HEAD | framework-v0.2.13 | ...] [--keep]
 *
 * 템플릿은 `create-kusto-app` 이 받는 것과 같은 `git archive` 다. 커밋한 내용만 들어간다.
 */
const { spawn, spawnSync } = require('child_process');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { build } = require('./build');

const ROOT = path.resolve(__dirname, '../..');
const PACKAGE = '@expressjs-kusto/core';
const PORT = process.env.SMOKE_PORT ?? '48923';
const template = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? 'HEAD';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-migrate-'));
const project = path.join(work, 'project');
// 저장소 안에 만들어야 CLI 의 의존성(commander)을 저장소의 node_modules 에서 찾는다.
const built = path.join(ROOT, '.kusto/package');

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
/** Windows 의 npm 은 `.cmd` 라 셸이 필요하다(인자에 공백을 쓰지 않는다). */
function npm(args, cwd) {
    const windows = process.platform === 'win32';
    return windows ? succeed('cmd', ['/c', 'npm', ...args], cwd) : succeed('npm', args, cwd);
}
const migrate = (...args) =>
    run(process.execPath, [path.join(built, 'cli/kusto.js'), 'migrate', ...args]);
const exists = (file) => fs.existsSync(path.join(project, file));

async function step(name, action) {
    const started = Date.now();
    await action();
    console.log(`ok  ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
}

async function checkServer(args) {
    const child = spawn(process.execPath, args, {
        cwd: project,
        env: { ...process.env, HOST: '127.0.0.1', PORT },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
        const deadline = Date.now() + 60000;
        for (;;) {
            // DB 가 없으므로 healthz 는 503 이다. 템플릿의 첫 라우트가 응답하면 된다.
            const response = await fetch(`http://127.0.0.1:${PORT}/`).catch(() => undefined);
            if (response) {
                assert.equal(response.status, 200, output);
                return;
            }
            if (child.exitCode !== null || Date.now() > deadline) {
                throw new Error(`The migrated server did not start\n${output}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 300));
        }
    } finally {
        child.kill();
        await exited;
    }
}

async function main() {
    let tarball;
    await step('build and pack', () => {
        build(built);
        npm(['pack', '--pack-destination', work], built);
        tarball = path.join(
            work,
            fs.readdirSync(work).find((file) => file.endsWith('.tgz')),
        );
    });
    await step('create a project', () => {
        fs.mkdirSync(project);
        const archive = path.join(work, 'template.tar');
        succeed('git', ['archive', '--format=tar', '-o', archive, template], ROOT);
        succeed('tar', ['-xf', '../template.tar']);
        fs.copyFileSync(path.join(project, '.env.template'), path.join(project, '.env'));
        git('init', '-q');
        git('add', '-A');
        git('commit', '-qm', 'init');
        npm(['ci', '--no-audit', '--no-fund', '--prefer-offline']);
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
    await step('development server', () => checkServer(['-r', 'ts-node/register', 'src/index.ts']));
    await step('production bundle', () => checkServer(['dist/server.js']));
}

main()
    .then(() => {
        if (!process.argv.includes('--keep')) fs.rmSync(work, { recursive: true, force: true });
    })
    .catch((error) => {
        console.error(`FAILED (${work})\n${error.stack}`);
        process.exitCode = 1;
    });
