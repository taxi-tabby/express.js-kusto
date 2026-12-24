import request from 'supertest';
import express, { Request, Response, NextFunction } from 'express';
import { kustoInitMiddleware, globalErrorMiddleware } from '@lib/http/routing/frameworkMiddleware';
import { clientIpMiddleware } from '@lib/http/routing/clientIpMiddleware';

/**
 * 실제 런타임의 전역 미들웨어 합성을 end-to-end 로 검증한다.
 * Core 소유 필수(kustoInit · clientIp · 전역 에러 핸들러) + app 정책 스택
 * (src/app/routes/middleware.ts = defaultGlobalMiddleware: helmet/CORS/cookie/body/log)을
 * Core 와 동일한 순서로 조립한다.
 *
 * 운영 미들웨어 체인 자체를 통과시키는 유일한 테스트(test-app.ts 는 라우팅·CRUD 만 검증).
 */

const ORIGINAL_ENV = { ...process.env };

/** app 의 정책 스택(middleware.ts = defaultGlobalMiddleware). import 시점에 env 반영. */
function loadPolicyStack(): express.RequestHandler[] {
    const mod = require('@app/routes/middleware');
    return (mod.default ?? mod) as express.RequestHandler[];
}

/**
 * Core 와 동일한 순서로 합성: [kustoInit, clientIp] + 정책 스택 + 라우트 + [전역 에러 핸들러].
 */
function buildAppWithRealMiddleware(): express.Express {
    const pre = [kustoInitMiddleware, clientIpMiddleware, ...loadPolicyStack()];
    const errs = [globalErrorMiddleware];

    const app = express();
    // Core.ts 와 같은 값이어야 한다(`trustProxy` 켜짐 → 홉 1). `true`(= 전부 신뢰)면 proxy-addr 가
    // XFF 의 **가장 왼쪽**(= 요청자가 보낸 값)을 고르므로, 신뢰 모델이 기대는 "가장 오른쪽" 성질을
    // 이 하네스에서 잴 수 없다.
    app.set('trust proxy', 1);
    pre.forEach((m) => app.use(m));

    app.get('/echo', (req: Request, res: Response) => {
        res.json({
            hasKusto: !!req.kusto,
            ip: req.ip,
            cookies: req.cookies ?? null,
        });
    });

    app.post('/echo-body', (req: Request, res: Response) => {
        res.json({ body: req.body });
    });

    app.get('/boom', (_req: Request, _res: Response, _next: NextFunction) => {
        // 민감 정보(연결 문자열)를 담은 에러를 던져 redaction 파이프라인을 검증한다.
        throw new Error('connect failed: postgres://admin:s3cr3t@db.internal:5432/prod');
    });

    errs.forEach((e) => app.use(e));
    return app;
}

