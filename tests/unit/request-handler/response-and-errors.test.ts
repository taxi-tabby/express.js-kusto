import express from 'express';
import request from 'supertest';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';
import { ExpressRouter } from '@lib/http/routing/expressRouter';
import { globalErrorMiddleware } from '@lib/http/routing/frameworkMiddleware';

const savedEnv = process.env.NODE_ENV;
beforeAll(() => {
    const di = DependencyInjector.getInstance() as any;
    di.initialized = true;
    di.modules = {};
});
afterEach(() => {
    process.env.NODE_ENV = savedEnv;
});

function serve(build: (router: any) => void) {
    const router = new ExpressRouter();
    build(router);
    const app = express();
    app.use(router.build());
    app.use(globalErrorMiddleware);
    return request(app);
}
const answer = (schema: object, handler: (req: any, res: any) => any) =>
    serve((r) => r.GET_VALIDATED({}, schema, handler)).get('/');

class PrismaClientKnownRequestError extends Error {
    constructor(public code: string) {
        super('Unique constraint failed on users.email at db-internal');
    }
}

describe('*_VALIDATED 응답', () => {
    it('BigInt · Date · toJSON 값을 검증 전에 JSON 값으로 바꾼다', async () => {
        const decimal = { toJSON: () => '12.50' };
        const res = await answer(
            {
                200: {
                    id: { type: 'string', required: true },
                    at: { type: 'string', required: true },
                    price: { type: 'string', required: true },
                    note: { type: 'string', required: true },
                },
            },
            () => ({ id: 9n, at: new Date(0), price: decimal, note: '' }),
        );
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({
            id: '9',
            at: '1970-01-01T00:00:00.000Z',
            price: '12.50',
            note: '',
        });
    });

    it('400 이상으로 답하면 success 가 false 다', async () => {
        const res = await answer({ 200: {}, 409: { why: { type: 'string' } } }, (_q, s) => {
            s.status(409);
            return { why: 'taken' };
        });
        expect([res.status, res.body.success, res.body.data]).toEqual([
            409,
            false,
            { why: 'taken' },
        ]);
    });

    it('204 를 정하고 아무것도 돌려주지 않으면 응답을 끝낸다', async () => {
        const res = await serve((r) =>
            r.GET_VALIDATED({}, { 200: {}, 204: {} }, (_q: any, s: any) => void s.status(204)),
        )
            .get('/')
            .timeout(2000);
        expect(res.status).toBe(204);
    });

    it('배열은 원소마다 검증하고, 중첩 객체의 미선언 필드는 뺀다', async () => {
        const schema = {
            200: {
                author: {
                    type: 'object',
                    required: true,
                    properties: { id: { type: 'number', required: true } },
                },
            },
        };
        const res = await answer(schema, () => [{ author: { id: 1, password: 'x' } }]);
        expect(res.body.data).toEqual([{ author: { id: 1 } }]);
        expect((await answer(schema, () => ({ author: {} }))).status).toBe(500);
    });
});

describe('라우트에서 새어 나온 Prisma 오류', () => {
    const cases: Array<[string, number]> = [
        ['P2002', 409],
        ['P2025', 404],
    ];
    const boom = (code: string) => () => {
        throw new PrismaClientKnownRequestError(code);
    };

    it.each(cases)('일반 핸들러의 %s 는 %i 이고 원문은 가린다', async (code, status) => {
        process.env.NODE_ENV = 'production';
        const res = await serve((r) => r.GET(boom(code))).get('/');
        expect(res.status).toBe(status);
        expect(res.text).not.toContain('db-internal');
    });

    it.each(cases)('검증 핸들러의 %s 는 %i 이고 원문은 가린다', async (code, status) => {
        process.env.NODE_ENV = 'production';
        const res = await answer({ 200: {} }, boom(code));
        expect(res.status).toBe(status);
        expect(res.body.success).toBe(false);
        expect(res.text).not.toContain('db-internal');
    });

    it('서버 탓인 코드는 500 이다', async () => {
        expect((await serve((r) => r.GET(boom('P2010'))).get('/')).status).toBe(500);
    });
});

it.each([[['a', 'b']], [{ field: 'x' }], [5]])(
    'message 가 문자열이 아닌 %p 여도 JSON 오류로 답한다',
    async (message) => {
        const res = await serve((r) =>
            r.GET(() => {
                throw Object.assign(new Error(), { message });
            }),
        ).get('/');
        expect(res.status).toBe(500);
        expect(res.body.errors[0].status).toBe('500');
    },
);
