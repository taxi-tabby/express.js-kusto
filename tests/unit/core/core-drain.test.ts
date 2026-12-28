import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * 종료 드레인 — `Core.drain()` 의 계약을 **실제로 listen 하는 서버**로 잰다.
 *
 * SIGTERM 핸들러가 버퍼를 밀고 곧바로 `exit(0)` 하면 진행 중 응답을
 * 기다리는 코드가 없어서, 배포 순간 열려 있던 스트림은 잘렸고 그 `close` 리스너(후처리)가
 * 돌 기회가 없었다. `drain()` 이 그 기다림이고, 이 스위트가 지키는 계약은 넷이다:
 *
 *   1. 진행 중 응답이 끝날 때까지 풀리지 않는다 — 그리고 풀리는 시점에는 그 응답의 `close`
 *      리스너가 **이미 돌았다**(호출자는 풀린 뒤에 후처리 결과를 밀어 낸다).
 *   2. 유예가 지나면 남은 연결을 끊고 `false` — 끊긴 응답의 `close` 도 풀리기 **전에** 돈다.
 *      `server.close()` 콜백을 신호로 쓰면 여기서 깨진다: 강제로 끊으면 그 콜백이 응답의
 *      `close` 보다 먼저 온다(Node 실측 — `Core.drain()` 주석).
 *   3. 드레인 중 기존 keep-alive 연결로 온 요청은 `Connection: close` 를 받는다 — 풀링하는
 *      프록시 앞에서 드레인이 수렴하는 장치다.
 *   4. 응답이 다 끝나면 남은 keep-alive 연결을 닫아 서버가 실제로 닫힌다(65초를 기다리지 않는다).
 */

type Hold = { res: http.ServerResponse; closed: boolean; finishedAtClose: boolean | null };

/**
 * Core 가 끌어오는 매니저들을 가짜로 바꾼다. **Core 를 require 하기 전에 반드시 부른다** —
 * 진짜 `prismaManager` 는 생성자에서 작업 디렉터리의 `.env` 를 읽는다.
 */
function mockManagers(): void {
    jest.doMock('@lib/data/database/prismaManager', () => ({
        __esModule: true,
        prismaManager: {
            initialize: jest.fn(async () => {}),
            disconnectAll: jest.fn(async () => {}),
            getStatus: jest.fn(() => ({
                initialized: true,
                connectedDatabases: 1,
                totalDatabases: 1,
                databases: [{ name: 'default', connected: true, generated: true }],
            })),
            isConnected: jest.fn(() => true),
        },
    }));
    jest.doMock('@lib/data/database/repositoryManager', () => ({
        __esModule: true,
        repositoryManager: {
            initialize: jest.fn(async () => {}),
            getStatus: jest.fn(() => ({ initialized: true, repositoryCount: 0, repositories: [] })),
        },
    }));
    jest.doMock('@lib/data/di/dependencyInjector', () => ({
        __esModule: true,
        DependencyInjector: { getInstance: () => ({ initialize: jest.fn(async () => {}) }) },
    }));
}

