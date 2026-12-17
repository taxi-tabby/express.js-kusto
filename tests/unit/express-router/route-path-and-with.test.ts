import express from 'express';
import multer from 'multer';
import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock } from '../../integration/_shared/test-app';

/**
 * ExpressRouter 라우트 API (0.2.9):
 *  - options.path (동사 · *_VALIDATED), *_SLUG 와의 충돌은 등록 시 throw
 *  - HEAD() 명시 등록 (미등록 시 Express 의 GET 폴백 유지)
 *  - Router({ mergeParams: true }) — 부모 마운트 파라미터가 보인다
 *  - WITH() 는 다음 라우트 등록 1건에만 붙는다 (CRUD/확장은 생성 라우트 전체), 미소비 큐는 build() 에서 throw
 *  - *_FILE multer 의 defParamCharset 'utf8' — 비 ASCII 파일명 보존
 */

/** 통과하면 x-mw-a 헤더를 남기는 테스트용 일반 Express 미들웨어. */
const mwA = (_req: any, res: any, next: any) => {
    res.setHeader('x-mw-a', '1');
    next();
};

const mockInjector = {
    getMiddleware: (name: string) => (name === 'mwA' ? mwA : undefined),
    getInjectedModules: () => ({}),
    getInjectedMiddlewares: () => ({}),
    getInjectedMiddleware: (_name: string) => undefined,
};

function mockInjectorWithMwA() {
    jest.doMock('@lib/data/di/dependencyInjector', () => ({
        DependencyInjector: { getInstance: () => mockInjector },
    }));
}

/** doMock 이후 늦게 require 해 mock 이 적용된 ExpressRouter 를 얻는다. */
function loadExpressRouter(): any {
    return require('@lib/http/routing/expressRouter').ExpressRouter;
}

function appWith(builtRouter: any, mountPath = '/') {
    const app = express();
    app.use(mountPath, builtRouter);
    return app;
}

const ok = (req: any, res: any) => {
    res.status(200).json({ params: req.params });
};

