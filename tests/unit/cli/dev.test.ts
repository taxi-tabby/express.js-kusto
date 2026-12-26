import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { isSource, watchSources } from '@core/cli/dev/sourceWatcher';
import { Supervisor } from '@core/cli/dev/supervisor';

const SOURCE_EXTENSIONS = ['ts', 'js', 'json', 'env', 'prisma'];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string, ms = 15000): Promise<void> {
    for (const deadline = Date.now() + ms; !condition(); await sleep(20)) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    }
}

let root: string;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-dev-'));
});
afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('isSource', () => {
    it.each([
        ['src/index.ts', true],
        ['src/app/routes/route.ts', true],
        ['src/app/db/default/schema.prisma', true],
        ['src/app/db/default/seed.ts', true],
        ['src/app/client/api.ts', true],
        ['src/app/db/default/client/index.js', false],
        ['src/app/routes/route.test.ts', false],
        ['src/app/routes/route.spec.ts', false],
        ['src/app/node_modules/x/index.js', false],
        ['src/app/views/index.ejs', false],
        ['src/app/routes', false],
    ])('%s -> %s', (file, expected) => {
        expect(isSource(file, SOURCE_EXTENSIONS)).toBe(expected);
    });
});

describe('watchSources', () => {
    let seen: string[];
    let close: () => void;
    const file = (name: string) => path.join(root, name);
    const write = (name: string, text = String(Math.random())) => {
        fs.mkdirSync(path.dirname(file(name)), { recursive: true });
        fs.writeFileSync(file(name), text);
    };
    /** vim 이나 `sed -i` 처럼 새 파일로 바꿔치기한다. */
    const replace = (name: string) => {
        write(`${name}.tmp`);
        fs.renameSync(file(`${name}.tmp`), file(name));
    };
    const expectChange = async (action: () => void, name: string) => {
        await sleep(150);
        seen.length = 0;
        action();
        await until(() => seen.includes(name), `${name}; seen ${JSON.stringify(seen)}`, 5000);
    };

    beforeEach(async () => {
        write('src/app/routes/route.ts');
        write('src/app/moved/a.ts');
        write('src/app/db/default/client/index.js');
        write('.env');
        seen = [];
        close = watchSources(root, SOURCE_EXTENSIONS, (name) => seen.push(name));
    });
    afterEach(() => close());

    it('같은 파일을 여러 번 바꿔치기해도 매번 알린다', async () => {
        for (let i = 0; i < 3; i++) {
            await expectChange(() => replace('src/app/routes/route.ts'), 'src/app/routes/route.ts');
        }
        await expectChange(() => write('src/app/routes/route.ts'), 'src/app/routes/route.ts');
    });

    it('새 폴더와 지웠다 다시 만든 폴더의 파일을 알린다', async () => {
        const name = 'src/app/routes/users/[id]/route.ts';
        await expectChange(() => write(name), name);
        await expectChange(() => write(name), name);
        await expectChange(() => fs.rmSync(file(name)), name);
        fs.rmSync(file('src/app/routes/users'), { recursive: true });
        await expectChange(() => write(name), name);
        await expectChange(() => write(name), name);
    });

    it('소스가 든 폴더를 옮기면 알린다', async () => {
        await expectChange(
            () => fs.renameSync(file('src/app/moved'), file('elsewhere')),
            'src/app/moved',
        );
        await expectChange(
            () => fs.renameSync(file('elsewhere'), file('src/app/back')),
            'src/app/back/a.ts',
        );
    });

    it('.env 파일을 알린다', async () => {
        await expectChange(() => write('.env'), '.env');
        await expectChange(() => write('.env.dev'), '.env.dev');
    });

    it('생성된 파일, 테스트, 감시 대상이 아닌 확장자는 알리지 않는다', async () => {
        await sleep(300);
        seen.length = 0;
        write('src/app/db/default/client/index.js');
        write('src/app/db/default/client/runtime/library.js');
        write('src/app/routes/route.test.ts');
        write('src/app/views/index.ejs');
        write('.kusto/generated/index.ts');
        write('package.json');
        await sleep(700);
        expect(seen).toEqual([]);
    });
});