describe('Core.drain — 종료 드레인', () => {
    const OLD_ENV = process.env;
    let holds: Record<string, Hold>;
    let entered: Record<string, () => void>;
    let core: any;
    const agents: http.Agent[] = [];

    beforeEach(() => {
        jest.resetModules();
        process.env = {
            ...OLD_ENV,
            NODE_ENV: 'test',
            AUTO_DOCS: 'false',
            ENABLE_SCHEMA_API: 'false',
        };
        holds = {};
        entered = {};
    });

    afterEach(async () => {
        agents.splice(0).forEach((a) => a.destroy());
        const server: http.Server | undefined = core?.server;
        if (server) {
            server.closeAllConnections();
            await new Promise<void>((r) => server.close(() => r()));
        }
        core = undefined;
        process.env = OLD_ENV;
        jest.resetModules();
    });

    async function bootCore(): Promise<number> {
        jest.doMock('@lib/http/routing/loadRoutes_V6_Clean', () => ({
            __esModule: true,
            default: jest.fn(async (app: any) => {
                // 응답을 붙잡아 두는 라우트. 시험이 `release(id)` 를 부를 때까지 끝나지 않는다.
                app.get('/hold', (req: any, res: http.ServerResponse) => {
                    const id = String(req.query.id ?? 'x');
                    const hold: Hold = { res, closed: false, finishedAtClose: null };
                    holds[id] = hold;
                    res.on('close', () => {
                        hold.closed = true;
                        hold.finishedAtClose = res.writableFinished;
                    });
                    res.writeHead(200, { 'content-type': 'text/plain' });
                    res.write('a');
                    entered[id]?.();
                });
                app.get('/fast', (_req: any, res: http.ServerResponse) => {
                    res.end('ok');
                });
            }),
        }));
        mockManagers();

        const { Core } = require('@core/bootstrap/Core');
        core = Core.getInstance();
        await core.initialize({ routesPath: './src/app/routes', port: 0, host: '127.0.0.1' });
        const server: http.Server = await core.start();
        return (server.address() as AddressInfo).port;
    }

    function waitEntered(id: string): Promise<void> {
        return new Promise((r) => {
            if (holds[id]) r();
            else entered[id] = r;
        });
    }

    function get(port: number, path: string, agent: http.Agent) {
        return new Promise<{ status?: number; connection?: string; body: string }>(
            (resolve, reject) => {
                const req = http.get({ host: '127.0.0.1', port, path, agent }, (res) => {
                    let body = '';
                    res.setEncoding('utf8');
                    res.on('data', (c) => (body += c));
                    res.on('end', () =>
                        resolve({
                            status: res.statusCode,
                            connection: res.headers.connection,
                            body,
                        }),
                    );
                    res.on('error', reject);
                });
                req.on('error', reject);
            },
        );
    }

    function keepAliveAgent(): http.Agent {
        const a = new http.Agent({ keepAlive: true, maxSockets: 1 });
        agents.push(a);
        return a;
    }

    const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

    it('shutdown 은 요청과 확장의 일을 함께 기다린 뒤에만 DB 를 끊는다', async () => {
        const port = await bootCore();
        const { extensionRegistry } = require('@lib/extensions/extensionRegistry');
        const { prismaManager } = require('@lib/data/database/prismaManager');
        const events: string[] = [];
        prismaManager.disconnectAll.mockImplementation(async () => events.push('db'));
        let finishJob!: () => void;
        extensionRegistry.register({
            name: 'jobs',
            async onShutdown({ drained, graceMs }: any) {
                events.push(`hook ${graceMs} listening=${core.server.listening}`);
                void drained.then((all: boolean) => events.push(`drained ${all}`));
                await new Promise<void>((resolve) => (finishJob = resolve));
                events.push('job');
            },
        });
        await extensionRegistry.runInit({});
        const client = get(port, '/hold?id=s', keepAliveAgent());
        await waitEntered('s');

        const done = core.shutdown(10_000);
        expect(core.shutdown()).toBe(done);
        await tick(50);
        expect(events).toEqual(['hook 10000 listening=false']);

        holds.s.res.end('b');
        expect((await client).body).toBe('ab');
        await tick(50);
        expect(events).toEqual(['hook 10000 listening=false', 'drained true']);

        finishJob();
        await done;
        expect(events.slice(2)).toEqual(['job', 'db']);
    });

    it('shutdown 은 끊기지 않는 DB 를 끝없이 기다리지 않는다', async () => {
        await bootCore();
        const { prismaManager } = require('@lib/data/database/prismaManager');
        prismaManager.disconnectAll.mockImplementation(() => new Promise(() => undefined));
        const startedAt = Date.now();
        await core.shutdown(50);
        expect(Date.now() - startedAt).toBeLessThan(4500);
    });

    it('부팅 중에 shutdown 을 부르면 서버를 켜지 않는다', async () => {
        mockManagers();
        let finishRoutes!: () => void;
        const loading = new Promise<void>((entered) => {
            jest.doMock('@lib/http/routing/loadRoutes_V6_Clean', () => ({
                __esModule: true,
                default: () => {
                    entered();
                    return new Promise<void>((resolve) => (finishRoutes = resolve));
                },
            }));
        });
        const { Application } = require('@core/bootstrap/Application');
        const app = new Application({ port: 0, host: '127.0.0.1' });
        core = require('@core/bootstrap/Core').Core.getInstance();
        const started = app.start();
        await loading;
        await app.shutdown(50);
        finishRoutes();
        await expect(started).rejects.toThrow('Shut down');
        expect(core.server).toBeUndefined();
        // 끝난 뒤에 다시 켜는 것은 막지 않는다.
        expect((await app.start()).listening).toBe(true);
    });

    it('진행 중 응답이 끝날 때까지 풀리지 않고, 풀릴 때는 그 응답의 close 리스너가 이미 돌았다', async () => {
        const port = await bootCore();
        const server: http.Server = core.server;
        const client = get(port, '/hold?id=a', keepAliveAgent());
        await waitEntered('a');

        let closedAtResolve: boolean | null = null;
        let resolvedWith: boolean | null = null;
        const drained = core.drain(10_000).then((v: boolean) => {
            closedAtResolve = holds.a.closed;
            resolvedWith = v;
        });

        // 새 연결은 받지 않는다 — 리슨 소켓이 닫혔다.
        expect(server.listening).toBe(false);
        await tick(100);
        expect(resolvedWith).toBeNull();

        holds.a.res.end('b');
        await drained;
        expect(resolvedWith).toBe(true);
        expect(closedAtResolve).toBe(true);
        expect(holds.a.finishedAtClose).toBe(true);
        expect((await client).body).toBe('ab');

        // keep-alive 로 남은 연결을 닫았으므로 서버가 실제로 닫힌다 — keepAliveTimeout(65초)을
        // 기다리지 않는다.
        for (let i = 0; i < 40 && core.isRunning; i += 1) await tick(25);
        expect(core.isRunning).toBe(false);
    });

    it('유예가 지나면 남은 연결을 끊고 false — 끊긴 응답의 close 리스너도 풀리기 전에 돈다', async () => {
        const port = await bootCore();
        const client = get(port, '/hold?id=a', keepAliveAgent()).catch((e: Error) => e);
        await waitEntered('a');

        let closedAtResolve: boolean | null = null;
        const result = await core.drain(150).then((v: boolean) => {
            closedAtResolve = holds.a.closed;
            return v;
        });

        expect(result).toBe(false);
        expect(closedAtResolve).toBe(true);
        expect(holds.a.finishedAtClose).toBe(false);
        // 클라이언트 쪽은 끊긴 응답을 오류로 받는다(Node 내부 realm 의 Error 라 instanceof 를 쓰지 않는다).
        expect(Object.prototype.toString.call(await client)).toBe('[object Error]');
    });

    it('드레인 중 기존 keep-alive 연결로 온 요청은 Connection: close 를 받는다', async () => {
        const port = await bootCore();
        const pooled = keepAliveAgent();
        // 연결 A 에서 붙잡힌 응답, 그 뒤에 같은 연결로 줄 선 요청 하나.
        const first = get(port, '/hold?id=a', pooled);
        await waitEntered('a');
        const queued = get(port, '/fast', pooled);
        // 다른 연결 B 의 응답이 진행 중 수를 1 이상으로 붙잡아 둔다 — A 의 응답이 끝나는 순간
        // 0 이 되어 유휴 연결이 닫히면, 줄 선 요청이 그 연결과 경합한다.
        const other = get(port, '/hold?id=b', keepAliveAgent());
        await waitEntered('b');

        const drained = core.drain(10_000);
        holds.a.res.end('b');
        expect((await first).connection).toBe('keep-alive'); // 드레인 전에 머리가 나갔다
        const late = await queued;
        expect(late.body).toBe('ok');
        expect(late.connection).toBe('close');

        holds.b.res.end('b');
        await other;
        expect(await drained).toBe(true);
    });

    it('진행 중 응답이 없으면 바로 true 로 풀리고, 두 번 불러도 드레인은 하나다', async () => {
        await bootCore();
        const started = Date.now();
        const a = core.drain(10_000);
        const b = core.drain(10_000);
        expect(b).toBe(a);
        expect(await a).toBe(true);
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('keep-alive 기본값은 65초(프록시 idle 보다 길게), headersTimeout 은 그보다 5초 위다', async () => {
        delete process.env.KEEP_ALIVE_TIMEOUT_MS;
        delete process.env.HEADERS_TIMEOUT_MS;
        await bootCore();
        expect((core.server as http.Server).keepAliveTimeout).toBe(65_000);
        expect((core.server as http.Server).headersTimeout).toBe(70_000);
    });

    it('서버가 없으면 바로 true 다', async () => {
        mockManagers();
        const { Core } = require('@core/bootstrap/Core');
        expect(await Core.getInstance().drain(10)).toBe(true);
    });
});

describe('resolveShutdownDrainMs — SHUTDOWN_DRAIN_MS 해석', () => {
    const saved = process.env.SHUTDOWN_DRAIN_MS;
    let resolveShutdownDrainMs: () => number;
    beforeAll(() => {
        jest.resetModules();
        mockManagers();
        // 호출할 때마다 환경을 읽으므로 모듈은 한 번만 들인다.
        ({ resolveShutdownDrainMs } = require('@core/bootstrap/Core'));
    });
    afterAll(() => {
        if (saved === undefined) delete process.env.SHUTDOWN_DRAIN_MS;
        else process.env.SHUTDOWN_DRAIN_MS = saved;
        jest.resetModules();
    });

    it.each([
        [undefined, 25_000],
        ['', 25_000],
        ['  ', 25_000],
        ['1500', 1_500],
        ['0', 0],
        ['abc', 25_000],
        ['-1', 25_000],
        ['2.5', 25_000],
    ])('SHUTDOWN_DRAIN_MS=%p → %p', (raw, expected) => {
        if (raw === undefined) delete process.env.SHUTDOWN_DRAIN_MS;
        else process.env.SHUTDOWN_DRAIN_MS = raw;
        expect(resolveShutdownDrainMs()).toBe(expected);
    });
});
