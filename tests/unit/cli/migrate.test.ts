import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    blobIds,
    packageSpec,
    rewritePackageJson,
    rewriteTsconfig,
    runMigrate,
} from '@core/cli/migrate';

const NAME = '@expressjs-kusto/core';

describe('kusto migrate — 설정 파일', () => {
    it('tsconfig 의 주석을 지키면서 별칭과 include 만 바꾼다', () => {
        const text = `{
    // 주석
    "compilerOptions": { "paths": {
        "@app/*": ["./src/app/*"],
        "@core/*": ["./src/core/*"],
        "@lib/*": ["src/core/lib/*"],
        "@ext/*": ["./src/core/external/*"]
    } },
    "include": [
        "src/**/*.ts",
    ]
}`;
        const result = rewriteTsconfig(text, NAME);
        expect(result).toContain('// 주석');
        expect(result).toContain('"@app/*": ["./src/app/*"]');
        expect(result).toContain(`"@core/*": ["./node_modules/${NAME}/*"]`);
        expect(result).toContain(`"@lib/*": ["./node_modules/${NAME}/lib/*"]`);
        expect(result).toContain(`"@ext/*": ["./node_modules/${NAME}/external/*"]`);
        expect(result).toContain('"src/**/*.ts", ".kusto/generated/**/*.ts"\n    ]');
        expect(rewriteTsconfig(result, NAME)).toBe(result);
    });

    it('앱 전체를 보지 않는 include 는 그대로 둔다', () => {
        const text = '{ "include": ["app/routes/**/*.ts"] }';
        expect(rewriteTsconfig(text, NAME)).toBe(text);
    });

    it('스크립트·bin·별칭을 바꾸고 업데이터 스크립트를 뺀다', () => {
        const pkg: any = {
            bin: { kusto: 'bin/kusto.js' },
            scripts: {
                postinstall: 'patch-package',
                build: 'npm run db -- generate --all && webpack',
                typecheck: 'tsc --noEmit',
                'typecheck:core-strict': 'tsc -p tsconfig.core-strict.json',
                clean: 'node src/core/scripts/clean-tmp.js',
                generate: 'node src/core/scripts/generate.js',
                kusto: 'ts-node ./src/core/cli/kusto.ts',
                seed: 'ts-node ./src/core/scripts/kusto-db-cli.ts seed -a',
                'updater:check': 'ts-node ./src/core/updater/compare.ts',
                mine: 'node src/core/scripts/mine.js',
                ci: 'npm run typecheck:core-strict && npm test',
            },
            _moduleAliases: {
                '@core': './src/core',
                '@lib': './src/core/lib',
                '@app': './src/app',
            },
        };
        expect(rewritePackageJson(pkg, NAME)).toEqual(['mine', 'ci']);
        expect(pkg).toEqual({
            scripts: {
                postinstall:
                    'patch-package && (kusto generate || echo "[kusto] type generation skipped")',
                build: 'npm run db -- generate --all && webpack',
                typecheck: 'tsc --noEmit',
                pretypecheck: 'npm run generate',
                clean: `node node_modules/${NAME}/scripts/clean-tmp.js`,
                generate: 'kusto generate',
                kusto: 'kusto',
                seed: 'kusto db seed -a',
                mine: 'node src/core/scripts/mine.js',
                ci: 'npm run typecheck:core-strict && npm test',
            },
            _moduleAliases: {
                '@core': `./node_modules/${NAME}`,
                '@lib': `./node_modules/${NAME}/lib`,
                '@app': './src/app',
            },
        });
    });
});

describe('kusto migrate — --core', () => {
    const core = { name: NAME, version: '0.3.0' };

    it.each([
        [undefined, `${NAME}@0.3.0`],
        ['latest', `${NAME}@latest`],
        ['^0.3.1', `${NAME}@^0.3.1`],
        [`${NAME}@0.3.2`, `${NAME}@0.3.2`],
        ['core.tgz', 'core.tgz'],
        ['C:\\사용자 (1)\\core.tgz', 'C:\\사용자 (1)\\core.tgz'],
    ])('%s', (value, expected) => expect(packageSpec(core, value)).toBe(expected));

    it.each(['x" & calc', '%PATH%.tgz', '--prefix=x.tgz', 'left-pad@1', '@other/core@1.0.0'])(
        '%s 를 받지 않는다',
        (value) => expect(() => packageSpec(core, value)).toThrow('Invalid package'),
    );
});

