import express from 'express';
import * as http from 'http';
import * as net from 'net';
import { gzipSync } from 'zlib';
import request from 'supertest';
import { AddressInfo } from 'net';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';
import { ExpressRouter } from '@lib/http/routing/expressRouter';
import { defaultGlobalMiddleware } from '@lib/http/routing/globalMiddleware';
import { globalErrorMiddleware } from '@lib/http/routing/frameworkMiddleware';

interface Seen {
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: string;
}

/** 받은 요청을 기록하는 실제 업스트림 서버. */
let seen: Seen[] = [];
let upstream: http.Server;
let target: string;
const servers: http.Server[] = [];

async function listen(server: http.Server): Promise<number> {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
}

beforeAll(async () => {
    const di = DependencyInjector.getInstance() as any;
    di.initialized = true;
    di.modules = {};
    upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            seen.push({
                method: req.method!,
                url: req.url!,
                headers: req.headers,
                body: Buffer.concat(chunks).toString(),
            });
            res.setHeader('x-upstream', '1');
            res.end('ok');
        });
    });
    target = `http://127.0.0.1:${await listen(upstream)}`;
});
beforeEach(() => {
    seen = [];
});
afterAll(async () => {
    for (const server of servers) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
});

function appWith(build: (router: ExpressRouter) => void, ...before: express.RequestHandler[]) {
    const app = express();
    app.use(...defaultGlobalMiddleware({ disableRequestLog: true }), ...before);
    const router = new ExpressRouter();
    build(router);
    app.use(router.build());
    app.use(globalErrorMiddleware);
    return app;
}

/** 원시 소켓으로 요청을 보내고 첫 응답까지 기다린다. */
async function raw(app: express.Express, text: string): Promise<string> {
    const port = await listen(http.createServer(app));
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
        let received = '';
        socket.on('data', (chunk) => {
            received += chunk;
            socket.end();
        });
        socket.on('close', () => resolve(received));
        socket.on('error', reject);
    });
}

describe('본문 경계', () => {
    it('chunked GET 의 본문이 업스트림에서 두 번째 요청이 되지 않는다', async () => {
        const inner = 'GET /admin HTTP/1.1\r\nHost: x\r\n\r\n';
        await raw(
            appWith((r) => r.MIDDLE_PROXY_ROUTE({ target })),
            `GET /a HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n` +
                `${inner.length.toString(16)}\r\n${inner}\r\n0\r\n\r\n`,
        );
        expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([['GET', '/a', inner]]);
    });

    it('Connection 헤더로 Content-Length 를 떼어낼 수 없다', async () => {
        const inner = 'GET /admin HTTP/1.1\r\nHost: x\r\n\r\n';
        await raw(
            appWith((r) => r.MIDDLE_PROXY_ROUTE({ target })),
            `DELETE /a HTTP/1.1\r\nHost: x\r\nConnection: content-length, host\r\nContent-Type: text/plain\r\n` +
                `Content-Length: ${inner.length}\r\n\r\n${inner}`,
        );
        expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([['DELETE', '/a', inner]]);
        expect(seen[0]!.headers.host).toBe('x');
    });

    it('Connection 헤더로 서버가 넣은 헤더를 떼어낼 수 없고, 클라이언트가 보낸 헤더는 지워진다', async () => {
        const app = appWith(
            (r) => r.MIDDLE_PROXY_ROUTE({ target }),
            (req, _res, next) => {
                req.headers['x-user-id'] = 'real';
                next();
            },
        );
        await request(app)
            .get('/a')
            .set('Connection', 'x-user-id, x-hop')
            .set('X-User-Id', 'forged')
            .set('X-Hop', '1');
        expect(seen[0]!.headers['x-user-id']).toBe('real');
        expect(seen[0]!.headers['x-hop']).toBeUndefined();
    });
});

describe('응답 헤더', () => {
    it('업스트림의 Vary 가 CORS 의 Vary: Origin 을 지우지 않는다', async () => {
        const cached = http.createServer((_req, res) => {
            res.setHeader('Vary', 'Accept-Encoding, b@d name');
            res.end('ok');
        });
        const url = `http://127.0.0.1:${await listen(cached)}`;
        const res = await request(appWith((r) => r.MIDDLE_PROXY_ROUTE({ target: url })))
            .get('/a')
            .set('Origin', 'https://denied.example');
        expect(res.headers.vary).toBe('Origin, Accept-Encoding, b@d name');
    });
});

