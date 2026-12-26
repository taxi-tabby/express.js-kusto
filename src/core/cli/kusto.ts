#!/usr/bin/env node
import * as path from 'path';
import { registerModuleAliases } from '../external/moduleAliases';
import {
    findDependentProject,
    isInstalledPackage,
    resolveProjectRoot,
} from '../external/projectRoot';

const CORE_DIR = path.resolve(__dirname, '..');
/** npm 패키지로 설치된 코어인지. 아니면 프로젝트의 `src/core` 다. */
const IS_PACKAGE = isInstalledPackage(CORE_DIR);

// 패키지의 import 는 이미 상대 경로다.
if (!IS_PACKAGE) registerModuleAliases(resolveProjectRoot(CORE_DIR));

import * as fs from 'fs';
import { Command } from 'commander';
import { spawnSync } from 'child_process';
import { program as dbProgram } from '@core/scripts/kusto-db-cli';
import { runMonitor } from '@core/cli/monitor/monitorTui';
import { loadEnvFiles } from '@lib/config/envFiles';

/**
 * 통합 프로젝트 CLI — `kusto`.
 *
 * 흩어져 있던 진입점(db CLI, updater 스크립트, 타입 generate)을 하나의 commander 트리로
 * 묶는다. 기존 npm 스크립트(db / updater:* / generate)도 그대로 동작한다.
 *
 *   kusto dev [--serve]            개발 서버(파일이 바뀌면 다시 시작)
 *   kusto db <...>                 데이터베이스/Prisma 관리 (기존 kusto-db CLI)
 *   kusto update check             업데이트 확인
 *   kusto update apply [opts]      최신 업데이트 다운로드·적용
 *   kusto update build             릴리스 업데이트 패키지 생성(메인테이너)
 *                                  (npm 패키지로 설치했으면 셋 다 `npm install` 을 안내하고 끝난다)
 *   kusto generate [--build]       프레임워크 타입 생성(db/injectable/repository)
 *   kusto release <...>            프레임워크의 버전·산출물·배포 (프레임워크 저장소에만 있다)
 */

const manifest = require(
    path.join(IS_PACKAGE ? CORE_DIR : resolveProjectRoot(CORE_DIR), 'package.json'),
) as { name: string; version?: string };

const kusto = new Command('kusto')
    .description('Express.js-Kusto framework CLI')
    .version(manifest.version ?? '0.0.0');

// 패키지로 설치하면 하위 폴더에서도 실행할 수 있다. 모든 명령이 cwd 를 프로젝트 루트로 보므로 여기서 옮긴다.
// 이 훅은 옵션을 읽은 뒤에 돈다 — 파일 경로 옵션은 사용자가 있던 폴더를 기준으로 이미 풀려 있다.
kusto.hook('preAction', (_kusto, command) => {
    // migrate 는 아직 패키지를 쓰지 않는 프로젝트에서 돈다.
    const isMigrate = command.name() === 'migrate' && command.parent === kusto;
    if (!IS_PACKAGE || isMigrate) return;
    const root = findDependentProject(manifest.name, process.cwd());
    if (root) process.chdir(root);
    // monitor 는 주소만 있으면 된다.
    else if (command.name() !== 'monitor') {
        throw new Error(
            `No project found: no package.json from ${process.cwd()} upward depends on ${manifest.name}.`,
        );
    }
});

// ── dev: 파일이 바뀌면 다시 시작하는 개발 서버 ──────────────────────────────────
kusto
    .command('dev')
    .description('Start the development server and restart it when a file changes')
    .option('--serve', 'Run the built bundle (dist/server.js) instead of src/index.ts')
    .action((opts) => require('./dev/runDev').runDev(process.cwd(), opts));

// ── db: 기존 db CLI program 을 'db' 서브커맨드로 마운트 ──────────────────────
dbProgram.name('db').description('Database / Prisma management');
kusto.addCommand(dbProgram);

// ── update: 프레임워크 자체 업데이트 ─────────────────────────────────────────
/** npm 이 파일을 관리하므로 고치지 않고 명령만 알려 준다. 갱신된 것이 없으니 종료 코드는 1 이다. */
function packageUpdateCommand(): Command {
    return new Command('update')
        .description('Show how to update the framework (installed from npm)')
        .argument('[args...]')
        .allowUnknownOption()
        .action(() => {
            console.error(
                `${manifest.name} ${manifest.version} is installed from npm. Nothing was changed. To update:\n\n` +
                    `  npm install ${manifest.name}@latest\n`,
            );
            process.exitCode = 1;
        });
}