describe('ExpressRouter 라우트 API (라우터 단독)', () => {
    let ExpressRouter: any;

    beforeEach(() => {
        jest.resetModules();
        mockInjectorWithMwA();
        ExpressRouter = loadExpressRouter();
    });

    it('options.path 로 리터럴/파라미터 세그먼트를 가진 경로를 등록한다', async () => {
        const router = new ExpressRouter();
        router.GET(ok, { path: '/:id/manifest' });
        const res = await request(appWith(router.build())).get('/7/manifest');
        expect(res.status).toBe(200);
        expect(res.body.params.id).toBe('7');
    });

    it('*_VALIDATED 도 options.path 를 받는다', async () => {
        const router = new ExpressRouter();
        router.GET_VALIDATED(
            {},
            { 200: { ok: { type: 'boolean', required: true } } },
            async (_req: any, res: any) => res.status(200).json({ ok: true }),
            { path: '/status' },
        );
        const res = await request(appWith(router.build())).get('/status');
        expect(res.status).toBe(200);
    });

    it('*_SLUG 에 options.path 를 주면 등록 시점에 throw 한다', () => {
        const router = new ExpressRouter();
        expect(() => router.GET_SLUG(['id'], ok, { path: '/x' } as any)).toThrow(/options\.path/);
    });

    it('HEAD 를 명시 등록하면 GET 폴백 대신 그 핸들러가 응답한다', async () => {
        const router = new ExpressRouter();
        // 같은 경로의 GET 보다 먼저 등록해야 한다 — Express 는 HEAD 를 먼저 매칭되는 GET 라우트에도 흘려보낸다.
        router
            .HEAD((_req: any, res: any) => {
                res.status(405).end();
            })
            .GET(ok);
        const res = await request(appWith(router.build())).head('/');
        expect(res.status).toBe(405);
    });

    it('HEAD 미등록 라우터는 Express 의 GET 폴백으로 응답한다', async () => {
        const router = new ExpressRouter();
        router.GET(ok);
        const res = await request(appWith(router.build())).head('/');
        expect(res.status).toBe(200);
    });

    it('mergeParams: 부모 마운트 경로의 파라미터가 핸들러에 보인다', async () => {
        const router = new ExpressRouter();
        router.GET(ok);
        const res = await request(appWith(router.build(), '/boards/:boardId')).get('/boards/b1');
        expect(res.status).toBe(200);
        expect(res.body.params.boardId).toBe('b1');
    });

    it('WITH() 는 바로 다음 라우트 1건에만 붙는다', async () => {
        const router = new ExpressRouter();
        router
            .WITH('mwA' as any)
            .GET(ok, { path: '/a' })
            .GET(ok, { path: '/b' });
        const app = appWith(router.build());
        const a = await request(app).get('/a');
        const b = await request(app).get('/b');
        expect(a.status).toBe(200);
        expect(a.headers['x-mw-a']).toBe('1');
        expect(b.status).toBe(200);
        expect(b.headers['x-mw-a']).toBeUndefined();
    });

    it('연속 WITH() 는 순서대로 같은 다음 라우트에 붙는다', async () => {
        const order: string[] = [];
        const first = (_req: any, _res: any, next: any) => {
            order.push('first');
            next();
        };
        const second = (_req: any, _res: any, next: any) => {
            order.push('second');
            next();
        };
        const injector = {
            ...mockInjector,
            getMiddleware: (name: string) =>
                name === 'first' ? first : name === 'second' ? second : undefined,
        };
        jest.resetModules();
        jest.doMock('@lib/data/di/dependencyInjector', () => ({
            DependencyInjector: { getInstance: () => injector },
        }));
        const Router = loadExpressRouter();
        const router = new Router();
        router
            .WITH('first' as any)
            .WITH('second' as any)
            .GET(ok, { path: '/a' })
            .GET(ok, { path: '/b' });
        const app = appWith(router.build());
        await request(app).get('/a');
        await request(app).get('/b');
        expect(order).toEqual(['first', 'second']);
    });

    it('소비되지 않은 WITH() 큐가 남은 채 build() 하면 throw 한다', () => {
        const router = new ExpressRouter();
        router.GET(ok).WITH('mwA' as any);
        expect(() => router.build()).toThrow(/\[kusto\] WITH\(\)/);
    });

    it('POST_SINGLE_FILE 은 UTF-8 파일명을 그대로 보존한다', async () => {
        const router = new ExpressRouter();
        router.POST_SINGLE_FILE(multer.memoryStorage(), 'file', async (req: any, res: any) => {
            res.status(200).json({ name: req.file.originalname });
        });
        const res = await request(appWith(router.build()))
            .post('/')
            .attach('file', Buffer.from('png-bytes'), '스크린샷.png');
        expect(res.status).toBe(200);
        expect(res.body.name).toBe('스크린샷.png');
    });
});

describe('WITH() + CRUD() (sqlite fixture)', () => {
    let fixture: DbFixture;

    beforeAll(async () => {
        fixture = await bootDbFixture();
    });

    afterAll(async () => {
        await fixture.teardown();
    });

    afterEach(async () => {
        await truncateAll(fixture);
    });

    it('WITH() 뒤의 CRUD() 는 생성되는 라우트 전체(index/show)에 미들웨어를 붙인다', async () => {
        applyPrismaManagerMock(fixture);
        // applyPrismaManagerMock 의 DI mock 을 getMiddleware 가 있는 mock 으로 덮어쓴다.
        mockInjectorWithMwA();
        const Router = loadExpressRouter();

        await fixture.prisma.user.create({
            data: { id: 'u1', email: 'a@a.com', name: 'Alice' },
        });

        const router = new Router();
        router.WITH('mwA' as any).CRUD('default' as any, 'User' as any);
        const app = express();
        app.use(express.json());
        app.use('/users', router.build());

        const index = await request(app).get('/users?page[number]=1&page[size]=10');
        const show = await request(app).get('/users/u1');
        expect(index.status).toBe(200);
        expect(index.headers['x-mw-a']).toBe('1');
        expect(show.status).toBe(200);
        expect(show.headers['x-mw-a']).toBe('1');
    });
});
