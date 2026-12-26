import { createServer } from 'node:http';
import express from 'express';
import request from 'supertest';
import { cors } from '@lib/http/routing/corsMiddleware';

const ORIGIN = 'https://a.example';
const ACAO = 'access-control-allow-origin';

type Send = { method?: 'get' | 'options'; origin?: string; headers?: Record<string, string> };

async function send(options: Parameters<typeof cors>[0], req: Send = {}) {
    const app = express();
    app.use(cors(options));
    app.use((_req, res) => {
        res.status(200).send('app');
    });
    app.use(((err, _req, res, _next) => {
        res.status(500).send(err.message);
    }) as express.ErrorRequestHandler);
    const call = request(app)[req.method ?? 'get']('/');
    if (req.origin !== undefined) call.set('Origin', req.origin);
    return call.set(req.headers ?? {});
}

describe('cors — Express 밖', () => {
    it.each(['get', 'options'] as const)(
        'Node 의 http 서버에서도 동작한다 (%s)',
        async (method) => {
            const handler = cors({ origin: [ORIGIN] });
            const server = createServer((req, res) => {
                res.setHeader('Vary', 'Accept-Encoding, origin');
                handler(req as express.Request, res as express.Response, () => res.end('app'));
            });
            const res = await request(server)[method]('/').set('Origin', ORIGIN);
            expect(res.headers[ACAO]).toBe(ORIGIN);
            expect(res.headers.vary).toBe(
                method === 'get'
                    ? 'Accept-Encoding, origin'
                    : 'Accept-Encoding, origin, Access-Control-Request-Headers',
            );
        },
    );
});

describe('cors — origin', () => {
    it('옵션이 없으면 모든 origin 을 연다', async () => {
        const res = await send(undefined, { origin: ORIGIN });
        expect(res.headers[ACAO]).toBe('*');
        expect(res.headers.vary).toBeUndefined();
    });

    it('문자열은 그대로 보내고 Vary 를 단다', async () => {
        const res = await send({ origin: ORIGIN }, { origin: 'https://b.example' });
        expect(res.headers[ACAO]).toBe(ORIGIN);
        expect(res.headers.vary).toBe('Origin');
    });

    it.each([
        ['true', true, true],
        ['RegExp', /\.example$/, true],
        ['맞지 않는 RegExp', /\.test$/, false],
        ['배열', ['https://x.example', /^https:\/\/a\./], true],
        ['맞지 않는 배열', ['https://x.example', false], false],
        ['배열 안의 * 는 글자 그대로다', ['*'], false],
    ])('%s', async (_name, origin, allowed) => {
        const res = await send({ origin }, { origin: ORIGIN });
        expect(res.headers[ACAO]).toBe(allowed ? ORIGIN : undefined);
        expect(res.headers.vary).toBe('Origin');
    });

    it('false 와 명시적인 undefined 는 CORS 를 끈다 (* 로 열리지 않는다)', async () => {
        for (const origin of [false, undefined] as const) {
            const res = await send({ origin }, { method: 'options', origin: ORIGIN });
            expect(res.headers[ACAO]).toBeUndefined();
            expect(res.text).toBe('app');
        }
    });

    it('함수는 요청의 origin 을 받고, 오류는 next 로 간다', async () => {
        const seen: unknown[] = [];
        const ok = await send(
            { origin: (origin, cb) => (seen.push(origin), cb(null, [ORIGIN])) },
            { origin: ORIGIN },
        );
        expect(ok.headers[ACAO]).toBe(ORIGIN);
        expect(seen).toEqual([ORIGIN]);
        const failed = await send({ origin: (_origin, cb) => cb(new Error('no')) });
        expect([failed.status, failed.text]).toEqual([500, 'no']);
    });

    it('옵션을 요청마다 함수로 정할 수 있다', async () => {
        const options: Parameters<typeof cors>[0] = (req, cb) =>
            cb(null, { origin: req.headers['x-open'] ? true : false });
        const open = await send(options, { origin: ORIGIN, headers: { 'X-Open': '1' } });
        expect(open.headers[ACAO]).toBe(ORIGIN);
        expect((await send(options, { origin: ORIGIN })).headers[ACAO]).toBeUndefined();
        expect((await send((_req, cb) => cb(new Error('bad')))).status).toBe(500);
    });
});

