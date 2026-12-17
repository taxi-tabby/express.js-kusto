import express from 'express';
import request from 'supertest';
import { RequestHandler } from '@lib/http/validation/requestHandler';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';

beforeAll(() => {
    const di = DependencyInjector.getInstance() as any;
    di.initialized = true;
    di.modules = {};
});

/**
 * 운영 판별은 실패 시 닫힘이다 — `NODE_ENV === 'development'` 일 때만 내부 문장을 보인다.
 * 번들 밖(ts-node, 다른 러너)에서 NODE_ENV 가 `staging`/미설정이어도 5xx 는 가려진다
 * (`ErrorHandler.isSanitizing` 과 같은 규칙).
 */
describe('*_VALIDATED 5xx — development 가 아니면 가린다', () => {
    const saved = process.env.NODE_ENV;
    afterEach(() => {
        process.env.NODE_ENV = saved;
    });

    function appWith(handler: any, responseConfig: any = { 200: { ok: { type: 'boolean' } } }) {
        const app = express();
        app.get('/x', ...RequestHandler.createHandler({ response: responseConfig }, handler));
        return app;
    }

    it('핸들러 예외(NODE_ENV=staging) → 500 + 고정 문장', async () => {
        process.env.NODE_ENV = 'staging';
        const res = await request(
            appWith(async () => {
                throw new Error('connect ECONNREFUSED db-1:5432');
            }),
        ).get('/x');
        expect(res.status).toBe(500);
        expect(res.body.error.message).toBe('Internal server error');
        expect(res.text).not.toMatch(/db-1|5432|ECONNREFUSED/);
    });

    it('응답 설정에 없는 상태 코드(NODE_ENV=staging) → 고정 문장', async () => {
        process.env.NODE_ENV = 'staging';
        const res = await request(
            appWith(async (_req: any, res: any) => {
                res.status(201);
                return { ok: true };
            }),
        ).get('/x');
        expect(res.status).toBe(500);
        expect(res.body.error.message).toBe('Internal server error');
    });

    it('대조군: development 에서는 원인 문장을 보인다', async () => {
        process.env.NODE_ENV = 'development';
        const res = await request(
            appWith(async () => {
                throw new Error('boom-detail');
            }),
        ).get('/x');
        expect(res.status).toBe(500);
        expect(res.body.error.message).toBe('boom-detail');
    });
});
