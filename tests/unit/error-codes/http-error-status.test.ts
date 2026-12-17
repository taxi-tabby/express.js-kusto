import express from 'express';
import request from 'supertest';
import { isHttpErrorStatus } from '@lib/http/errors/errorCodes';
import { HttpRejection } from '@lib/http/errors/httpRejection';
import { globalErrorMiddleware } from '@lib/http/routing/frameworkMiddleware';
import { RequestHandler } from '@lib/http/validation/requestHandler';

/**
 * 에러 응답 상태의 단일 판정(`isHttpErrorStatus`) — Express 5 의 `res.status()` 는 100–999 정수가
 * 아니면 던지므로, 에러 경로가 쓰는 상태는 모두 이 판정을 거친다.
 */
describe('isHttpErrorStatus', () => {
    it.each([
        [400, true],
        [404, true],
        [499, true],
        [500, true],
        [599, true],
        [399, false],
        [302, false],
        [200, false],
        [600, false],
        [1200, false],
        [404.5, false],
        [NaN, false],
        ['404', false],
        [undefined, false],
        [null, false],
    ])('%p → %p', (value, expected) => {
        expect(isHttpErrorStatus(value)).toBe(expected);
    });
});

describe('globalErrorMiddleware 의 상태 선택', () => {
    function appThrowing(err: unknown) {
        const app = express();
        app.get('/', () => {
            throw err;
        });
        app.use(globalErrorMiddleware);
        return app;
    }

    it('statusCode 가 유효하면 그것을 쓴다', async () => {
        const res = await request(
            appThrowing(Object.assign(new Error('x'), { statusCode: 409 })),
        ).get('/');
        expect(res.status).toBe(409);
    });

    it('statusCode 가 무효이면 status 로 물러선다', async () => {
        const err = Object.assign(new Error('x'), { statusCode: 'bad', status: 404 });
        const res = await request(appThrowing(err)).get('/');
        expect(res.status).toBe(404);
    });

    it('둘 다 무효이면 500', async () => {
        const err = Object.assign(new Error('x'), { statusCode: 1200, status: 302 });
        const res = await request(appThrowing(err)).get('/');
        expect(res.status).toBe(500);
        expect(res.body).toHaveProperty('errors');
    });
});

describe('HttpRejection 의 상태 계약 (4xx/5xx 정수만)', () => {
    it.each([200, 302, 600, 404.5, NaN])('status %p 로는 만들 수 없다 (TypeError)', (status) => {
        expect(() => new HttpRejection(status as number, 'X', 'm')).toThrow(TypeError);
    });

    it('유효한 상태는 그대로 만든다', () => {
        expect(new HttpRejection(422, 'X', 'm').status).toBe(422);
    });

    it('생성자를 우회해 상태가 망가진 거절도 sendRejection 은 던지지 않고 500 으로 답한다', async () => {
        const broken = new HttpRejection(400, 'X', 'm');
        (broken as { status: number }).status = 1200;
        const app = express();
        app.get('/', (_req, res) => RequestHandler.sendRejection(res, broken));
        const res = await request(app).get('/');
        expect(res.status).toBe(500);
        expect(res.body.error.code).toBe('X');
    });

    it('전역 에러 핸들러도 망가진 거절 상태를 500 으로 답한다', async () => {
        const broken = new HttpRejection(400, 'X', 'm');
        (broken as { status: number }).status = 'nope' as unknown as number;
        const app = express();
        app.get('/', () => {
            throw broken;
        });
        app.use(globalErrorMiddleware);
        const res = await request(app).get('/');
        expect(res.status).toBe(500);
        expect(res.body.error.code).toBe('X');
    });
});
