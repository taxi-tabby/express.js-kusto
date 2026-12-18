import express from 'express';
import multer from 'multer';
import request from 'supertest';

/**
 * *_FILE 의 multer limits (0.2.9):
 *  - options.limits: 정적 객체 또는 요청마다 해석하는 함수
 *  - 레거시 options.fileSize 는 limits.fileSize 가 없을 때만 적용
 *  - multer 오류는 MULTER_ERROR_STATUS 표로 응답(code 는 multer 코드)
 */

const mockInjector = {
    getMiddleware: (name: string) =>
        name === 'denyAll'
            ? (_req: any, res: any) => res.status(403).json({ denied: true })
            : undefined,
    getInjectedModules: () => ({}),
    getInjectedMiddlewares: () => ({}),
    getInjectedMiddleware: () => undefined,
};

const ok = (_req: any, res: any) => {
    res.status(200).json({ ok: true });
};

describe('*_FILE multer limits', () => {
    let ExpressRouter: any;
    let globalErrorMiddleware: any;

    beforeEach(() => {
        jest.resetModules();
        jest.doMock('@lib/data/di/dependencyInjector', () => ({
            DependencyInjector: { getInstance: () => mockInjector },
        }));
        ExpressRouter = require('@lib/http/routing/expressRouter').ExpressRouter;
        globalErrorMiddleware =
            require('@lib/http/routing/frameworkMiddleware').globalErrorMiddleware;
    });

    function appWith(router: any) {
        const app = express();
        app.use('/', router.build());
        app.use(globalErrorMiddleware);
        return app;
    }

    it('함수형 limits 는 요청마다 해석된다 — files:1 에 파일 2개 → 400 LIMIT_FILE_COUNT', async () => {
        const router = new ExpressRouter();
        router.POST_ARRAY_FILE(multer.memoryStorage(), 'f', ok, 5, {
            limits: () => ({ files: 1 }),
        });
        const res = await request(appWith(router))
            .post('/')
            .attach('f', Buffer.from('a'), 'a.txt')
            .attach('f', Buffer.from('b'), 'b.txt');
        expect(res.status).toBe(400);
        expect(res.body.errors[0].code).toBe('LIMIT_FILE_COUNT');
    });

    it('함수형 limits 는 req 를 받아 요청별로 다른 값을 낸다', async () => {
        const router = new ExpressRouter();
        router.POST_SINGLE_FILE(multer.memoryStorage(), 'f', ok, {
            limits: (req: any) => ({ fileSize: req.query.max ? Number(req.query.max) : 1000 }),
        });
        const app = appWith(router);
        const big = Buffer.alloc(20, 1);
        const a = await request(app).post('/?max=10').attach('f', big, 'a.bin');
        expect(a.status).toBe(413);
        const b = await request(app).post('/').attach('f', big, 'a.bin');
        expect(b.status).toBe(200);
    });

    it('정적 limits.fileSize 초과 → 413 LIMIT_FILE_SIZE', async () => {
        const router = new ExpressRouter();
        router.POST_SINGLE_FILE(multer.memoryStorage(), 'f', ok, { limits: { fileSize: 10 } });
        const res = await request(appWith(router))
            .post('/')
            .attach('f', Buffer.alloc(20, 1), 'a.bin');
        expect(res.status).toBe(413);
        expect(res.body.errors[0].code).toBe('LIMIT_FILE_SIZE');
    });

    it('레거시 fileSize 도 413', async () => {
        const router = new ExpressRouter();
        router.PUT_SINGLE_FILE(multer.memoryStorage(), 'f', ok, { fileSize: 10 });
        const res = await request(appWith(router))
            .put('/')
            .attach('f', Buffer.alloc(20, 1), 'a.bin');
        expect(res.status).toBe(413);
        expect(res.body.errors[0].code).toBe('LIMIT_FILE_SIZE');
    });

    it('limits.fileSize 가 있으면 레거시 fileSize 보다 우선한다', async () => {
        const router = new ExpressRouter();
        router.POST_SINGLE_FILE(multer.memoryStorage(), 'f', ok, {
            fileSize: 10,
            limits: { fileSize: 100 },
        });
        const res = await request(appWith(router))
            .post('/')
            .attach('f', Buffer.alloc(20, 1), 'a.bin');
        expect(res.status).toBe(200);
    });

    it('LIMIT_UNEXPECTED_FILE → 400, 운영에서도 multer 문장이 보인다', async () => {
        const prev = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            const router = new ExpressRouter();
            router.POST_SINGLE_FILE(multer.memoryStorage(), 'f', ok);
            const res = await request(appWith(router))
                .post('/')
                .attach('other', Buffer.from('a'), 'a.txt');
            expect(res.status).toBe(400);
            expect(res.body.errors[0].code).toBe('LIMIT_UNEXPECTED_FILE');
            expect(res.body.errors[0].detail).toBe('Unexpected field');
        } finally {
            process.env.NODE_ENV = prev;
        }
    });

    it('함수형 limits 에서도 비 ASCII 파일명이 보존된다 (defParamCharset)', async () => {
        const router = new ExpressRouter();
        router.POST_SINGLE_FILE(
            multer.memoryStorage(),
            'f',
            (req: any, res: any) => res.json({ name: req.file.originalname }),
            { limits: () => ({ fileSize: 1000 }) },
        );
        const res = await request(appWith(router))
            .post('/')
            .attach('f', Buffer.from('x'), '스크린샷.png');
        expect(res.body.name).toBe('스크린샷.png');
    });

    it('limits 함수가 던지면 500 으로 응답하고 핸들러는 실행되지 않는다', async () => {
        const handler = jest.fn(ok);
        const router = new ExpressRouter();
        router.POST_SINGLE_FILE(multer.memoryStorage(), 'f', handler, {
            limits: () => {
                throw new Error('boom');
            },
        });
        const res = await request(appWith(router)).post('/').attach('f', Buffer.from('a'), 'a.txt');
        expect(res.status).toBe(500);
        expect(handler).not.toHaveBeenCalled();
    });

    it('name/code 만 흉내 낸 오류는 multer 오류가 아니다 — 운영에서 마스킹되고 메시지가 새지 않는다', async () => {
        const prev = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            const router = new ExpressRouter();
            router.POST_SINGLE_FILE(multer.memoryStorage(), 'f', () => {
                const e: any = new Error('secret db-host:5432');
                e.name = 'MulterError';
                e.code = 'LIMIT_FILE_SIZE';
                throw e;
            });
            const res = await request(appWith(router))
                .post('/')
                .attach('f', Buffer.from('a'), 'a.txt');
            expect(res.status).toBe(500);
            expect(JSON.stringify(res.body)).not.toContain('secret');
            expect(res.body.errors[0].detail).toBe('Internal server error');
        } finally {
            process.env.NODE_ENV = prev;
        }
    });

    it('실제 multer LIMIT_FILE_SIZE 는 운영에서 413 + 표 문장 + multer 코드', async () => {
        const prev = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            const router = new ExpressRouter();
            router.POST_SINGLE_FILE(multer.memoryStorage(), 'f', ok, { limits: { fileSize: 5 } });
            const res = await request(appWith(router))
                .post('/')
                .attach('f', Buffer.alloc(20, 1), 'a.bin');
            expect(res.status).toBe(413);
            expect(res.body.errors[0].code).toBe('LIMIT_FILE_SIZE');
            expect(res.body.errors[0].detail).toBe('File too large');
        } finally {
            process.env.NODE_ENV = prev;
        }
    });

    it('WITH() 가드는 limits 함수보다 먼저 실행된다', async () => {
        const limits = jest.fn(() => ({ fileSize: 100 }));
        const router = new ExpressRouter();
        router.WITH('denyAll').POST_SINGLE_FILE(multer.memoryStorage(), 'f', ok, { limits });
        const res = await request(appWith(router)).post('/').attach('f', Buffer.from('a'), 'a.txt');
        expect(res.status).toBe(403);
        expect(limits).not.toHaveBeenCalled();
    });
});
