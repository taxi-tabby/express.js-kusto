import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** 부팅할 때(`src/index.ts`) 등록 파일을 지금 소스에 맞추는 단계. */
describe('ensureGenerated', () => {
    let root: string;
    const index = () => path.join(root, '.kusto/generated/index.ts');

    const addRepository = (name: string): void => {
        const file = path.join(root, 'src/app/repos', `${name}.repository.ts`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'export default class {}');
    };
    const boot = (env: NodeJS.ProcessEnv = {}) =>
        spawnSync(
            process.execPath,
            [
                '-r',
                require.resolve('ts-node/register/transpile-only'),
                path.join(root, 'src/core/scripts/ensureGenerated.ts'),
            ],
            {
                encoding: 'utf8',
                env: { ...process.env, TS_NODE_PROJECT: path.resolve('tsconfig.json'), ...env },
            },
        );

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-ensure-'));
        for (const folder of ['src/core/scripts', 'src/core/external']) {
            fs.cpSync(path.resolve(folder), path.join(root, folder), { recursive: true });
        }
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('없으면 만들고, 있어도 새 파일을 반영한다', () => {
        addRepository('first');
        expect(boot().status).toBe(0);
        expect(fs.readFileSync(index(), 'utf8')).toContain("'first'");

        addRepository('second');
        expect(boot().status).toBe(0);
        expect(fs.readFileSync(index(), 'utf8')).toContain("'second'");
    });

    it('생성에 실패하면 있던 파일로 계속하고, 없으면 멈춘다', () => {
        boot();
        const before = fs.readFileSync(index(), 'utf8');
        // 같은 이름이 되는 두 파일 — 생성기가 거부한다.
        addRepository('order-item');
        addRepository('order_item');
        const kept = boot();
        expect(kept.status).toBe(0);
        expect(kept.stderr).toContain('name conflict');
        expect(fs.readFileSync(index(), 'utf8')).toBe(before);

        fs.rmSync(index());
        const refused = boot();
        expect(refused.status).not.toBe(0);
        expect(refused.stderr).toContain('name conflict');
    });

    it('번들에서는 아무것도 하지 않는다', () => {
        expect(boot({ WEBPACK_BUILD: 'true' }).status).toBe(0);
        expect(fs.existsSync(index())).toBe(false);
    });
});
