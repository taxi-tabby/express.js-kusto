import * as net from 'node:net';
import * as path from 'node:path';
import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';

/**
 * Express 4 → 5 호환 — **실제 Core 부팅**(라우트 로더 · 기본 전역 미들웨어 · 전역 에러 핸들러)으로
 * Express 5 가 바꾼 의미들이 프레임워크 계약을 깨지 않는지 잰다. 라우트는 `./_routes` 픽스처 폴더에서
 * 실제 로더가 발견한다(폴더 문법 변환까지 함께 검증된다).
 *
 *   1. 기본 query parser 가 'simple' 로 바뀌었다 → Core 가 'extended'(qs) 로 되돌려야 중첩 query
 *      (`filter[name]=a` → `{ filter: { name: 'a' } }`, `list[]=x`)가 Express 4 처럼 파싱된다.
 *      (CRUD 는 평평한 `filter[...]` 키도 받으므로 CRUD 시험만으로는 이 설정이 드러나지 않는다 —
 *      그래서 query 를 그대로 돌려주는 픽스처로 따로 잰다.)
 *   2. body-parser 2 는 본문이 없거나 Content-Type 이 안 맞으면 `req.body` 를 `{}` 로 채우지 않는다
 *      (undefined) → `*_VALIDATED` 는 422, CRUD create 는 4xx 여야 한다(500 아님).
 *   3. path-to-regexp v8 — `..[^name]` 폴더는 `*name` 와일드카드, `req.params.name` 은 `string[]`.
 *   4. `'*'` 문자열 경로는 거부된다 → NOTFOUND 는 `/{*notFound}`, 슬러그 `'*'` 는 `/*wildcard`.
 *   5. `app.listen` 콜백이 listen 오류를 인자로 받는다 → 포트 점유 시 `start()` 는 reject 하고
 *      성공 로그를 찍지 않는다.
 *   6. `res.status()` 가 정수 100–999 밖의 값에 던진다 → 전역 에러 핸들러는 이상한 status 를 500 으로.
 */

const ROUTES_DIR = path.join(__dirname, '_routes');

function mockManagers(fixture: DbFixture): void {
    const manager = {
        // Core 가 쓰는 면
        initialize: jest.fn(async () => {}),
        disconnectAll: jest.fn(async () => {}),
        getStatus: jest.fn(() => ({
            initialized: true,
            connectedDatabases: 1,
            totalDatabases: 1,
            databases: [{ name: 'default', connected: true, generated: true }],
        })),
        // CRUD 가 쓰는 면
        getWrap: (_name: string) => fixture.prisma,
        getClient: async (_name: string) => fixture.prisma,
        getClientSync: (_name: string) => fixture.prisma,
        isConnected: (_name: string) => true,
        getAvailableDatabases: () => ['default'],
        getDatabaseProviders: () => [{ name: 'default', provider: fixture.provider }],
        getProviderForDatabase: (_name: string) => fixture.provider,
        getFieldTypeMap: (_name: string, model: string) => {
            const fs = require('fs');
            const { buildFieldTypeMapFromSchema } = require('@lib/data/database/fieldTypeMap');
            const schemaPath = path.resolve(
                `tests/_fixtures/test-schema.${fixture.provider}.prisma`,
            );
            return buildFieldTypeMapFromSchema(fs.readFileSync(schemaPath, 'utf-8'), model);
        },
        healthCheck: async () => ({ databases: [{ name: 'default', status: 'healthy' }] }),
    };
    jest.doMock('@lib/data/database/prismaManager', () => ({
        __esModule: true,
        prismaManager: manager,
        PrismaManager: { getInstance: () => manager },
    }));
    jest.doMock('@lib/data/database/repositoryManager', () => ({
        __esModule: true,
        repositoryManager: {
            initialize: jest.fn(async () => {}),
            getStatus: jest.fn(() => ({ initialized: true, repositoryCount: 0, repositories: [] })),
            getRepository: (_name: string) => undefined,
            getAllRepositories: () => ({}),
        },
    }));
    const injector = {
        initialize: jest.fn(async () => {}),
        getInjectedModules: () => ({}),
        getInjectedMiddlewares: () => ({}),
        getInjectedMiddleware: (_name: string) => undefined,
        getMiddleware: (_name: string) => undefined,
    };
    jest.doMock('@lib/data/di/dependencyInjector', () => ({
        __esModule: true,
        DependencyInjector: { getInstance: () => injector },
    }));
}

