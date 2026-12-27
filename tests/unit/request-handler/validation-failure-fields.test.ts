import express from 'express';
import request from 'supertest';
import { RequestHandler } from '@lib/http/validation/requestHandler';

const app = express();
app.use(express.json());
app.post(
    '/:id',
    RequestHandler.validateRequest({
        params: { id: { type: 'number' } },
        query: { page: { type: 'number' } },
        body: {
            email: { type: 'email', required: true },
            tags: { type: 'array', items: { type: 'string' } },
        },
    }) as unknown as express.RequestHandler,
    (_req, res) => void res.json({ ok: true }),
);

const send = () =>
    request(app)
        .post('/abc?page=x')
        .send({ email: 'my-secret', tags: ['a', 7] });

const FIELDS = [
    { source: 'body', field: 'email' },
    { source: 'body', field: 'tags[1]' },
    { source: 'query', field: 'page' },
    { source: 'params', field: 'id' },
];

describe('검증 실패 응답', () => {
    const saved = process.env.NODE_ENV;
    afterEach(() => {
        process.env.NODE_ENV = saved;
    });

    it('운영에서는 어느 필드인지만 알리고, 값과 이유는 싣지 않는다', async () => {
        process.env.NODE_ENV = 'production';
        const res = await send();
        expect(res.status).toBe(422);
        expect(res.body.success).toBe(false);
        expect(res.body.error).toEqual({
            message: 'Validation failed',
            code: 'VALIDATION_ERROR',
            fields: FIELDS,
        });
    });

    it('개발에서는 전처럼 자세한 내용도 싣는다', async () => {
        process.env.NODE_ENV = 'development';
        const { body } = await send();
        expect(body.error.fields).toEqual(FIELDS);
        expect(body.error.details[0]).toMatchObject({ field: 'email', value: 'my-secret' });
    });
});
