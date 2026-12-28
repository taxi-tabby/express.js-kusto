import * as path from 'node:path';

/**
 * 재시작 수명, 라우트 등록 순서, 뷰 경로, /healthz 의 실시간 확인.
 * prismaManager 가짜는 진짜처럼 disconnectAll() 뒤에 "초기화 안 됨" 이 된다.
 */
const OLD_ENV = process.env;
let core: any;
let prisma: any;
let dbAlive: boolean;

beforeEach(() => {
    jest.resetModules();
    process.env = { ...OLD_ENV, NODE_ENV: 'test', AUTO_DOCS: 'false', ENABLE_SCHEMA_API: 'false' };
    dbAlive = true;
});

afterEach(async () => {
    core?.server?.closeAllConnections();
    await core?.stop();
    core = undefined;
    process.env = OLD_ENV;
    jest.resetModules();
});

async function boot(
    routes: (app: any) => void = () => {},
    config: Record<string, unknown> = {},
): Promise<void> {
    let initialized = false;
    let connected = false;
    const check = async () => {
        connected = initialized && dbAlive;
        return { overall: connected ? 'healthy' : 'unhealthy', databases: [] };
    };
    prisma = {
        initialize: jest.fn(async () => {
            initialized = true;
            connected = dbAlive;
        }),
        disconnectAll: jest.fn(async () => {
            initialized = false;
            connected = false;
        }),
        getCachedHealth: jest.fn(check),
        getStatus: () => ({
            initialized,
            connectedDatabases: connected ? 1 : 0,
            totalDatabases: 1,
            databases: [{ name: 'default', connected, generated: true }],
        }),
    };
    jest.doMock('@lib/data/database/prismaManager', () => ({ prismaManager: prisma }));
    jest.doMock('@lib/data/database/repositoryManager', () => ({
        repositoryManager: {
            initialize: async () => {},
            getStatus: () => ({ initialized: true, repositoryCount: 0, repositories: [] }),
        },
    }));
    jest.doMock('@lib/data/di/dependencyInjector', () => ({
        DependencyInjector: { getInstance: () => ({ initialize: async () => {} }) },
    }));
    jest.doMock('@lib/http/routing/loadRoutes_V6_Clean', () => ({
        __esModule: true,
        default: async (app: any) => routes(app),
    }));
    const { Core } = require('@core/bootstrap/Core');
    core = Core.getInstance();
    await core.initialize({
        port: 0,
        host: '127.0.0.1',
        viewsPath: './src/app/views',
        ...config,
    });
}

const get = (url: string) => require('supertest')(core.app).get(url);

describe('Core 재시작', () => {
    it('restart() 뒤에 DB 가 다시 연결된다', async () => {
        await boot();
        await core.start();

        await core.restart();

        expect(prisma.initialize).toHaveBeenCalledTimes(2);
        expect((await get('/healthz')).status).toBe(200);
    });

    it('drain() 이 풀리자마자 start() 하면 닫힌 서버가 아니라 새 서버를 준다', async () => {
        await boot();
        const first = await core.start();

        await core.drain(10_000);
        const second = await core.start();

        expect(second).not.toBe(first);
        expect(second.listening).toBe(true);
    });

    it('이전 서버의 끝나지 않은 응답은 새 서버의 drain 을 붙잡지 않는다', async () => {
        await boot();
        const oldServer = await core.start();
        // close 가 끝내 오지 않는 응답(소켓에 붙지 못한 파이프라인 요청)을 하나 센다.
        const countRequest = oldServer.listeners('request')[0];
        countRequest({}, { headersSent: true, once: () => undefined });
        await core.drain(0);
        await core.start();

        const startedAt = Date.now();
        expect(await core.drain(5_000)).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(2_000);
    });
});

describe('/healthz 는 부팅 뒤의 DB 상태도 반영한다', () => {
    it('DB 가 죽으면 503, 돌아오면 200', async () => {
        await boot();
        expect((await get('/healthz')).status).toBe(200);

        dbAlive = false;
        expect((await get('/healthz')).status).toBe(503);

        dbAlive = true;
        expect((await get('/healthz')).status).toBe(200);
    });
});