describe('전역 미들웨어 스택 (실제 middleware.ts) 통합', () => {
    afterEach(() => {
        process.env = { ...ORIGINAL_ENV };
        jest.resetModules();
    });

    it('helmet 보안 헤더를 응답에 부착한다', async () => {
        const app = buildAppWithRealMiddleware();
        const res = await request(app).get('/echo');
        expect(res.status).toBe(200);
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['content-security-policy']).toBeDefined();
    });

    it('kusto 초기화 미들웨어가 req.kusto 를 채운다', async () => {
        const app = buildAppWithRealMiddleware();
        const res = await request(app).get('/echo');
        expect(res.body.hasKusto).toBe(true);
    });

    it('clientIp 미들웨어가 req.ip 를 채운다 (XFF 한 항목)', async () => {
        const app = buildAppWithRealMiddleware();
        const res = await request(app).get('/echo').set('X-Forwarded-For', '203.0.113.7');
        expect(typeof res.body.ip).toBe('string');
        expect(res.body.ip).toBe('203.0.113.7');
    });

    // 신뢰 모델의 근거: `trust proxy = 1` 이면 XFF 의 **가장 오른쪽**(= 가장 가까운 프록시가 덧붙인
    // 값)이 선택되고, 요청자가 앞에 끼워 넣은 값은 선택되지 않는다.
    it('trust proxy = 1 은 XFF 의 가장 오른쪽을 고른다 — 요청자가 앞에 끼운 값이 아니다', async () => {
        const app = buildAppWithRealMiddleware();
        const res = await request(app)
            .get('/echo')
            .set('X-Forwarded-For', '203.0.113.7, 198.51.100.9');
        expect(res.body.ip).toBe('198.51.100.9');
        expect(res.body.ip).not.toBe('203.0.113.7');
    });

    it('TRUSTED_CLIENT_IP_HEADER 미설정이면 CF-Connecting-IP 는 req.ip 가 되지 않는다', async () => {
        delete process.env.TRUSTED_CLIENT_IP_HEADER;
        const app = buildAppWithRealMiddleware();
        const res = await request(app).get('/echo').set('CF-Connecting-IP', '203.0.113.7');
        expect(res.status).toBe(200);
        expect(res.body.ip).not.toBe('203.0.113.7');
    });

    it('TRUSTED_CLIENT_IP_HEADER=x-real-ip 면 X-Real-IP 값이 req.ip 다', async () => {
        process.env.TRUSTED_CLIENT_IP_HEADER = 'x-real-ip';
        const app = buildAppWithRealMiddleware();
        const res = await request(app)
            .get('/echo')
            .set('X-Real-IP', '198.51.100.23')
            .set('X-Forwarded-For', '203.0.113.7');
        expect(res.body.ip).toBe('198.51.100.23');
    });

    it('trust proxy 가 켜져도 XFF 가 주소가 아니면 req.ip 는 소켓 주소다', async () => {
        delete process.env.TRUSTED_CLIENT_IP_HEADER;
        const app = buildAppWithRealMiddleware();
        const res = await request(app).get('/echo').set('X-Forwarded-For', 'not-an-ip');
        expect(['127.0.0.1', '::1']).toContain(res.body.ip);
    });

    it('요청 로그는 응답이 끝난 뒤 상태 코드와 소요 시간을 한 줄로 남긴다', async () => {
        const { log } = require('@ext/winston');
        const spy = jest.spyOn(log, 'Footwalk').mockImplementation(() => log);
        const app = buildAppWithRealMiddleware();
        app.get('/x', (_req: Request, res: Response) => {
            res.status(200).json({ ok: true });
        });
        await request(app).get('/x');
        // 응답이 flush 된 뒤 finish 이벤트가 로그를 쓴다.
        await new Promise((r) => setImmediate(r));
        const lines = spy.mock.calls.map((c) => String(c[0]));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/\[GET\] i\[.*\] \/x 200 \d+ms/);
        spy.mockRestore();
    });

    it('클라이언트가 응답 전에 끊으면 보내지 않은 상태 코드 대신 aborted 로 표시한다', async () => {
        const { log } = require('@ext/winston');
        // 시간이 아니라 사건을 기다린다: 요청이 서버에 닿은 뒤 끊고, 로그가 남을 때까지.
        let logged!: () => void;
        const logWritten = new Promise<void>((resolve) => (logged = resolve));
        const spy = jest.spyOn(log, 'Footwalk').mockImplementation(() => {
            logged();
            return log;
        });
        const app = buildAppWithRealMiddleware();
        let arrived!: () => void;
        const requestArrived = new Promise<void>((resolve) => (arrived = resolve));
        app.get('/slow', () => arrived()); // 응답하지 않는다
        const server = app.listen(0);
        try {
            const port = (server.address() as import('net').AddressInfo).port;
            const req = require('http').get({ port, path: '/slow' });
            req.on('error', () => undefined);
            await requestArrived;
            req.destroy();
            await logWritten;
        } finally {
            server.close();
        }
        const lines = spy.mock.calls.map((c) => String(c[0]));
        expect(lines.some((l) => /\/slow aborted \d+ms/.test(l))).toBe(true);
        spy.mockRestore();
    });

    it('cookie-parser 가 Cookie 헤더를 파싱한다', async () => {
        const app = buildAppWithRealMiddleware();
        const res = await request(app).get('/echo').set('Cookie', 'session=abc123');
        expect(res.body.cookies?.session).toBe('abc123');
    });

    it('body-parser 가 application/vnd.api+json 본문을 파싱한다', async () => {
        const app = buildAppWithRealMiddleware();
        const payload = { data: { type: 'widgets', attributes: { name: 'x' } } };
        const res = await request(app)
            .post('/echo-body')
            .set('Content-Type', 'application/vnd.api+json')
            .send(JSON.stringify(payload));
        expect(res.status).toBe(200);
        expect(res.body.body).toEqual(payload);
    });

    it('CORS 화이트리스트에 없는 Origin 은 ACAO 헤더를 받지 못한다', async () => {
        const app = buildAppWithRealMiddleware();
        const res = await request(app).get('/echo').set('Origin', 'http://evil.example.com');
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('전역 에러 핸들러가 JSON:API 형태로 응답하고 연결 문자열을 redaction 한다', async () => {
        const app = buildAppWithRealMiddleware();
        const res = await request(app).get('/boom');
        expect(res.status).toBe(500);
        // JSON:API 에러 봉투
        expect(Array.isArray(res.body.errors)).toBe(true);
        // 원본 연결 문자열이 응답으로 새어나가지 않아야 한다.
        const serialized = JSON.stringify(res.body);
        expect(serialized).not.toContain('postgres://admin:s3cr3t@db.internal:5432/prod');
        expect(serialized).not.toContain('s3cr3t');
    });
});