describe('kusto migrate — 시작 조건', () => {
    let root: string;
    let coreDir: string;
    let output: string;
    const ORIGINAL = 'export const original = 1;\n';

    const write = (file: string, content: string): void => {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    };
    const git = (...args: string[]): string => {
        const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
        const result = spawnSync('git', [...identity, '-c', 'core.autocrlf=false', ...args], {
            cwd: root,
            encoding: 'utf8',
        });
        if (result.status !== 0) throw new Error(result.stderr);
        return result.stdout;
    };
    const commit = (): void => {
        git('add', '-A');
        git('commit', '-qm', 'x');
    };

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-migrate-'));
        coreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-core-'));
        fs.writeFileSync(
            path.join(coreDir, 'package.json'),
            JSON.stringify({ name: NAME, version: '0.3.0', dependencies: { winston: '^3.0.0' } }),
        );
        fs.writeFileSync(
            path.join(coreDir, 'migration.json'),
            JSON.stringify({
                blobs: [blobIds(Buffer.from(ORIGINAL))[0]],
                files: { 'src/index.ts': `import '${NAME}';\n` },
            }),
        );
        write('package.json', '{ "dependencies": { "winston": "^3.0.0" } }');
        write('tsconfig.json', '{ "compilerOptions": { "paths": {} } }');
        write('src/index.ts', ORIGINAL);
        // Windows 에서 CRLF 로 받은 원본.
        write('src/core/index.ts', ORIGINAL.replace(/\n/g, '\r\n'));
        // 프로젝트마다 다른 생성 파일.
        write('src/core/lib/types/generated-db-types.ts', 'export type Mine = 1;\n');
        git('init', '-q');
        commit();
        output = '';
        jest.spyOn(console, 'log').mockImplementation((text) => void (output += `${text}\n`));
    });
    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(coreDir, { recursive: true, force: true });
    });

    it('기본은 미리보기이고 아무것도 바꾸지 않는다', () => {
        expect(runMigrate(root, coreDir, {})).toBe(0);
        expect(output).toContain('src/core (2 files)');
        expect(output).toContain('Remove them if you do not need them:\n  winston');
        expect(git('status', '--porcelain')).toBe('');
    });

    it('예전 코어와 설정 파일만 쓰던 패키지도 지워도 된다고 알린다', () => {
        const names = ['archiver', 'dotenv', 'module-alias', 'webpack-node-externals', 'multer'];
        const dependencies = Object.fromEntries(names.map((name) => [name, '*']));
        write('package.json', JSON.stringify({ dependencies }));
        write('src/app/env.ts', "import 'dotenv/config';\n");
        commit();
        expect(runMigrate(root, coreDir, {})).toBe(0);
        expect(output).toContain(
            'if you do not need them:\n  archiver module-alias webpack-node-externals\n',
        );
    });

    it('커밋하지 않은 변경이 있으면 --apply 도 멈춘다', () => {
        write('src/app/new.ts', '');
        expect(runMigrate(root, coreDir, { apply: true })).toBe(1);
        expect(output).toContain('Commit or discard these changes first');
        expect(fs.existsSync(path.join(root, 'src/core/index.ts'))).toBe(true);
    });

    it('고치거나 더한 코어 파일이 있으면 목록을 보이고 멈춘다', () => {
        write('src/core/index.ts', `${ORIGINAL}// mine\n`);
        write('src/core/lib/extra.ts', 'export {};\n');
        commit();
        expect(runMigrate(root, coreDir, { apply: true })).toBe(1);
        expect(output).toContain('  src/core/index.ts\n  src/core/lib/extra.ts');
        expect(output).not.toContain('  src/core/lib/types/generated-db-types.ts');
        expect(git('status', '--porcelain')).toBe('');
    });

    it('사용자가 고친 진입 파일과 코어를 상대 경로로 쓰는 파일은 직접 고치라고 알린다', () => {
        write('src/index.ts', `${ORIGINAL}// mine\n`);
        write('src/jobs/job.ts', "import '../core/index';\n");
        commit();
        expect(runMigrate(root, coreDir, {})).toBe(0);
        expect(output).toContain('src/index.ts was changed by you');
        expect(output).toContain(`import '${NAME}';`);
        expect(output).toContain('instead of a relative path in:\n  src/jobs/job.ts');
    });

    it('src/core 가 없는 폴더에서는 던진다', () => {
        expect(() => runMigrate(coreDir, coreDir, {})).toThrow('src/core');
    });

    it('git 이 되살릴 수 없는 파일은 지우지 않고 알린다', () => {
        write('.gitignore', 'src/core/updater/temp-update/\nsrc/core/tmp/\n');
        commit();
        write('src/core/updater/temp-update/backup/mine.ts', '// my backup\n');
        write('src/core/tmp/routes-map.ts', 'export {};\n');
        expect(runMigrate(root, coreDir, {})).toBe(0);
        expect(output).toContain('src/core (3 files)');
        expect(output).toContain('  src/core/updater/temp-update/backup/mine.ts');
    });

    it('git 이 추적하지 않는 프로젝트에서는 멈춘다', () => {
        write('.gitignore', 'nested/\n');
        commit();
        for (const file of ['package.json', 'tsconfig.json', 'src/core/index.ts']) {
            write(`nested/${file}`, '{}');
        }
        expect(runMigrate(path.join(root, 'nested'), coreDir, { apply: true })).toBe(1);
        expect(output).toContain('Git does not track package.json, tsconfig.json');
    });

    it('git status 에 숨긴 변경이 있으면 멈춘다', () => {
        git('update-index', '--skip-worktree', 'package.json');
        expect(runMigrate(root, coreDir, { apply: true })).toBe(1);
        expect(output).toContain('skip-worktree or assume-unchanged):\n  package.json');
    });

    it('Express 4 프로젝트와 워크스페이스 패키지에서는 멈춘다', () => {
        write('package-lock.json', '{}');
        write('api/package.json', '{ "dependencies": { "express": "^4.18.3" } }');
        write('api/tsconfig.json', '{}');
        write('api/src/core/index.ts', ORIGINAL);
        commit();
        expect(runMigrate(path.join(root, 'api'), coreDir, { apply: true })).toBe(1);
        expect(output).toContain('uses Express 4');
        expect(output).toContain('workspace package');
    });

    it('없어지는 스크립트를 쓰는 워크플로와 없는 webpack 설정을 알린다', () => {
        write('.github/workflows/ci.yml', 'run: npm run typecheck:core-strict\n');
        git('rm', '-q', 'src/index.ts');
        commit();
        expect(runMigrate(root, coreDir, {})).toBe(0);
        expect(output).toContain('  .github/workflows/ci.yml');
        expect(output).toContain('src/index.ts was not found');
    });
});