describe('라우트보다 먼저 등록되는 개발용 엔드포인트', () => {
    const notFoundRoute = (app: any) =>
        app.use((_req: any, res: any) => res.status(404).send('app 404'));

    it('앱의 NOTFOUND 라우트가 있어도 /api/schema 에 닿는다', async () => {
        process.env.NODE_ENV = 'development';
        process.env.ENABLE_SCHEMA_API = 'true';

        await boot(notFoundRoute);

        expect((await get('/api/schema/meta/health')).text).not.toBe('app 404');
    });

    it.each(['test', 'staging', 'production'])(
        'NODE_ENV=%s 이면 /docs 를 열지 않는다',
        async (env) => {
            process.env.NODE_ENV = env;
            process.env.AUTO_DOCS = 'true';

            await boot(notFoundRoute);

            expect((await get('/docs/openapi.json')).text).toBe('app 404');
        },
    );
});

describe('public 폴더의 정적 파일', () => {
    const cacheControl = async () => {
        const res = await get('/robots.txt');
        expect(res.status).toBe(200);
        return res.headers['cache-control'];
    };

    it.each([{}, { publicOptions: undefined }])(
        '옵션이 없으면 캐시하지 않게 한다 (%j)',
        async (config) => {
            await boot(undefined, config);

            expect(await cacheControl()).toBe('public, max-age=0');
        },
    );

    it('publicOptions 를 express.static 에 넘긴다', async () => {
        await boot(undefined, { publicOptions: { maxAge: '1y', immutable: true } });

        expect(await cacheControl()).toBe('public, max-age=31536000, immutable');
    });

    it('setHeaders 로 파일마다 정한 값이 maxAge 보다 우선한다', async () => {
        const setHeaders = jest.fn((res: any) => res.setHeader('Cache-Control', 'no-cache'));
        await boot(undefined, { publicOptions: { maxAge: '1y', setHeaders } });

        expect(await cacheControl()).toBe('no-cache');
        expect(setHeaders.mock.calls[0]).toContain(path.resolve('public/robots.txt'));
    });
});

describe('뷰 경로', () => {
    it('소스 트리에서는 설정한 경로만 쓴다', async () => {
        await boot();

        expect(core.app.get('views')).toBe('./src/app/views');
    });

    it('번들에서는 번들 옆 views 를 먼저 찾고 설정한 경로로 넘어간다', async () => {
        process.env.WEBPACK_BUILD = 'true';
        // 번들에서는 빌드가 만든 확장 목록을 읽는다 — 이 시험에는 그 파일이 없다.
        jest.doMock('@lib/extensions/loadExtensions', () => ({
            __esModule: true,
            default: () => [],
        }));

        await boot();

        expect(core.app.get('views')).toEqual([
            path.resolve(__dirname, '../../../src/core/bootstrap/views'),
            './src/app/views',
        ]);
    });
});

describe('모니터의 라우트 수', () => {
    it('폴더마다 중첩된 라우터 안의 라우트까지 센다', async () => {
        let routesBeforeApp = 0;
        await boot((app) => {
            routesBeforeApp = core.countRoutes();
            const { Router } = require('express');
            const ok = (_req: any, res: any) => res.end();
            const posts = Router().get('/', ok).post('/', ok);
            const users = Router().get('/:id', ok).use('/posts', posts);
            app.get('/top', ok);
            app.use('/users', users);
        });

        expect(core.countRoutes() - routesBeforeApp).toBe(4);
    });
});

describe('EJS 엔진', () => {
    it('ejs 패키지 없이 화면을 그린다', async () => {
        jest.doMock(
            'ejs',
            () => {
                throw new Error('npm ejs must not be loaded');
            },
            { virtual: true },
        );
        await boot((app) => app.get('/view', (_req: any, res: any) => res.render('index', {})));

        const res = await get('/view');

        expect(res.status).toBe(200);
        expect(res.text).toContain('<!DOCTYPE html>');
    });

    it('확장의 onInit 이 등록한 엔진을 덮어쓰지 않는다', async () => {
        jest.doMock('@lib/extensions/loadExtensions', () => ({
            __esModule: true,
            default: () => {
                const { extensionRegistry } = require('@lib/extensions/extensionRegistry');
                const extension = {
                    name: 'custom-ejs',
                    onInit: ({ app }: any) =>
                        app.engine('ejs', (_file: string, _data: object, cb: any) =>
                            cb(null, 'custom engine'),
                        ),
                };
                extensionRegistry.register(extension);
                return [extension];
            },
        }));
        await boot((app) => app.get('/view', (_req: any, res: any) => res.render('index', {})));

        expect((await get('/view')).text).toBe('custom engine');
    });
});