kusto.addCommand(IS_PACKAGE ? packageUpdateCommand() : require('./zipUpdate').updateCommand);

// ── migrate: `src/core` 방식의 프로젝트를 npm 패키지로 전환 (패키지에만 있다) ──────
if (IS_PACKAGE) {
    kusto
        .command('migrate')
        .description('Move a project from src/core to this npm package (preview by default)')
        .option('--apply', 'Change the files and install the package')
        .option(
            '--core <spec>',
            'Package to install: a version, a tag or a .tgz file (default: this one)',
        )
        .action((opts) => {
            process.exitCode = require('./migrate').runMigrate(process.cwd(), CORE_DIR, opts);
        });
}

// ── monitor: 실행 중인 dev 서버의 실시간 상태(htop 형) ───────────────────────
kusto
    .command('monitor')
    .alias('top')
    .description(
        'Live server dashboard (process / requests / DB / routes). Dev server must be running.',
    )
    .option('--url <url>', 'Full metrics URL (overrides host/port)')
    .option('--host <host>', 'Server host (default localhost)')
    .option('--port <port>', 'Server port (default $PORT, also read from .env, or 3000)', (v) =>
        parseInt(v, 10),
    )
    .option('--interval <ms>', 'Refresh interval in ms (default 1000)', (v) => parseInt(v, 10))
    .action((opts) => {
        // 서버가 PORT 를 읽는 곳과 같아야 같은 서버를 본다.
        loadEnvFiles();
        runMonitor({ url: opts.url, host: opts.host, port: opts.port, interval: opts.interval });
    });

// ── generate: 프레임워크 타입 생성 (db/injectable/repository) ─────────────────
kusto
    .command('generate')
    .description('Generate framework types (db / injectable / repository)')
    .option('--build', 'Include build-time generators (routes map, etc.)')
    .action((opts) => {
        const scriptPath = path.resolve(__dirname, '..', 'scripts', 'generate.js');
        const args = opts.build ? ['--build'] : [];
        const res = spawnSync(process.execPath, [scriptPath, ...args], { stdio: 'inherit' });
        if (res.error) {
            console.error(`Failed to run generate: ${res.error.message}`);
            process.exit(1);
        }
        process.exit(res.status ?? 1);
    });

// ── extensions: 설치된 확장의 빌드 훅 실행 ───────────────────────────────────
const extensions = new Command('extensions').description('Kusto extension tooling');
extensions
    .command('build')
    .description("Run installed extensions' onBuild hooks (e.g. bundle client assets)")
    .option('--production', 'Build in production mode')
    .action(async (opts) => {
        // `src/core` 방식은 CLI 자체가 ts-node 와 별칭 위에서 돈다. 패키지는 JS 라 여기서 준비한다.
        // 타입 검사는 하지 않는다. 활성화 파일의 `declare module '@lib/...'` 는 코어의 타입을 누가 먼저 읽어야
        // 통과하는데 여기서는 아무도 읽지 않는다. 검사는 `npm run typecheck` 가 한다.
        if (IS_PACKAGE) {
            registerModuleAliases(process.cwd());
            require(require.resolve('ts-node/register/transpile-only', { paths: [process.cwd()] }));
        }
        // 활성화 파일이 `injected`/`repo` 타입을 쓸 수 있도록 프로젝트 등록 파일을 먼저 싣는다.
        const generated = path.resolve(process.cwd(), '.kusto/generated/index.ts');
        if (fs.existsSync(generated)) require(generated);

        // 무거운 라우팅 그래프를 모든 CLI 호출에서 끌어오지 않도록 지연 로드.

        const { loadExtensions } = require('@lib/extensions/loadExtensions');

        const { extensionRegistry } = require('@lib/extensions/extensionRegistry');

        const { log } = require('@ext/winston');
        const loaded = loadExtensions();
        await extensionRegistry.runBuild({
            rootDir: process.cwd(),
            appDir: path.resolve(process.cwd(), 'src', 'app'),
            isProduction: !!opts.production || process.env.NODE_ENV === 'production',
            log,
        });
        console.log(`Extension build complete (${loaded.length} extension(s)).`);
    });
kusto.addCommand(extensions);

// ── release: 프레임워크의 버전·산출물·배포 (프레임워크 저장소에만 있다) ────────────────
const releaseFile = path.resolve(CORE_DIR, '../../packages/release/command.js');
if (!IS_PACKAGE && fs.existsSync(releaseFile)) {
    kusto.addCommand(require(releaseFile).releaseCommand(Command));
}

kusto.parseAsync(process.argv).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
});
