import express from 'express';
import request from 'supertest';
import { globalErrorMiddleware } from '@lib/http/routing/frameworkMiddleware';
import { RequestHandler } from '@lib/http/validation/requestHandler';
import { HttpRejection } from '@lib/http/errors/httpRejection';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';

beforeAll(() => {
    // createHandler 가 핸들러 실행 전 getInjectedModules() 를 부른다 — throw 하지 않도록 DI 선초기화.
    const di = DependencyInjector.getInstance() as any;
    di.initialized = true;
    di.modules = {};
});

/**
 * **같은 거절은 등록 방식과 무관하게 같은 모양으로 답한다.**
 *
 * `*_VALIDATED` 라우트는 `createHandler` 의 catch 가 거절을 잡고, 동사 메서드로 등록된
 * 라우트는 `wrapHandler` 가 `next(error)` 로 전역 핸들러에 넘긴다. 두 경로가 갈리면
 * 화면이 라우트마다 다른 파싱을 해야 하고, 그 갈라짐은 한쪽만 고쳐질 때 조용히 생긴다.
 *
 * 이 스위트는 두 경로의 본문을 **직접 비교**한다 — 한쪽만 바꾸면 깨진다.
 */
describe('거절의 응답 모양은 하나다', () => {
    function appThatThrows(viaGlobal: boolean) {
        const app = express();
        app.get('/x', async (_req, res, next) => {
            const rejection = new HttpRejection(409, 'NOT_OPEN', '이미 마감되었습니다', {
                field: 'orderId',
            });
            if (viaGlobal) {
                // wrapHandler 가 하는 일과 같다.
                next(rejection);
                return;
            }
            RequestHandler.sendRejection(res, rejection);
        });
        app.use(globalErrorMiddleware);
        return app;
    }

    it('전역 에러 핸들러 경로도 봉투로 답한다', async () => {
        const res = await request(appThatThrows(true)).get('/x');
        expect(res.status).toBe(409);
        expect(res.body.success).toBe(false);
        expect(res.body.error.code).toBe('NOT_OPEN');
        expect(res.body.error.message).toBe('이미 마감되었습니다');
        expect(res.body.error.field).toBe('orderId');
    });

    it('두 경로의 본문이 같다 — timestamp 만 다르다', async () => {
        const viaGlobal = await request(appThatThrows(true)).get('/x');
        const viaHandler = await request(appThatThrows(false)).get('/x');

        expect(viaGlobal.status).toBe(viaHandler.status);
        expect({ ...viaGlobal.body, timestamp: null }).toEqual({
            ...viaHandler.body,
            timestamp: null,
        });
    });

    it('*_VALIDATED 경로(createHandler 의 catch)도 같은 본문으로 답한다', async () => {
        const app = express();
        app.get(
            '/x',
            ...RequestHandler.createHandler({ response: { 200: {}, 409: {} } }, async () => {
                throw new HttpRejection(409, 'NOT_OPEN', '이미 마감되었습니다', {
                    field: 'orderId',
                });
            }),
        );
        app.use(globalErrorMiddleware);
        const viaValidated = await request(app).get('/x');
        const viaGlobal = await request(appThatThrows(true)).get('/x');

        expect(viaValidated.status).toBe(409);
        expect({ ...viaValidated.body, timestamp: null }).toEqual({
            ...viaGlobal.body,
            timestamp: null,
        });
        expect(viaValidated.body).toEqual({
            success: false,
            error: { message: '이미 마감되었습니다', code: 'NOT_OPEN', field: 'orderId' },
            timestamp: expect.any(String),
        });
    });

    it('운영에서도 거절 메시지는 그대로 나간다 — 새니타이즈 대상이 아니다', async () => {
        const before = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            const res = await request(appThatThrows(true)).get('/x');
            expect(res.status).toBe(409);
            expect(res.body.error.message).toBe('이미 마감되었습니다');
            expect(res.body.error.code).toBe('NOT_OPEN');
        } finally {
            process.env.NODE_ENV = before;
        }
    });

    it('거절이 아닌 예외는 여전히 일반 경로를 탄다 — 500 이다', async () => {
        const app = express();
        app.get('/x', (_req, _res, next) => next(new Error('boom')));
        app.use(globalErrorMiddleware);
        const res = await request(app).get('/x');
        expect(res.status).toBe(500);
        expect(res.body.success).toBeUndefined();
    });
});
