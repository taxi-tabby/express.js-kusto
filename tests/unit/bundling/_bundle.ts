import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import webpack from 'webpack';

/** 실제 webpack 설정으로 작은 번들을 만들어 별도 프로세스로 실행하는 시험 도구. */
export const projectRoot = path.resolve(__dirname, '../../..');
export const workDir = path.join(
    projectRoot,
    'node_modules/.cache',
    `kusto-bundle-test-${process.pid}-${Date.now()}`,
);
export const makeConfig = require(path.join(projectRoot, 'webpack.config.js'));

/** `root` 아래에 파일들을 쓴다. 키는 `/` 로 나눈 상대 경로. */
export function writeFiles(root: string, files: Record<string, string>): void {
    for (const [file, code] of Object.entries(files)) {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, code);
    }
}

export function runWebpack(config: webpack.Configuration): Promise<void> {
    return new Promise((resolve, reject) => {
        webpack(config, (error, stats) => {
            if (error || stats?.hasErrors()) reject(error ?? new Error(stats?.toString()));
            else resolve();
        });
    });
}

/** `main.js` 를 묶어 `<workDir>/<name>/bundle.js` 를 만든다. `alias` 는 설정의 별칭보다 먼저 적용된다. */
export async function bundle(
    name: string,
    mode: 'production' | 'development',
    files: Record<string, string>,
    { alias = {}, externals }: { alias?: Record<string, string>; externals?: unknown[] } = {},
): Promise<string> {
    const dir = path.join(workDir, name);
    writeFiles(dir, files);
    const config = makeConfig({}, { mode });
    await runWebpack({
        ...config,
        entry: path.join(dir, 'main.js'),
        output: { path: dir, filename: 'bundle.js' },
        resolve: { ...config.resolve, alias: { ...alias, ...config.resolve.alias } },
        externals: externals ?? config.externals,
        plugins: config.plugins.filter((p: unknown) => p instanceof webpack.DefinePlugin),
    });
    return path.join(dir, 'bundle.js');
}

/** `.env` 가 있는 새 폴더에서 번들을 실행하고 마지막 줄을 돌려준다. */
export function run(file: string, dotenv: string, nodeEnv?: string): string {
    const cwd = fs.mkdtempSync(path.join(workDir, 'run-'));
    fs.writeFileSync(path.join(cwd, '.env'), dotenv);
    fs.writeFileSync(path.join(cwd, '.env.dev'), 'WHICH=dev\n');
    fs.writeFileSync(path.join(cwd, '.env.prod'), 'WHICH=prod\n');
    const env: NodeJS.ProcessEnv = { ...process.env, LOG_LEVEL: 'silent', LOG_DIR: cwd };
    delete env.NODE_ENV;
    if (nodeEnv !== undefined) env.NODE_ENV = nodeEnv;
    const { stdout, stderr } = spawnSync(process.execPath, [file], { cwd, env, encoding: 'utf8' });
    return stdout.trim().split('\n').pop() || stderr;
}

export function cleanUp(): void {
    fs.rmSync(workDir, { recursive: true, force: true });
}
