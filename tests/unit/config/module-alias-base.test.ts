import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * module-alias 기준 경로 명시 가드.
 *
 * `module-alias/register` 는 cwd 에서 위로 올라가며 처음 만나는 package.json 의 `_moduleAliases` 를 쓴다.
 * 워크스페이스/모노레포(호이스팅)에서는 그 package.json 이 프로젝트 것이 아닐 수 있다.
 * `registerModuleAliases(projectRoot)` 는 `base` 를 명시해 cwd 와 무관하게 해석한다.
 *
 * jest 는 자체 require 를 쓰므로 `Module._resolveFilename` 패치가 보이지 않는다 -> 실제 node 자식 프로세스로 검증한다.
 */
const repoRoot = path.resolve(__dirname, '..', '..', '..');

describe('registerModuleAliases — 명시한 프로젝트 루트 기준으로 별칭을 등록한다', () => {
    let tmp: string;
    let otherCwd: string;

    beforeAll(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-alias-root-'));
        otherCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-alias-cwd-'));
        fs.writeFileSync(
            path.join(tmp, 'package.json'),
            JSON.stringify({ name: 'probe-root', _moduleAliases: { '@probe': './probe' } }),
        );
        fs.mkdirSync(path.join(tmp, 'probe'));
        fs.writeFileSync(path.join(tmp, 'probe', 'index.js'), "module.exports = 'probe-ok';");
        // cwd 쪽 package.json 은 별칭이 전혀 없다 — 예전 방식이면 여기를 읽는다.
        fs.writeFileSync(path.join(otherCwd, 'package.json'), JSON.stringify({ name: 'other' }));
    });

    afterAll(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.rmSync(otherCwd, { recursive: true, force: true });
    });

    it('cwd 의 package.json 이 다르더라도 tmp 루트의 _moduleAliases 로 require 가 풀린다', () => {
        const script = `
            const { registerModuleAliases } = require(${JSON.stringify(
                path.join(repoRoot, 'src/core/external/moduleAliases.ts').replace(/\\/g, '/'),
            )});
            registerModuleAliases(${JSON.stringify(tmp)});
            process.stdout.write(String(require('@probe')));
        `;
        const res = spawnSync(
            process.execPath,
            ['-r', 'ts-node/register/transpile-only', '-e', script],
            {
                cwd: otherCwd,
                encoding: 'utf-8',
                env: {
                    ...process.env,
                    TS_NODE_PROJECT: path.join(repoRoot, 'tsconfig.json'),
                    NODE_PATH: path.join(repoRoot, 'node_modules'),
                },
            },
        );
        expect(res.stderr).toBe('');
        expect(res.stdout).toBe('probe-ok');
    });
});
