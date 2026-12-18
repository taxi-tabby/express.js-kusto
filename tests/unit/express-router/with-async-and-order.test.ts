import express from 'express';
import request from 'supertest';

/**
 * WITH() 일반 Express 미들웨어 래퍼:
 *  - async 미들웨어의 거절(rejected promise)은 next(err) 로 전역 에러 핸들러에 닿는다
 *    (예전에는 래퍼가 promise 를 버려 unhandled rejection + 요청이 매달렸다).
 * WITH() 큐와 USE/MIDDLEWARE/USE_HANDLER:
 *  - WITH('auth').MIDDLEWARE(loadX).GET(h) 는 loadX 가 auth 보다 먼저 돈다 → 등록 시 throw (fail closed).
 */

const asyncReject401 = async (_req: any, _res: any, _next: any) => {
    const { HttpRejection } = require('@lib/http/errors/httpRejection');
    throw new HttpRejection(401, 'UNAUTHENTICATED', 'Login required');
};
const asyncRejectPlain = async (_req: any, _res: any, _next: any) => {
    throw new Error('jwt secret mismatch on host auth-1');
};
const objectMiddleware = {
    guard: async (_req: any, _res: any, _next: any) => {
        throw new Error('object-method failure');
    },
};

const mockInjector = {
    getMiddleware: (name: string) =>
        ({ reject401: asyncReject401, rejectPlain: asyncRejectPlain, objGuard: objectMiddleware })[
            name
        ],
    getInjectedModules: () => ({}),
    getInjectedMiddlewares: () => ({}),
    getInjectedMiddleware: (_name: string) => undefined,
};

function load() {
    jest.resetModules();
    jest.doMock('@lib/data/di/dependencyInjector', () => ({
        DependencyInjector: { getInstance: () => mockInjector },
    }));
    return {
        ExpressRouter: require('@lib/http/routing/expressRouter').ExpressRouter,
        globalErrorMiddleware: require('@lib/http/routing/frameworkMiddleware')
            .globalErrorMiddleware,
    };
}

const ok = (_req: any, res: any) => {
    res.status(200).json({ ok: true });
};

describe('WITH() — async 일반 미들웨어의 거절은 오류 처리기로 간다', () => {
    const saved = process.env.NODE_ENV;
    afterEach(() => {
        process.env.NODE_ENV = saved;
    });

    function appFor(name: string) {
        const { ExpressRouter, globalErrorMiddleware } = load();
        const router = new ExpressRouter();
        router.WITH(name).GET(ok);
        const app = express();
        app.use('/', router.build());
        app.use(globalErrorMiddleware);
        return app;
    }

    it('HttpRejection(401) 로 거절하면 401 JSON (매달리지 않는다)', async () => {
        const res = await request(appFor('reject401')).get('/').timeout(3000);
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('UNAUTHENTICATED');
        expect(res.body.error.message).toBe('Login required');
    });

    it('일반 Error 로 거절하면 운영에서 500 + 가린 문장', async () => {
        process.env.NODE_ENV = 'production';
        const res = await request(appFor('rejectPlain')).get('/').timeout(3000);
        expect(res.status).toBe(500);
        expect(res.text).not.toMatch(/auth-1|jwt secret/);
    });

    it('객체 미들웨어의 async 메서드 거절도 오류 처리기로 간다', async () => {
        process.env.NODE_ENV = 'production';
        const res = await request(appFor('objGuard')).get('/').timeout(3000);
        expect(res.status).toBe(500);
        expect(res.text).not.toMatch(/object-method failure/);
    });
});

describe('WITH() 와 라우트 사이의 USE/MIDDLEWARE/USE_HANDLER 는 거부된다', () => {
    let ExpressRouter: any;
    beforeEach(() => {
        ExpressRouter = load().ExpressRouter;
    });

    it('WITH().USE() 는 던진다', () => {
        const router = new ExpressRouter();
        router.WITH('reject401');
        expect(() => router.USE((_q: any, _s: any, n: any) => n())).toThrow(/\[kusto\].*WITH\(\)/);
    });

    it('WITH().MIDDLEWARE() 는 던진다', () => {
        const router = new ExpressRouter();
        router.WITH('reject401');
        expect(() =>
            router.MIDDLEWARE(function (_q: any, _s: any, n: any, _i: any, _r: any, _d: any) {
                n();
            }),
        ).toThrow(/\[kusto\].*WITH\(\)/);
    });

    it('WITH().USE_HANDLER() 는 던진다', () => {
        const router = new ExpressRouter();
        router.WITH('reject401');
        expect(() => router.USE_HANDLER(ok)).toThrow(/\[kusto\].*WITH\(\)/);
    });

    it('USE() 를 WITH() 앞에 두면 허용된다', () => {
        const router = new ExpressRouter();
        router
            .USE((_q: any, _s: any, n: any) => n())
            .WITH('reject401')
            .GET(ok);
        expect(() => router.build()).not.toThrow();
    });
});
