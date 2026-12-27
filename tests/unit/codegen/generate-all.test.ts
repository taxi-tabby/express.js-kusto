import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SCRIPTS = path.resolve('src/core/scripts');

/** `npm run generate` 전체: 진입점이 싣는 `index.ts`, 빌드용 맵, 예전 생성 파일. */
describe('generate.js — .kusto/generated', () => {
    let root: string;

    const write = (file: string, content: string): void => {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    };
    const run = (script: string, ...args: string[]): number | null =>
        spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], { cwd: root }).status;
    const generated = (name: string): string => path.join(root, '.kusto/generated', name);
    const read = (name: string): string => fs.readFileSync(generated(name), 'utf8');

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-gen-all-'));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('src/app 이 없어도 빈 목록으로 성공하고 커밋되지 않게 한다', () => {
        expect(run('generate.js')).toBe(0);
        expect(read('index.ts')).toContain("import { registerProject } from '@core/register';");
        expect(read('index.ts')).toMatch(/repositories = \{\s*\}/);
        expect(read('.gitignore')).toBe('*\n');
    });

    it('package.json 의 앱 정보를 등록한다', () => {
        write('package.json', '{ "name": "my-api", "version": "1.4.0", "private": true }');
        run('generate.js');
        expect(read('index.ts')).toContain('app: {"name":"my-api","version":"1.4.0"}');
    });

    it('빌드용 맵은 따로 두어, 빌드 도중의 일반 generate 가 지우지 않고 clean 만 지운다', () => {
        write('src/app/routes/route.ts', 'export default {};');
        const map = path.join(root, '.kusto/build/routes-map.ts');

        expect(run('generate.js', '--build')).toBe(0);
        expect(run('generate.js')).toBe(0);
        expect(fs.readFileSync(map, 'utf8')).toContain("from '../../src/app/routes/route'");
        expect(fs.readFileSync(path.join(root, '.kusto/build/index.ts'), 'utf8')).toContain(
            "routes: () => import('./routes-map')",
        );

        expect(run('clean-tmp.js')).toBe(0);
        expect(fs.existsSync(map)).toBe(false);
        expect(fs.existsSync(generated('index.ts'))).toBe(true);
    });

    it('0.2.x 의 생성 타입 파일은 재수출로 바꾸고, 없으면 만들지 않는다', () => {
        const legacy = 'src/core/lib/types/generated-db-types.ts';
        write(
            legacy,
            "// Auto-generated file - Do not edit manually\nimport '@app/db/removed/client';\n",
        );
        run('generate.js');
        // 이 저장소가 배포하는 파일과 같아야 한다.
        const shipped = fs.readFileSync(path.resolve(legacy), 'utf8').replace(/\r\n/g, '\n');
        expect(fs.readFileSync(path.join(root, legacy), 'utf8')).toBe(shipped);
        expect(
            fs.existsSync(path.join(root, 'src/core/lib/types/generated-repository-types.ts')),
        ).toBe(false);
    });

    it('읽지 못한 라우트 폴더가 있으면 빌드용 맵을 남기지 않고 멈춘다', () => {
        write('src/app/routes/route.ts', 'export default {};');
        write('src/app/routes/admin/route.ts', 'export default {};');
        write('.kusto/build/routes-map.ts', '// 지난 빌드');
        // 권한이 없는 폴더를 OS 와 무관하게 흉내 낸다.
        write(
            'deny.js',
            `const fs = require('fs');
            const read = fs.readdirSync;
            fs.readdirSync = (dir, ...rest) => {
                if (/routes.admin$/.test(String(dir))) throw new Error('EACCES: permission denied');
                return read(dir, ...rest);
            };`,
        );
        const deny = path.join(root, 'deny.js').replace(/\\/g, '/');
        const generate = (...args: string[]) =>
            spawnSync(process.execPath, [path.join(SCRIPTS, args[0]!), ...args.slice(1)], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, NODE_OPTIONS: `--require "${deny}"` },
            });

        expect(generate('generate-routes-map.js').status).toBe(1);
        const build = generate('generate.js', '--build');
        expect(build.status).toBe(1);
        expect(build.stderr).toContain('Failed: generate-routes-map.js');
        expect(build.stderr).toContain(path.join('src', 'app', 'routes', 'admin'));
        expect(build.stderr).toContain('EACCES');
        expect(fs.existsSync(path.join(root, '.kusto/build/routes-map.ts'))).toBe(false);
        // postinstall 이 부르는 일반 generate 는 라우트를 읽지 않는다.
        expect(generate('generate.js').status).toBe(0);
    });

    it('생성기 하나가 실패하면 종료 코드 1', () => {
        write('src/app/injectable/a.middleware.interface.ts', 'export type A = object;');
        expect(run('generate.js')).toBe(1);
    });
});
