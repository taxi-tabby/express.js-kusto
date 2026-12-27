import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const LOGGER = JSON.stringify(path.join(ROOT, 'src/core/external/winston.ts'));

let dir: string;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-logger-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(source: string, env: Record<string, string> = {}) {
    return spawnSync(
        process.execPath,
        [
            '-r',
            'ts-node/register/transpile-only',
            '-e',
            `const { log } = require(${LOGGER});${source}`,
        ],
        {
            cwd: ROOT,
            encoding: 'utf8',
            timeout: 60_000,
            env: {
                ...process.env,
                NODE_ENV: 'production',
                // 개발자의 셸이나 jest(FORCE_COLOR)에서 온 설정이 결과를 바꾸지 않게 한다.
                FORCE_COLOR: '',
                LOG_LEVEL: '',
                LOG_FILE_LEVEL: '',
                LOG_MAX_SIZE: '',
                LOG_MAX_FILES: '',
                LOG_REDACT: '',
                LOG_REDACT_KEYS: '',
                LOG_DIR: dir,
                ...env,
            },
        },
    );
}

const json = (text: string): any[] =>
    text
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
const logs = (pattern: RegExp): any[] =>
    fs
        .readdirSync(dir)
        .filter((name) => pattern.test(name))
        .flatMap((name) => json(fs.readFileSync(path.join(dir, name), 'utf8')));

describe('로거 프로세스', () => {
    it('process.exit 직전과 exit 이벤트에서 남긴 로그도 파일에 남는다', () => {
        const { stdout } = run(
            `process.on('exit', () => log.Warn('in exit'));
             log.Info('one', { password: 'p' }); log.Debug('hidden'); log.Error('two'); process.exit(3);`,
        );
        const all = logs(/^\d{4}-\d\d-\d\d\.log$/);
        expect(all.map((line) => line.message)).toEqual(['one', 'two', 'in exit']);
        expect(all[0]).toMatchObject({ level: 'INFO', password: '[REDACTED]' });
        expect(all[0].timestamp).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
        expect(logs(/^error-/).map((line) => line.message)).toEqual(['two']);
        expect(json(stdout)).toEqual(all);
    });

    it.each([
        ['exceptions.log', 'uncaughtException', 'throw err'],
        ['rejections.log', 'unhandledRejection', 'Promise.reject(err)'],
    ])('%s 에 %s 를 남긴다', (file, kind, failure) => {
        const { status } = run(
            `setTimeout(() => { const err = Object.assign(new Error('boom'), { code: 'E1' }); ${failure}; }, 1);`,
        );
        const [line, ...rest] = logs(new RegExp(`^${file}$`));
        expect(rest).toEqual([]);
        expect(line.message).toContain(`${kind}: boom\nError: boom`);
        expect(line).toMatchObject({ level: 'ERROR', error: { code: 'E1' } });
        expect(line.process.pid).toEqual(expect.any(Number));
        expect(line.trace[0].line).toEqual(expect.any(Number));
        expect(logs(/^error-/)).toEqual([line]);
        expect(status).toBe(1);
    });

    it('같은 틱에 강제로 끝나도 그 틱의 첫 로그는 남는다', () => {
        run(`log.Info('started'); process.kill(process.pid, 'SIGKILL');`);
        expect(logs(/^\d/).map((line) => line.message)).toEqual(['started']);
    });

    it('오류가 없어도 보관 기간을 넘긴 error 로그를 지운다', () => {
        fs.writeFileSync(path.join(dir, 'error-2020-01-01.log'), '');
        run(`log.Info('x')`);
        expect(fs.readdirSync(dir)).not.toContain('error-2020-01-01.log');
    });

    it('예외가 이어져도 프로세스가 계속 돌며 모두 기록한다', () => {
        const { stdout, status } = run(
            `[new Error('e0'), 'e1', null].forEach((reason, i) => setTimeout(() => { throw reason; }, i * 20));
             setTimeout(() => log.Info('alive'), 200);`,
        );
        const kinds = logs(/^exceptions/).map((line) => line.message.split('\n')[0]);
        expect(kinds).toEqual(
            ['e0', 'e1', '(no error message)'].map((text) => `uncaughtException: ${text}`),
        );
        expect(json(stdout).at(-1).message).toBe('alive');
        expect(status).toBe(1);
    });

    it('콘솔을 끄고 파일도 쓸 수 없으면 예외를 stderr 로 남긴다', () => {
        const blocked = path.join(dir, 'file');
        fs.writeFileSync(blocked, '');
        const { stdout, stderr } = run(`setTimeout(() => { throw new Error('boom'); }, 1);`, {
            LOG_LEVEL: 'silent',
            LOG_DIR: blocked,
        });
        expect(stdout).toBe('');
        expect(stderr).toContain('uncaughtException: boom');
    });

    it('잘못된 크기와 보관 설정은 알리고 기본값을 쓴다', () => {
        const { stderr } = run(`log.Info('x')`, { LOG_MAX_SIZE: 'big', LOG_MAX_FILES: 'soon' });
        expect(stderr).toContain('LOG_MAX_SIZE');
        expect(stderr).toContain('LOG_MAX_FILES');
        expect(logs(/^\d/)).toHaveLength(1);
    });

    it('개발 출력은 사람이 읽는 줄이다', () => {
        const { stdout } = run(`log.Info('hi', { a: 1 })`, { NODE_ENV: 'development' });
        expect(stdout.replace(/\r/g, '')).toMatch(
            /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} 💡 \[INFO\]: hi\n\{\n {2}"a": 1\n\}\n$/,
        );
    });
});
