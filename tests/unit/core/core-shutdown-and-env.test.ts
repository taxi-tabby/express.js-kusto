import * as http from 'node:http';

/**
 * Core 의 환경 해석과 종료 순서:
 *  - drain() 뒤 stop() 도 Prisma 를 끊는다(drain 이 `_server` 를 비워도 건너뛰지 않는다).
 *  - KEEP_ALIVE_TIMEOUT_MS / HEADERS_TIMEOUT_MS 는 0 이상 정수만 받고, 그 밖은 기본값.
 *  - /healthz 의 prisma 상세는 NODE_ENV=development 에서만(실패 시 닫힘 — staging 도 가린다).
 *  - TRUST_PROXY 미설정인데 trust proxy 가 켜지면 부팅 시 Warn 한 번.
 */

const disconnectAll = jest.fn(async () => {});

function mockManagers(prismaThrows = false): void {
    jest.doMock('@lib/http/routing/loadRoutes_V6_Clean', () => ({
        __esModule: true,
        default: jest.fn(async () => {}),
    }));
    jest.doMock('@lib/data/database/prismaManager', () => ({
        __esModule: true,
        prismaManager: {
            initialize: jest.fn(async () => {
                if (prismaThrows) throw new Error('db down at db-1:5432');
            }),
            disconnectAll,
            getCachedHealth: jest.fn(async () => undefined),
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

const OLD_ENV = process.env;
beforeEach(() => {
    jest.resetModules();
    disconnectAll.mockClear();
    process.env = { ...OLD_ENV, NODE_ENV: 'test', AUTO_DOCS: 'false', ENABLE_SCHEMA_API: 'false' };
});
afterEach(() => {
    process.env = OLD_ENV;
    jest.resetModules();
});

function loadCore(prismaThrows = false): any {
    mockManagers(prismaThrows);
    const { Core } = require('@core/bootstrap/Core');
    return Core.getInstance();
}

describe('Core.stop — drain 뒤에도 Prisma 를 끊는다', () => {
    it('drain() → stop() 이면 disconnectAll 이 불린다', async () => {
        const core = loadCore();
        await core.initialize({ routesPath: './src/app/routes', port: 0, host: '127.0.0.1' });
        await core.start();
        expect(await core.drain(50)).toBe(true);
        expect(core.isRunning).toBe(false);
        await core.stop();
        expect(disconnectAll).toHaveBeenCalledTimes(1);
    });

    it('서버 없이 stop() 해도 disconnectAll 은 불린다', async () => {
        const core = loadCore();
        await core.stop();
        expect(disconnectAll).toHaveBeenCalledTimes(1);
    });
});

describe('로그 출력', () => {
    it('확장의 onInit 이 끝나면 더 연결될 출력이 없음을 알리고, Application.stop() 은 남은 로그를 보낸다', async () => {
        const core = loadCore();
        const { log } = require('@ext/winston');
        const { extensionRegistry } = require('@lib/extensions/extensionRegistry');
        const order: string[] = [];
        jest.spyOn(log, 'outputsReady').mockImplementation(() => void order.push('ready'));
        jest.spyOn(extensionRegistry, 'runInit').mockImplementation(async () => {
            order.push('init');
        });
        const sent: string[] = [];
        await core.initialize({ routesPath: './src/app/routes', port: 0, host: '127.0.0.1' });
        expect(order).toEqual(['init', 'ready']);

        log.addOutput({
            name: 'remote',
            level: 'Debug',
            send: async (entries: { line: string }[]) => {
                sent.push(...entries.map(({ line }) => JSON.parse(line).message));
            },
        });
        await core.start();
        const { Application } = require('@core/bootstrap/Application');
        await new Application({ port: 0 }).stop();
        expect(sent).toContain('Server stopped gracefully');
        expect(sent.at(-1)).toBe('Application stopped successfully');
    });
});

describe('resolveServerTimeouts — KEEP_ALIVE_TIMEOUT_MS / HEADERS_TIMEOUT_MS', () => {
    function resolve(keepAlive: string | undefined, headers: string | undefined) {
        if (keepAlive === undefined) delete process.env.KEEP_ALIVE_TIMEOUT_MS;
        else process.env.KEEP_ALIVE_TIMEOUT_MS = keepAlive;
        if (headers === undefined) delete process.env.HEADERS_TIMEOUT_MS;
        else process.env.HEADERS_TIMEOUT_MS = headers;
        mockManagers();
        return require('@core/bootstrap/Core').resolveServerTimeouts();
    }

    it.each([
        [undefined, undefined, 65_000, 70_000],
        ['', '', 65_000, 70_000],
        ['abc', 'xyz', 65_000, 70_000],
        ['-5', '1.5', 65_000, 70_000],
        ['30000', undefined, 30_000, 35_000],
        ['30000', '40000', 30_000, 40_000],
        ['0', '0', 0, 0],
        ['0', undefined, 0, 70_000],
    ])('KEEP_ALIVE=%p HEADERS=%p → %p / %p', (k, h, ek, eh) => {
        expect(resolve(k, h)).toEqual({ keepAliveTimeout: ek, headersTimeout: eh });
    });

    it('start() 가 해석값을 서버에 적용한다', async () => {
        process.env.KEEP_ALIVE_TIMEOUT_MS = '';
        process.env.HEADERS_TIMEOUT_MS = 'junk';
        const core = loadCore();
        await core.initialize({ routesPath: './src/app/routes', port: 0, host: '127.0.0.1' });
        const server: http.Server = await core.start();
        try {
            expect(server.keepAliveTimeout).toBe(65_000);
            expect(server.headersTimeout).toBe(70_000);
        } finally {
            server.closeAllConnections();
            await new Promise<void>((r) => server.close(() => r()));
        }
    });
});

describe('/healthz — prisma 상세는 development 에서만', () => {
    it('NODE_ENV=staging 이면 상태 둘뿐', async () => {
        const core = loadCore(true);
        await core.initialize({ routesPath: './src/app/routes' });
        process.env.NODE_ENV = 'staging';
        const request = require('supertest');
        const res = await request(core.app).get('/healthz');
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ status: 'degraded', ready: false });
        expect(res.text).not.toMatch(/db-1|5432|prisma/i);
    });

    it('대조군: development 에서는 prisma 상세가 있다', async () => {
        const core = loadCore(true);
        await core.initialize({ routesPath: './src/app/routes' });
        process.env.NODE_ENV = 'development';
        const request = require('supertest');
        const res = await request(core.app).get('/healthz');
        expect(res.body.prisma).toBeDefined();
    });
});

describe('TRUST_PROXY 미설정 경고', () => {
    function bootWarns(env: string | undefined, trustProxy: boolean | undefined) {
        if (env === undefined) delete process.env.TRUST_PROXY;
        else process.env.TRUST_PROXY = env;
        const core = loadCore();
        const { log } = require('@ext/winston');
        const warn = jest.spyOn(log, 'Warn').mockImplementation(() => undefined as any);
        return core
            .initialize({
                routesPath: './src/app/routes',
                ...(trustProxy === undefined ? {} : { trustProxy }),
            })
            .then(() =>
                warn.mock.calls.filter((c: any[]) =>
                    String(c[0]).includes('TRUST_PROXY is not set'),
                ),
            );
    }

    it('미설정 + trust proxy 켜짐(진입점 기본) → Warn 한 번', async () => {
        const calls = await bootWarns(undefined, true);
        expect(calls).toHaveLength(1);
        expect(String(calls[0]![0])).toMatch(/TRUST_PROXY=true .*TRUST_PROXY=false/);
    });

    it('빈 문자열도 미설정으로 본다', async () => {
        expect(await bootWarns('', true)).toHaveLength(1);
    });

    it('TRUST_PROXY=true 로 명시하면 경고 없음', async () => {
        expect(await bootWarns('true', true)).toHaveLength(0);
    });

    it('미설정이어도 trust proxy 가 꺼져 있으면(Core 기본) 경고 없음', async () => {
        expect(await bootWarns(undefined, undefined)).toHaveLength(0);
    });
});