describe('cors — 헤더', () => {
    it('preflight 에 204 와 모든 헤더로 답한다', async () => {
        const res = await send(
            {
                origin: true,
                credentials: true,
                methods: ['GET', 'PUT'],
                allowedHeaders: ['X-A', 'X-B'],
                exposedHeaders: ['X-C', 'X-D'],
                maxAge: 0,
            },
            { method: 'options', origin: ORIGIN },
        );
        expect(res.status).toBe(204);
        expect(res.headers).toMatchObject({
            [ACAO]: ORIGIN,
            'access-control-allow-credentials': 'true',
            'access-control-allow-methods': 'GET,PUT',
            'access-control-allow-headers': 'X-A,X-B',
            'access-control-expose-headers': 'X-C,X-D',
            'access-control-max-age': '0',
            'content-length': '0',
            vary: 'Origin',
        });
    });

    it('기본 메서드를 쓰고, 요청한 헤더를 되돌리며 Vary 를 단다', async () => {
        const res = await send(
            {},
            { method: 'options', headers: { 'Access-Control-Request-Headers': 'x-a, x-b' } },
        );
        expect(res.headers['access-control-allow-methods']).toBe('GET,HEAD,PUT,PATCH,POST,DELETE');
        expect(res.headers['access-control-allow-headers']).toBe('x-a, x-b');
        expect(res.headers.vary).toBe('Access-Control-Request-Headers');
    });

    it('preflightContinue 는 앱으로 넘기고, optionsSuccessStatus 는 상태를 바꾼다', async () => {
        const next = await send({ preflightContinue: true }, { method: 'options' });
        expect([next.text, next.headers[ACAO]]).toEqual(['app', '*']);
        const ok = await send({ optionsSuccessStatus: 200 }, { method: 'options' });
        expect([ok.status, ok.text]).toEqual([200, '']);
    });

    it('일반 응답에는 preflight 전용 헤더가 없다', async () => {
        const res = await send({ methods: 'GET', allowedHeaders: 'X-A', maxAge: 5 });
        expect(res.headers['access-control-allow-methods']).toBeUndefined();
        expect(res.headers['access-control-allow-headers']).toBeUndefined();
        expect(res.headers['access-control-max-age']).toBeUndefined();
    });
});

describe('cors — 보안', () => {
    it('g 플래그가 붙은 RegExp 도 요청마다 같은 답을 준다', async () => {
        const options = { origin: /^https:\/\/a\.example$/g };
        const app = express().use(cors(options), (_req, res) => void res.end());
        for (let i = 0; i < 4; i++) {
            const res = await request(app).get('/').set('Origin', ORIGIN);
            expect(res.headers[ACAO]).toBe(ORIGIN);
        }
    });

    it.each<[string, unknown]>([
        ['URL', new URL(ORIGIN)],
        ['Promise', Promise.resolve(false)],
        ['함수가 든 배열', [() => false]],
        ['숫자', 1],
        ['다른 origin 의 String 객체가 든 배열', [new String('https://b.example')]],
    ])('알 수 없는 origin 값(%s)은 아무도 허용하지 않는다', async (_name, value) => {
        const direct = { origin: value, credentials: true } as any;
        const viaCallback = { origin: (_o: any, cb: any) => cb(null, value), credentials: true };
        for (const options of [direct, viaCallback]) {
            const res = await send(options, { origin: ORIGIN });
            expect(res.headers[ACAO]).toBeUndefined();
        }
    });

    it('String 객체는 문자열로 읽고, 얼린 RegExp 도 쓴다', async () => {
        const boxed = { origin: new String(ORIGIN) as string };
        expect((await send(boxed, { origin: 'https://b.example' })).headers[ACAO]).toBe(ORIGIN);
        const frozen = { origin: Object.freeze(/a\.example$/) };
        expect((await send(frozen, { origin: ORIGIN })).headers[ACAO]).toBe(ORIGIN);
    });

    it('origin 함수의 오류 응답에도 Vary: Origin 을 단다', async () => {
        const res = await send({ origin: (_o, cb) => cb(new Error('no')) }, { origin: ORIGIN });
        expect(res.headers.vary).toBe('Origin');
    });

    it('함수가 거부한 응답도 Vary: Origin 을 달아 캐시가 섞이지 않는다', async () => {
        const res = await send({ origin: (_o, cb) => cb(null, false) }, { origin: ORIGIN });
        expect(res.headers.vary).toBe('Origin');
        expect(res.headers[ACAO]).toBeUndefined();
        expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('옵션 함수가 거부하거나 오류를 낸 응답에도 Vary: Origin 을 단다', async () => {
        const denied = await send((_req, cb) => cb(null, { origin: false }), { origin: ORIGIN });
        expect(denied.headers.vary).toBe('Origin');
        const failed = await send((_req, cb) => cb(new Error('no')), { origin: ORIGIN });
        expect(failed.headers.vary).toBe('Origin');
    });

    it('비슷한 origin 과 null 은 문자열 목록을 통과하지 못한다', async () => {
        for (const origin of [
            'null',
            'https://a.example.evil.test',
            'http://a.example',
            'https://A.example',
            'https://a.example:444',
            'https://a.example/',
        ]) {
            const res = await send({ origin: [ORIGIN], credentials: true }, { origin });
            expect(res.headers[ACAO]).toBeUndefined();
        }
    });

    it('오염된 Object.prototype 의 값을 옵션으로 읽지 않는다', async () => {
        const proto = Object.prototype as Record<string, unknown>;
        proto.credentials = true;
        proto.allowedHeaders = 'x-evil';
        try {
            const res = await send({ origin: true }, { method: 'options', origin: ORIGIN });
            expect(res.headers['access-control-allow-credentials']).toBeUndefined();
            expect(res.headers['access-control-allow-headers']).toBeUndefined();
        } finally {
            delete proto.credentials;
            delete proto.allowedHeaders;
        }
    });
});