describe('Express 5 호환 (실제 Core 부팅)', () => {
    const OLD_ENV = process.env;
    let fixture: DbFixture;
    let core: any;

    beforeAll(async () => {
        fixture = await bootDbFixture();
    });

    afterAll(async () => {
        await fixture.teardown();
    });

    beforeEach(async () => {
        jest.resetModules();
        process.env = {
            ...OLD_ENV,
            NODE_ENV: 'test',
            AUTO_DOCS: 'false',
            ENABLE_SCHEMA_API: 'false',
        };
        mockManagers(fixture);
        const { Core } = require('@core/bootstrap/Core');
        core = Core.getInstance();
        await core.initialize({ routesPath: ROUTES_DIR });
    });

    afterEach(async () => {
        await truncateAll(fixture);
        process.env = OLD_ENV;
    });

    it("query parser 는 'extended'(qs) — 중첩 키와 [] 배열이 객체·배열로 파싱된다", async () => {
        const res = await request(core.app).get(
            '/query?filter[name]=a&page[size]=2&list[]=x&list[]=y',
        );
        expect(res.status).toBe(200);
        expect(res.body.query).toEqual({
            filter: { name: 'a' },
            page: { size: '2' },
            list: ['x', 'y'],
        });
    });

    it('CRUD index 가 filter[...] · page[...] · sort 를 적용한다', async () => {
        await fixture.prisma.user.createMany({
            data: [
                { id: 'u1', email: 'a@x.com', name: 'alpha' },
                { id: 'u2', email: 'b@x.com', name: 'banana' },
                { id: 'u3', email: 'c@x.com', name: 'zed' },
            ],
        });

        // CRUD 의 offset 페이지네이션은 page[number] 와 page[size] 를 함께 받는다.
        const res = await request(core.app).get(
            '/users?filter[name_like]=a&page[number]=1&page[size]=1&sort=-id',
        );

        expect(res.status).toBe(200);
        expect(res.body.meta.total).toBe(2); // 필터: zed 제외
        expect(res.body.data).toHaveLength(1); // 페이지 크기
        expect(res.body.data[0].id).toBe('u2'); // -id 정렬
    });

    it('Content-Type 없는 POST 를 *_VALIDATED 는 422 로 거절한다 (req.body undefined)', async () => {
        const res = await request(core.app).post('/validated');
        expect(res.status).toBe(422);
    });

    it('Content-Type 없는 POST 를 CRUD create 는 4xx 로 거절한다 (500 아님)', async () => {
        const res = await request(core.app).post('/users');
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
    });

    it('..[^path] 폴더는 와일드카드 — GET /files/a/b/c 의 req.params.path 는 [a,b,c]', async () => {
        const res = await request(core.app).get('/files/a/b/c');
        expect(res.status).toBe(200);
        expect(res.body.path).toEqual(['a', 'b', 'c']);
    });

    it('NOTFOUND 는 마운트 루트와 깊은 경로를 모두 잡는다', async () => {
        const root = await request(core.app).get('/nf');
        expect(root.status).toBe(404);
        expect(root.body.notFound).toBe(true);

        const deep = await request(core.app).post('/nf/x/y');
        expect(deep.status).toBe(404);
        expect(deep.body.notFound).toBe(true);
    });

    it("GET_SLUG(['id','*']) 가 /1/a/b 에 매치한다", async () => {
        const res = await request(core.app).get('/slug/1/a/b');
        expect(res.status).toBe(200);
        expect(res.body.params.id).toBe('1');
        expect(res.body.params.wildcard).toEqual(['a', 'b']);
    });

    it('*_SLUG_VALIDATED_EXACT 의 RegExp 경로는 정확히 한 세그먼트만 매치한다', async () => {
        const hit = await request(core.app).get('/exact/abc');
        expect(hit.status).toBe(200);
        expect(hit.body.data).toEqual({ code: 'abc' });

        const miss = await request(core.app).get('/exact/abc/def');
        expect(miss.status).toBe(404);
    });

    it('정수가 아니거나 범위를 벗어난 에러 status 는 500 JSON:API 로 답한다', async () => {
        const odd = await request(core.app).get('/boom');
        expect(odd.status).toBe(500);
        expect(odd.type).toMatch(/json/);
        expect(odd.body).toHaveProperty('errors');

        const range = await request(core.app).get('/boom/range');
        expect(range.status).toBe(500);
        expect(range.body).toHaveProperty('errors');
    });

    it('포트가 점유돼 있으면 start() 는 reject 하고 성공 로그를 찍지 않는다', async () => {
        const blocker = net.createServer();
        await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
        const port = (blocker.address() as net.AddressInfo).port;

        const { log } = require('@ext/winston');
        const info = jest.spyOn(log, 'Info');
        try {
            await expect(core.start(port, '127.0.0.1')).rejects.toMatchObject({
                code: 'EADDRINUSE',
            });
            const messages = info.mock.calls.map((c: unknown[]) => c[0]);
            expect(messages).not.toContain('Server started successfully');
            // 실패한 서버를 붙들고 있지 않는다 — 다시 start() 할 수 있어야 한다.
            expect(core.server).toBeUndefined();
        } finally {
            info.mockRestore();
            await new Promise<void>((r) => blocker.close(() => r()));
        }
    });
});