describe('Supervisor', () => {
    let supervisor: Supervisor;
    const log = () => {
        const name = path.join(root, 'log');
        return fs.existsSync(name) ? fs.readFileSync(name, 'utf8').split('\n').filter(Boolean) : [];
    };
    const script = (name: string, text: string) => {
        const target = path.join(root, name);
        fs.writeFileSync(
            target,
            `const log = (text) => require('fs').appendFileSync(${JSON.stringify(path.join(root, 'log'))}, text + '\\n');\n${text}`,
        );
        return target;
    };
    const isRunning = (pid: number) => {
        try {
            process.kill(pid, 0);
            return true;
        } catch {
            return false;
        }
    };
    const start = (...steps: string[]) => {
        supervisor = new Supervisor(
            steps.map((step) => [step]),
            { cwd: root, env: { ...process.env, PROBE: 'yes' }, report: () => {} },
        );
        return supervisor.restart();
    };
    afterEach(() => supervisor.stop('SIGTERM'));

    it('단계를 차례로 실행하고, 실패하면 멈췄다가 다시 시작하면 처음부터 실행한다', async () => {
        const first = script('first.js', "log('first ' + process.env.PROBE); process.exit(1);");
        const second = script('second.js', "log('second'); setInterval(() => {}, 1000);");
        await start(first, second);
        await until(() => log().length === 1, 'first run');
        await sleep(300);
        expect(log()).toEqual(['first yes']);

        script('first.js', "log('fixed');");
        await supervisor.restart();
        await until(() => log().includes('second'), 'second step');
        expect(log()).toEqual(['first yes', 'fixed', 'second']);
    });

    it('다시 시작하기 전에 손자 프로세스까지 끝내 포트를 돌려받는다', async () => {
        const port = await new Promise<number>((resolve) => {
            const server = net.createServer().listen(0, '127.0.0.1', () => {
                const { port: free } = server.address() as net.AddressInfo;
                server.close(() => resolve(free));
            });
        });
        const server = script(
            'server.js',
            `if (process.argv[2]) {
                require('net').createServer().on('error', (e) => log(e.code))
                    .listen(${port}, '127.0.0.1', () => log('pid ' + process.pid));
            } else {
                require('child_process').spawn(process.execPath, [__filename, 'child'], { stdio: 'inherit' });
                setInterval(() => {}, 1000);
            }`,
        );
        await start(server);
        await until(() => log().length === 1, 'first server');
        await supervisor.restart();
        await until(() => log().length === 2, 'second server');
        const [first, second] = log().map((line) => Number(/^pid (\d+)$/.exec(line)?.[1]));
        expect(second).toBeGreaterThan(0);
        expect(isRunning(first!)).toBe(false);

        await supervisor.stop('SIGTERM');
        await until(() => !isRunning(second!), 'second server to end', 3000);
    });

    it('연달아 다시 시작해도 한 벌만 돈다', async () => {
        const server = script(
            'server.js',
            "log('pid ' + process.pid); setInterval(() => {}, 1000);",
        );
        await start(server);
        await Promise.all([supervisor.restart(), supervisor.restart(), supervisor.restart()]);
        const running = () =>
            log()
                .map((line) => Number(line.slice(4)))
                .filter(isRunning);
        // 첫 서버의 기록이 남아 있을 수 있다. 마지막에 켠 서버가 뜰 때까지 기다린다.
        await until(() => running().length > 0, 'server');
        await sleep(500);
        expect(running()).toHaveLength(1);
    });

    it('멈춘 뒤에는 다시 시작하지 않는다', async () => {
        const server = script('server.js', "log('started'); setInterval(() => {}, 1000);");
        await start(server);
        await until(() => log().length === 1, 'server');
        await supervisor.stop('SIGTERM');
        await supervisor.restart();
        await sleep(300);
        expect(log()).toEqual(['started']);
    });
});
