import * as fs from 'node:fs';
import * as path from 'node:path';
import express, { Express } from 'express';
import request from 'supertest';

/**
 * 폴더 트리 등록 순서와 폴더 middleware.ts 의 범위.
 * 같은 폴더를 개발 모드(실제 파일)와 빌드 모드(생성된 라우트 맵)로 각각 올려 같은 답을 확인한다.
 */
const TREE = path.join(__dirname, '_fixtures', 'tree');

/** `generate-routes-map.js` 가 만드는 맵과 같은 모양을 픽스처 폴더에서 만든다. */
function buildRouteMap(): Record<string, Record<string, unknown>> {
    const map = {
        routesMap: {} as Record<string, unknown>,
        middlewaresMap: {} as Record<string, unknown>,
        directoryStructure: {} as Record<string, string[]>,
    };
    const walk = (dir: string, virtual: string): void => {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
        map.directoryStructure[virtual] = dirs;
        for (const e of entries) {
            if (e.name === 'route.ts')
                map.routesMap[virtual] = require(path.join(dir, e.name)).default;
            if (e.name === 'middleware.ts')
                map.middlewaresMap[virtual] = require(path.join(dir, e.name)).default;
        }
        for (const d of dirs)
            walk(path.join(dir, d), virtual === '/' ? `/${d}` : `${virtual}/${d}`);
    };
    walk(TREE, '/');
    return map;
}

describe.each(['개발 모드', '빌드 모드'])('폴더 트리 라우팅 (%s)', (mode) => {
    const OLD_ENV = process.env;
    let app: Express;

    beforeAll(async () => {
        jest.resetModules();
        process.env = { ...OLD_ENV, NODE_ENV: 'test' };
        delete process.env.WEBPACK_BUILD;
        jest.doMock('@lib/data/di/dependencyInjector', () => ({
            DependencyInjector: { getInstance: () => ({ getInjectedModules: () => ({}) }) },
        }));
        const loadRoutes = require('@lib/http/routing/loadRoutes_V6_Clean').default;
        app = express();
        if (mode === '빌드 모드') {
            const map = buildRouteMap();
            process.env.WEBPACK_BUILD = 'true';
            await loadRoutes(app, undefined, async () => map);
        } else {
            await loadRoutes(app, TREE);
        }
    });

    afterAll(() => {
        process.env = OLD_ENV;
        jest.dontMock('@lib/data/di/dependencyInjector');
    });

    it('고정 폴더 /users/me 가 동적 폴더 /users/:userId 보다 먼저 답한다', async () => {
        expect((await request(app).get('/users/me')).body.from).toBe('me');
        expect((await request(app).get('/users/5')).body).toEqual({ from: 'user-id', userId: '5' });
    });

    it('같은 깊이에서 고정 → 동적 → 와일드카드 순으로 답한다', async () => {
        expect((await request(app).get('/files/new')).body).toEqual({ from: 'file-new' });
        expect((await request(app).get('/files/7')).body).toEqual({ from: 'file-id', id: '7' });
        expect((await request(app).get('/files/a/b')).body).toEqual({
            from: 'wildcard',
            rest: ['a', 'b'],
        });
    });

    it('와일드카드 폴더 아래의 폴더도 닿고, 양쪽의 가드와 에러 핸들러가 적용된다', async () => {
        expect((await request(app).get('/files/a/b/raw')).body).toEqual({
            from: 'raw',
            rest: ['a', 'b'],
        });
        expect((await request(app).get('/files/a/b/raw/2')).body).toEqual({
            from: 'raw-part',
            rest: ['a', 'b'],
            part: '2',
        });
        for (const [guard, status] of [
            ['files', 403],
            ['raw', 401],
        ] as const) {
            const res = await request(app).get('/files/a/b/raw').set('x-block', guard);
            expect([res.status, res.body]).toEqual([status, { guard }]);
        }
        expect((await request(app).get('/files/a/b/raw/boom')).body).toEqual({
            handledBy: 'files',
        });
    });

    it('폴더의 route.ts 는 자식 폴더 뒤에 온다 (루트 NOTFOUND 가 [page] 를 가리지 않는다)', async () => {
        expect((await request(app).get('/about')).body).toEqual({ from: 'page', page: 'about' });
        expect((await request(app).get('/')).body).toEqual({ from: 'root' });
        const missing = await request(app).get('/a/b/c');
        expect(missing.status).toBe(404);
        expect(missing.body).toEqual({ from: 'root-notfound' });
    });

    it('부모 폴더의 파라미터가 자식 라우트에 보인다', async () => {
        expect((await request(app).get('/users/5/posts')).body).toEqual({
            from: 'posts',
            userId: '5',
        });
    });

    it('폴더 middleware.ts 는 요청마다 한 번만, 부모부터, 폴더 기준 경로로 실행된다', async () => {
        const res = await request(app).get('/users/5/manifest');
        expect(res.body).toEqual({
            from: 'users-manifest',
            id: '5',
            trace: ['root', 'users /5/manifest', 'users-id 5'],
        });
    });

    it('형제 폴더의 middleware.ts 는 실행되지 않는다', async () => {
        expect((await request(app).get('/users/me')).body.trace).toEqual(['root', 'users /me']);
    });

    it('폴더 가드는 route.ts 가 없는 하위 경로도 막는다', async () => {
        for (const url of ['/admin', '/admin/other', '/admin/reports']) {
            const res = await request(app).get(url);
            expect([url, res.status, res.body]).toEqual([url, 401, { guard: 'admin' }]);
        }
    });

    it('폴더 가드가 보는 req.path 는 하위 라우트의 깊이와 무관하게 폴더 기준이다', async () => {
        const res = await request(app).get('/api/admin/users');
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ guard: 'api', path: '/admin/users' });
    });

    it('폴더의 4-인자 에러 핸들러는 그 폴더와 하위의 오류만 받는다', async () => {
        expect((await request(app).get('/users/a/b/boom')).body).toEqual({ handledBy: 'users' });
        // /users/me 의 오류를 형제 [userId] 폴더의 핸들러가 가로채지 않는다.
        expect((await request(app).get('/users/me/boom')).body).toEqual({ handledBy: 'users' });
    });
});
