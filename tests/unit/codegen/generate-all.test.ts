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

    it('빌드용 맵은 --build 일 때만 등록하고, clean 과 다음 generate 가 지운다', () => {
        write('src/app/routes/route.ts', 'export default {};');
        for (const [script, ...args] of [['clean-tmp.js'], ['generate.js']] as const) {
            expect(run('generate.js', '--build')).toBe(0);
            expect(read('index.ts')).toContain("routes: () => import('./routes-map')");
            expect(read('routes-map.ts')).toContain("from '../../src/app/routes/route'");

            expect(run(script, ...args)).toBe(0);
            expect(read('index.ts')).not.toContain('routes-map');
            expect(fs.existsSync(generated('routes-map.ts'))).toBe(false);
            expect(fs.existsSync(generated('extensions-map.ts'))).toBe(false);
        }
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

    it('생성기 하나가 실패하면 종료 코드 1', () => {
        write('src/app/injectable/a.middleware.interface.ts', 'export type A = object;');
        expect(run('generate.js')).toBe(1);
    });
});
