import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** 서버는 PORT 를 .env 에서 읽으므로, 모니터도 같은 곳을 봐야 같은 서버에 붙는다. */
describe('kusto monitor 의 포트', () => {
    let root: string;
    let child: ChildProcess | undefined;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-monitor-'));
        fs.writeFileSync(path.join(root, '.env'), 'PORT=48917\n');
    });
    afterEach(async () => {
        if (child && child.exitCode === null) {
            const closed = new Promise((resolve) => child!.once('close', resolve));
            child.kill();
            await closed;
        }
        fs.rmSync(root, { recursive: true, force: true });
    });

    /** 화면에 처음 나온 폴링 주소의 포트 */
    const polledPort = (args: string[], exported?: string): Promise<string> => {
        const env: NodeJS.ProcessEnv = { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true' };
        env.TS_NODE_PROJECT = path.resolve('tsconfig.json');
        delete env.PORT;
        if (exported) env.PORT = exported;
        const running = spawn(
            process.execPath,
            [path.resolve('bin/kusto.js'), 'monitor', '--interval', '200', ...args],
            { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        child = running;
        return new Promise((resolve, reject) => {
            let output = '';
            const onData = (chunk: Buffer): void => {
                output += chunk.toString();
                const port = /http:\/\/localhost:(\d+)/.exec(output)?.[1];
                if (port) resolve(port);
            };
            running.stdout.on('data', onData);
            running.stderr.on('data', onData);
            running.once('close', () => reject(new Error(`monitor exited early: ${output}`)));
        });
    };

    it('.env 의 PORT 를 쓴다', async () => {
        expect(await polledPort([])).toBe('48917');
    }, 60_000);

    it('셸이 준 PORT 가 .env 보다 앞선다', async () => {
        expect(await polledPort([], '48918')).toBe('48918');
    }, 60_000);

    it('--port 가 가장 앞선다', async () => {
        expect(await polledPort(['--port', '48919'], '48918')).toBe('48919');
    }, 60_000);
});
