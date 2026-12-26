import express from 'express';
import request from 'supertest';
import { log } from '@ext/winston';
import { defaultGlobalMiddleware, resolveCorsWhitelist } from '@lib/http/routing/globalMiddleware';

describe('defaultGlobalMiddleware — 정책 스택', () => {
    it('기본은 helmet/cors/cookie/body.json/body.urlencoded/log = 6개', () => {
        const stack = defaultGlobalMiddleware();
        expect(stack).toHaveLength(6);
        expect(stack.every((m) => typeof m === 'function')).toBe(true);
        // 모두 일반 미들웨어(에러 핸들러 아님) — arity !== 4
        // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
        expect(stack.every((m) => (m as Function).length !== 4)).toBe(true);
    });

    it('disableRequestLog 면 로깅 미들웨어를 빼 5개', () => {
        expect(defaultGlobalMiddleware({ disableRequestLog: true })).toHaveLength(5);
    });

    it('cookieSecret 을 주면 서명 쿠키를 확인한다', async () => {
        const app = express();
        app.use(defaultGlobalMiddleware({ disableRequestLog: true, cookieSecret: ['new', 'old'] }));
        app.get('/set', (_req, res) => void res.cookie('a', '1', { signed: true }).end());
        app.get('/get', (req, res) => void res.json([req.cookies, req.signedCookies]));
        const cookie = (await request(app).get('/set')).headers['set-cookie']![0]!.split(';')[0]!;

        const res = await request(app).get('/get').set('Cookie', `${cookie}; b=s:1.forged`);

        expect(res.body).toEqual([{}, { a: '1', b: false }]);
    });

    it('본문은 기본 1mb 까지 받고, 넘으면 413 이다. bodyLimit 으로 올릴 수 있다', async () => {
        const send = async (bytes: number, bodyLimit?: string) => {
            const app = express();
            app.use(
                defaultGlobalMiddleware({
                    disableRequestLog: true,
                    ...(bodyLimit !== undefined && { bodyLimit }),
                }),
            );
            app.post('/', (_req, res) => {
                res.json({ ok: true });
            });
            const { globalErrorMiddleware } = require('@lib/http/routing/frameworkMiddleware');
            app.use(globalErrorMiddleware);
            return (
                await request(app)
                    .post('/')
                    .send({ text: 'a'.repeat(bytes) })
            ).status;
        };
        const mb = 1024 * 1024;
        expect(await send(mb - 100)).toBe(200);
        expect(await send(mb + 1)).toBe(413);
        expect(await send(mb + 1, '2mb')).toBe(200);
    });
});

describe('resolveCorsWhitelist — env 파싱', () => {
    const ORIG = process.env.CORS_WHITELIST;
    afterEach(() => {
        process.env.CORS_WHITELIST = ORIG;
    });

    it('명시 인자 우선', () => {
        expect(resolveCorsWhitelist(['https://a.com'])).toEqual(['https://a.com']);
    });
    it('문자열을 주면 목록으로 읽는다. 앞부분만 같은 origin 은 통과하지 못한다', async () => {
        const corsWhitelist = 'https://app.example.com' as unknown as string[];
        expect(resolveCorsWhitelist(corsWhitelist)).toEqual(['https://app.example.com']);
        const app = express();
        app.use(defaultGlobalMiddleware({ disableRequestLog: true, corsWhitelist }));
        const res = await request(app).get('/').set('Origin', 'https://app.example.co');
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
    it('거부한 origin 은 제어 문자를 빼고 짧게 적는다', async () => {
        const warn = jest.spyOn(log, 'Warn').mockImplementation(() => log);
        try {
            const app = express();
            app.use(defaultGlobalMiddleware({ disableRequestLog: true, corsWhitelist: [] }));
            await request(app)
                .get('/')
                .set('Origin', `\x9b2J${'a'.repeat(5000)}`);
            const message = String(warn.mock.calls[0]![0]);
            expect(message).toContain('CORS blocked: ?2Jaaa');
            expect(message.length).toBeLessThan(250);
        } finally {
            warn.mockRestore();
        }
    });
    it('JSON 배열 형식', () => {
        process.env.CORS_WHITELIST = '["https://a.com","https://b.com"]';
        expect(resolveCorsWhitelist()).toEqual(['https://a.com', 'https://b.com']);
    });
    it('콤마 구분 형식', () => {
        process.env.CORS_WHITELIST = 'https://a.com, https://b.com';
        expect(resolveCorsWhitelist()).toEqual(['https://a.com', 'https://b.com']);
    });
    it('미설정이면 빈 배열', () => {
        delete process.env.CORS_WHITELIST;
        expect(resolveCorsWhitelist()).toEqual([]);
    });
});
