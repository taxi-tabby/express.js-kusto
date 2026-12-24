import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');

/** 로거를 import 한 별도 프로세스를 끝까지 돌리고 종료 코드와 출력을 본다. */
function runScript(source: string): { status: number | null; stdout: string } {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-exit-'));
    try {
        const winston = JSON.stringify(path.join(ROOT, 'src/core/external/winston.ts'));
        const { status, stdout } = spawnSync(
            process.execPath,
            ['-r', 'ts-node/register/transpile-only', '-e', `require(${winston});${source}`],
            {
                cwd: ROOT,
                encoding: 'utf8',
                timeout: 60_000,
                env: { ...process.env, NODE_ENV: 'test', LOG_DIR: logDir },
            },
        );
        return { status, stdout };
    } finally {
        fs.rmSync(logDir, { recursive: true, force: true });
    }
}

describe('로거를 쓰는 프로세스의 종료 코드', () => {
    it.each([
        ['던진 예외', 'throw new Error("job failed")'],
        ['처리하지 않은 거부', 'Promise.reject(new Error("job failed"))'],
    ])('%s 는 실행을 멈추지 않지만 종료 코드는 1 이다', (_label, failure) => {
        const { status, stdout } = runScript(
            `setTimeout(() => console.log("still running"), 200); setTimeout(() => { ${failure} }, 10);`,
        );

        expect(stdout).toContain('still running');
        expect(status).toBe(1);
    });

    it('실패가 없으면 0 이다', () => {
        expect(runScript('').status).toBe(0);
    });
});
