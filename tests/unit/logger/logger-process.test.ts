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
                LOG_OUTPUTS: '',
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
    it('close 한 뒤에 남긴 로그도 process.exit 에서 사라지지 않는다', () => {
        run(
            `log.Info('before'); log.close(); log.Info('one'); log.Info('two');
            process.on('exit', () => { log.Info('three'); log.Info('four'); }); process.exit(0);`,
        );
        expect(logs(/^\d.*\.log$/).map(({ message }) => message)).toEqual([
            'before',
            'one',
            'two',
            'three',
            'four',
        ]);
    });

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

    it('LOG_OUTPUTS=console 이면 로그 폴더를 만들지 않는다', () => {
        const target = path.join(dir, 'logs');
        const { stdout } = run(`log.Info('a')`, { LOG_OUTPUTS: 'console', LOG_DIR: target });
        expect(json(stdout)).toHaveLength(1);
        expect(fs.existsSync(target)).toBe(false);
    });

    it('LOG_OUTPUTS=file 이면 콘솔에 쓰지 않고, none 이면 아무 데도 쓰지 않는다', () => {
        expect(run(`log.Info('a')`, { LOG_OUTPUTS: ' File ' }).stdout).toBe('');
        expect(logs(/^\d/)).toHaveLength(1);
        expect(run(`log.Info('b')`, { LOG_OUTPUTS: 'none' }).stdout).toBe('');
        expect(logs(/^\d/)).toHaveLength(1);
    });

    const REMOTE = (send: string) => `log.addOutput({ name: 'remote', send: ${send} });`;

    it('할 일이 끝난 프로세스는 모아 둔 로그를 보내고 끝난다', () => {
        const { stdout, stderr } = run(
            `log.Info('early');
             ${REMOTE(`async (all) => { await new Promise((r) => setTimeout(r, 50)); all.forEach((e) => process.stdout.write('sent ' + e.line + '\\n')); }`)}
             log.Error('late', { password: 'p' });`,
            { LOG_OUTPUTS: 'remote', NODE_ENV: 'development' },
        );
        const sent = json(stdout.replace(/^sent /gm, ''));
        expect(sent.map((line) => line.message)).toEqual(['early', 'late']);
        expect(sent[1]).toMatchObject({ level: 'ERROR', password: '[REDACTED]' });
        expect(stderr).toBe('');
    });

    it('보내지 못하고 끝나면 콘솔을 쓰지 않을 때 stderr 에 남긴다', () => {
        const source = `${REMOTE('() => new Promise(() => {})')}
            process.on('exit', () => log.Warn('in exit')); log.Error('fatal'); process.exit(1);`;
        const only = run(source, { LOG_OUTPUTS: 'remote' });
        expect(json(only.stderr).map((line) => line.message)).toEqual(['fatal', 'in exit']);

        const both = run(source, { LOG_OUTPUTS: 'console,remote' });
        expect(json(both.stdout).map((line) => line.message)).toEqual(['fatal', 'in exit']);
        expect(both.stderr).toMatch(/^\[logger\].*remote/);
        expect(both.stderr).not.toContain('fatal');
    });

    it('LOG_OUTPUTS 를 정하지 않고 출력을 더해도 콘솔과 파일에 그대로 쓴다', () => {
        const { stdout } = run(`${REMOTE('async () => {}')} log.Info('a');`);
        expect(json(stdout)).toHaveLength(1);
        expect(logs(/^\d/)).toHaveLength(1);
    });

    it('LOG_OUTPUTS=file 인데 폴더를 만들 수 없으면 콘솔에 쓴다', () => {
        const blocked = path.join(dir, 'file');
        fs.writeFileSync(blocked, '');
        const { stdout } = run(`log.Info('a')`, { LOG_OUTPUTS: 'file', LOG_DIR: blocked });
        expect(json(stdout)).toHaveLength(1);
    });

    it('연결되지 않은 출력만 고른 프로세스의 로그는 콘솔에 남는다', () => {
        const { stdout, stderr } = run(`log.Info('job')`, { LOG_OUTPUTS: 'cloudwatch' });
        expect(json(stdout).map((line) => line.message)).toEqual(['job']);
        expect(stderr).toContain("'cloudwatch'");
    });

    it('연결을 기다리는 동안 난 예외는 콘솔이 꺼져 있어도 stderr 에 남는다', () => {
        const { stderr } = run(`setTimeout(() => { throw new Error('boom'); }, 1);`, {
            LOG_OUTPUTS: 'remote',
            LOG_LEVEL: 'silent',
        });
        expect(stderr).toContain('uncaughtException: boom');
    });

    it('다른 출력이 받지 않는 레벨의 로그는 개수가 아니라 내용을 남긴다', () => {
        const { stderr } = run(
            `${REMOTE('() => new Promise(() => {})')} log.Info('detail'); log.Error('both'); process.exit(0);`,
            { LOG_OUTPUTS: 'console,remote', LOG_LEVEL: 'Error' },
        );
        const lines = stderr.trim().split(/\r?\n/);
        expect(lines.filter((line) => line.startsWith('{'))).toEqual([
            expect.stringContaining('"detail"'),
        ]);
        expect(lines.filter((line) => line.startsWith('[logger]'))).toEqual([
            expect.stringContaining('1 log line'),
        ]);
    });

    it.each(['file', 'remote'])('beforeExit 에서 로그를 남겨도 프로세스가 끝난다: %s', (output) => {
        const { status, stdout } = run(
            `let rounds = 0;
             process.on('beforeExit', () => { log.Info('round ' + ++rounds); if (rounds > 50) process.exit(9); });
             ${REMOTE(`async (all) => { await new Promise((r) => setTimeout(r, 20)); all.forEach((e) => process.stdout.write(e.line + '\\n')); }`)}`,
            { LOG_OUTPUTS: output },
        );
        expect(status).toBe(0);
        if (output === 'remote') expect(json(stdout)[0].message).toBe('round 1');
        else expect(logs(/^\d/)[0].message).toBe('round 1');
    });
});