describe('본문 전달', () => {
    it('JSON 본문을 받은 바이트 그대로 보낸다', async () => {
        const body = '{ "id": 12345678901234567890,  "a": 1.0 }';
        await request(appWith((r) => r.MIDDLE_PROXY_ROUTE({ target })))
            .post('/hook')
            .set('Content-Type', 'application/json')
            .send(body);
        expect(seen[0]!.body).toBe(body);
    });

    it.each([
        ['최상위', '{"role":"user","role":"admin"}', '{"role":"admin"}'],
        ['중첩', '{"a":[{"r":1,"\\u0072":2}]}', '{"a":[{"r":2}]}'],
    ])('중복 키(%s)가 든 본문은 미들웨어가 본 값으로 보낸다', async (_name, body, forwarded) => {
        await request(appWith((r) => r.MIDDLE_PROXY_ROUTE({ target })))
            .post('/hook')
            .set('Content-Type', 'application/json')
            .send(body);
        expect(seen[0]!.body).toBe(forwarded);
    });

    it('문자열 값 안의 따옴표와 콜론은 중복 키로 보지 않는다', async () => {
        const body = '{ "a": "\\"a\\": 1", "b" : ["a:", {"a": ""}] }';
        await request(appWith((r) => r.MIDDLE_PROXY_ROUTE({ target })))
            .post('/hook')
            .set('Content-Type', 'application/json')
            .send(body);
        expect(seen[0]!.body).toBe(body);
    });

    it('미들웨어가 바꾼 본문은 바뀐 값으로 보낸다', async () => {
        const app = appWith(
            (r) => r.MIDDLE_PROXY_ROUTE({ target }),
            (req, _res, next) => {
                req.body.tenant = 't1';
                next();
            },
        );
        await request(app).post('/hook').send({ a: 1 });
        expect(seen[0]!.body).toBe('{"a":1,"tenant":"t1"}');
    });

    it('폼 본문도 받은 그대로 보낸다', async () => {
        await request(appWith((r) => r.MIDDLE_PROXY_ROUTE({ target })))
            .post('/form')
            .type('form')
            .send('b=x+y&a[]=1&a[]=2');
        expect(seen[0]!.body).toBe('b=x+y&a[]=1&a[]=2');
    });

    it('파서가 압축을 푼 본문에 content-encoding 을 남기지 않는다', async () => {
        const app = appWith((r) => r.MIDDLE_PROXY_ROUTE({ target }));
        const req = request(app)
            .post('/gz')
            .set('Content-Type', 'application/json')
            .set('Content-Encoding', 'gzip');
        req.serialize((value) => value as unknown as string);
        await req.send(gzipSync('{"a":1}') as unknown as object);
        expect(seen[0]!.headers['content-encoding']).toBeUndefined();
        expect(seen[0]!.body).toBe('{"a":1}');
    });
});

