import * as path from 'node:path';

/**
 * 라우트 모듈 실패는 **부팅 실패**다 (`BootFailure`, stage `'route'`).
 *
 * 예전 로더는 route.ts 하나가 던지면 로그만 남기고 그 파일을 건너뛰었다(해당 라우트만 조용히 404).
 * 폴더 가드 middleware.ts 가 던지면 빈 배열로 삼켜 가드 없이 라우트가 열렸다. 빌드 모드에서는 라우트 맵
 * import 가 통째로 실패해 **모든** 라우트가 사라진 채 떴다. 어느 경우든 `/healthz` 는 200 이었다.
 * Express 5 에서는 옛 경로 문법(`'/:id?'`, `'*'`, `'(re)'`)이 등록 시점에 던지므로 이 경로가 흔해진다.
 */

const FIXTURES = path.join(__dirname, '_fixtures');

function mockManagers(): void {
    jest.doMock('@lib/data/database/prismaManager', () => ({
        __esModule: true,
        prismaManager: {
            initialize: jest.fn(async () => {}),
            disconnectAll: jest.fn(async () => {}),
            getStatus: jest.fn(() => ({
                initialized: true,
                connectedDatabases: 0,
                totalDatabases: 0,
                databases: [],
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
        DependencyInjector: {
            getInstance: () => ({
                initialize: jest.fn(async () => {}),
                getInjectedModules: () => ({}),
                getInjectedMiddlewares: () => ({}),
                getInjectedMiddleware: () => undefined,
            }),
        },
    }));
}

describe('라우트 모듈 실패 → BootFailure', () => {
    const OLD_ENV = process.env;

    beforeEach(() => {
        jest.resetModules();
        process.env = {
            ...OLD_ENV,
            NODE_ENV: 'test',
            AUTO_DOCS: 'false',
            ENABLE_SCHEMA_API: 'false',
        };
        delete process.env.WEBPACK_BUILD;
        mockManagers();
    });

    afterEach(() => {
        process.env = OLD_ENV;
    });

    it('route.ts 하나가 던지면 Core 부팅이 그 파일을 이름 붙인 BootFailure 로 멈추고 listen 하지 않는다', async () => {
        const { Core } = require('@core/bootstrap/Core');
        const { BootFailure } = require('@lib/data/bootFailure');
        const core = Core.getInstance();

        const err = await core.initialize({ routesPath: path.join(FIXTURES, 'one-broken') }).then(
            () => undefined,
            (e: unknown) => e,
        );

        expect(err).toBeInstanceOf(BootFailure);
        expect(err.failures).toHaveLength(1);
        expect(err.failures[0].stage).toBe('route');
        expect(err.failures[0].name).toMatch(/legacy-path[\\/]route\.ts$/);
        expect(err.message).toMatch(/legacy-path/);

        // initialize 가 실패했으므로 start() 도 같은 실패로 끝나고 서버는 없다.
        await expect(core.start(0, '127.0.0.1')).rejects.toBeInstanceOf(BootFailure);
        expect(core.server).toBeUndefined();
        expect(core.isRunning).toBeFalsy();
    });

    it('깨진 파일이 둘이면(route.ts + 가드 middleware.ts) 둘 다 한 번에 이름 붙인다', async () => {
        const express = require('express');
        const loadRoutes = require('@lib/http/routing/loadRoutes_V6_Clean').default;
        const { BootFailure } = require('@lib/data/bootFailure');

        const err = await loadRoutes(express(), path.join(FIXTURES, 'two-broken')).then(
            () => undefined,
            (e: unknown) => e,
        );

        expect(err).toBeInstanceOf(BootFailure);
        const names = err.failures.map((f: { name: string }) => f.name.replace(/\\/g, '/'));
        expect(names).toHaveLength(2);
        expect(names.some((n: string) => n.endsWith('legacy-path/route.ts'))).toBe(true);
        expect(names.some((n: string) => n.endsWith('guarded/middleware.ts'))).toBe(true);
        expect(err.failures.every((f: { stage: string }) => f.stage === 'route')).toBe(true);
    });

    it('빌드 모드: 라우트 맵 import 가 던지면 빈 맵으로 강등하지 않고 BootFailure 로 멈춘다', async () => {
        process.env.WEBPACK_BUILD = 'true';
        // 맵은 모든 route 모듈을 정적 import 한다 — 한 모듈의 최상위 throw 가 맵 import 전체를 실패시킨다.
        const cause = new Error('Missing parameter name at index 4: /:id?');
        cause.stack = `TypeError: ${cause.message}\n    at Object.<anonymous> (/app/dist/src/app/routes/legacy/route.ts:5:8)`;
        const { loadDynamicRouteMap } = require('@lib/http/routing/loadRoutes_V6_Clean');
        const { BootFailure } = require('@lib/data/bootFailure');

        const err = await loadDynamicRouteMap(() => Promise.reject(cause)).then(
            () => undefined,
            (e: unknown) => e,
        );

        expect(err).toBeInstanceOf(BootFailure);
        expect(err.failures).toHaveLength(1);
        expect(err.failures[0].stage).toBe('route');
        expect(err.failures[0].name).toBe('src/app/routes/legacy/route.ts');
        expect(err.failures[0].error).toBe(cause);
        expect(err.message).toMatch(/Missing parameter name/);
    });

    it('빌드 모드: 라우트 맵이 등록되지 않았으면 라우트 없이 뜨지 않고 멈춘다', async () => {
        process.env.WEBPACK_BUILD = 'true';
        const { loadDynamicRouteMap } = require('@lib/http/routing/loadRoutes_V6_Clean');
        await expect(loadDynamicRouteMap()).rejects.toThrow(/no route map/);
    });

    it('빌드 모드: 맵이 정상이면 그대로 싣는다 (주입점이 정상 경로를 바꾸지 않는다)', async () => {
        process.env.WEBPACK_BUILD = 'true';
        const { loadDynamicRouteMap } = require('@lib/http/routing/loadRoutes_V6_Clean');
        await expect(
            loadDynamicRouteMap(async () => ({
                routesMap: {},
                middlewaresMap: {},
                directoryStructure: { '/': [] },
            })),
        ).resolves.toBeUndefined();
    });

    it('빌드 모드: 원인 스택이 모듈을 가리키지 않으면 맵 자체를 이름으로 쓰고 원인 메시지를 싣는다', () => {
        const { routeModuleFromStack } = require('@lib/http/routing/loadRoutes_V6_Clean');
        const e = new Error('boom');
        e.stack = 'Error: boom\n    at r (/app/dist/server.js:1:2345)';
        expect(routeModuleFromStack(e)).toBe('.kusto/generated/routes-map');
        expect(routeModuleFromStack('not an error')).toBe('.kusto/generated/routes-map');
        const w = new Error('x');
        w.stack = 'Error: x\n    at C:\\proj\\src\\app\\routes\\a\\middleware.ts:3:1';
        expect(routeModuleFromStack(w)).toBe('src/app/routes/a/middleware.ts');
    });
});
