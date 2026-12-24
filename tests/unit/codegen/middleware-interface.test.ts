import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const GENERATOR = path.resolve('src/core/scripts/generate-injectable-types.js');

describe('미들웨어 파라미터 인터페이스 찾기', () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-gen-interface-'));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    const generate = (source: string) => {
        const folder = path.join(root, 'src/app/injectable/auth');
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, 'jwt.middleware.interface.ts'), source);
        const result = spawnSync(process.execPath, [GENERATOR], { cwd: root, encoding: 'utf8' });
        const output = path.join(root, 'src/core/lib/types/generated-injectable-types.ts');
        const generated = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '';
        return {
            status: result.status,
            imported: /import \{ (\w+) as \w+ \}/.exec(generated)?.[1],
        };
    };

    it.each([
        ['한 줄 주석', '// export interface OldParams { a: string }'],
        ['블록 주석', '/*\nexport interface OldParams { a: string }\n*/'],
        ['설명 문장', '/** Every file needs an export interface with a name. */'],
        ['문자열', "export const HINT = 'export interface OldParams';"],
    ])('%s 안의 export interface 는 건너뛴다', (_where, before) => {
        const source = `${before}\nexport interface JwtParams { secret: string }\n`;
        expect(generate(source)).toEqual({ status: 0, imported: 'JwtParams' });
    });

    it('주석으로만 있으면 인터페이스가 없는 것이다', () => {
        expect(generate('// export interface OldParams {}\n').status).toBe(1);
    });
});