describe('target 과 경로', () => {
    it.each(['http://up.test/base', 'http://up.test/?q=1', 'ftp://up.test'])(
        '%s 는 등록할 때 던진다',
        (bad) => {
            expect(() => new ExpressRouter().MIDDLE_PROXY_ROUTE({ target: bad })).toThrow(
                /\[proxyMiddleware\]/,
            );
        },
    );

    it('자격증명이 든 target 은 비밀번호를 노출하지 않고 던진다', () => {
        let message = '';
        try {
            new ExpressRouter().MIDDLE_PROXY_ROUTE({ target: 'http://bob:hunter2@up.test' });
        } catch (error) {
            message = (error as Error).message;
        }
        expect(message).toContain('credentials');
        expect(message).not.toContain('hunter2');
    });

    it('path 는 고정 경로에 달리고 체이닝된다', async () => {
        const app = appWith((r) =>
            r
                .MIDDLE_PROXY_ROUTE({ target, path: '/api' })
                .GET((_req, res) => void res.send('own'), { path: '/other' }),
        );
        await request(app).get('/api/x?y=1');
        expect(seen.map((s) => s.url)).toEqual(['/x?y=1']);
        expect((await request(app).get('/other')).text).toBe('own');
        expect(seen).toHaveLength(1);
    });

    it.each([
        '/pub/../admin',
        '/pub/%2e%2E/admin',
        '/pub/..%2fadmin',
        '/pub/..\\admin',
        '/pub/..;/admin',
        '/pub/..;a=b/admin',
        '/pub/%2e%2e%3bx/admin',
        '/pub/%252e%252e/admin',
        '/pub/..%25252fadmin',
        '/pub#/../admin',
        '/pub/%25%32%65%25%32%65/admin',
        '/pub/..%25%32%66admin',
        '/pub/%25%32%35%32%65./admin',
    ])('점 세그먼트 %s 는 400 으로 거절한다', async (path) => {
        const answer = await raw(
            appWith((r) => r.MIDDLE_PROXY_ROUTE({ target })),
            `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`,
        );
        expect(answer).toMatch(/^HTTP\/1\.1 400 /);
        expect(seen).toEqual([]);
    });

    it('끝없이 겹쳐 인코딩한 경로는 다 풀어 보지 않고 거절한다', async () => {
        const encode = (text: string) =>
            [...text].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('');
        const nested = Array.from({ length: 6 }).reduce<string>((text) => encode(text), 'a');
        const answer = await raw(
            appWith((r) => r.MIDDLE_PROXY_ROUTE({ target })),
            `GET /pub/${nested} HTTP/1.1\r\nHost: x\r\n\r\n`,
        );
        expect(answer).toMatch(/^HTTP\/1\.1 400 /);
        expect(seen).toEqual([]);
    });

    it('pathRewrite 가 만들어 낸 점 세그먼트도 거절한다', async () => {
        const answer = await raw(
            appWith((r) => r.MIDDLE_PROXY_ROUTE({ target, pathRewrite: { '^/v1': '/public/' } })),
            'GET /v1../secret HTTP/1.1\r\nHost: x\r\n\r\n',
        );
        expect(answer).toMatch(/^HTTP\/1\.1 400 /);
        expect(seen).toEqual([]);
    });

    it('이름에 점이 든 경로와 쿼리의 .. 는 그대로 보낸다', async () => {
        await raw(
            appWith((r) => r.MIDDLE_PROXY_ROUTE({ target })),
            'GET /a..b;v=1/.well-known/100%25?next=/../x HTTP/1.1\r\nHost: x\r\n\r\n',
        );
        expect(seen[0]!.url).toBe('/a..b;v=1/.well-known/100%25?next=/../x');
    });

    it('absolute-form 요청에서는 경로와 쿼리만 보낸다', async () => {
        await raw(
            appWith((r) => r.MIDDLE_PROXY_ROUTE({ target })),
            'GET http://evil.test/x?y=1 HTTP/1.1\r\nHost: x\r\n\r\n',
        );
        expect(seen[0]!.url).toBe('/x?y=1');
    });
});

it('development 가 아니면 실패 원인을 응답에 싣지 않는다', async () => {
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = 'staging';
    try {
        const res = await request(
            appWith((r) =>
                r.MIDDLE_PROXY_ROUTE({
                    target,
                    pathRewrite: () => {
                        throw new Error('internal rule 7');
                    },
                }),
            ),
        ).get('/x');
        expect(res.status).toBe(502);
        expect(JSON.stringify(res.body)).not.toContain('internal rule 7');
    } finally {
        process.env.NODE_ENV = saved;
    }
});

it('onProxyRes 가 던지면 502 로 답한다', async () => {
    const res = await request(
        appWith((r) =>
            r.MIDDLE_PROXY_ROUTE({
                target,
                onProxyRes: () => {
                    throw new Error('hook failed');
                },
            }),
        ),
    ).get('/a');
    expect(res.status).toBe(502);
    expect(res.headers['x-upstream']).toBeUndefined();
});

it('STATIC 의 path 는 그 경로 아래에서만 파일을 준다', async () => {
    const app = appWith((r) => r.STATIC(__dirname, { path: '/assets', index: false }));
    expect((await request(app).get('/assets/proxy.test.ts')).status).toBe(200);
    expect((await request(app).get('/proxy.test.ts')).status).toBe(404);
});
