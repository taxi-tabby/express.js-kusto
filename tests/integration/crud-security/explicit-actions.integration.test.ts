import { bootDbFixture, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock } from '../_shared/test-app';

/** 무엇을 여는지 적지 않은 `CRUD()` 는 부팅되지 않는다 — 한 줄로 삭제까지 열리지 않게. */
describe('CRUD 액션 명시 (통합)', () => {
    let fixture: DbFixture;

    beforeAll(async () => {
        fixture = await bootDbFixture();
        applyPrismaManagerMock(fixture);
    });
    afterAll(async () => {
        await fixture.teardown();
    });

    function routesOf(...options: any[]): string[] {
        const { ExpressRouter } = require('@lib/http/routing/expressRouter');
        const router = new ExpressRouter();
        router.CRUD('default', 'Post', ...options);
        return router
            .build()
            .stack.filter((layer: any) => layer.route)
            .map((layer: any) => `${Object.keys(layer.route.methods)[0]} ${layer.route.path}`);
    }

    it.each([
        ['옵션 없음', []],
        ['빈 옵션', [{}]],
        ['다른 옵션만', [{ scope: () => ({ published: true }) }]],
        ['값이 undefined', [{ only: undefined, except: undefined }]],
    ])('%s 이면 모델과 고칠 방법을 알리며 던진다', (_name, options) => {
        expect(() => routesOf(...options)).toThrow(/default\.Post.*only.*except/s);
    });

    it('only 에 적은 액션만 열린다', () => {
        expect(
            routesOf({ serialize: 'all', only: ['index', 'show'] }).every((r) =>
                r.startsWith('get '),
            ),
        ).toBe(true);
        expect(
            routesOf({ serialize: 'all', only: ['create'], allowedAttributes: ['title'] }),
        ).toEqual(['post /', 'post /atomic']);
    });

    it('except 는 빈 목록이어도 명시한 것이다 — 모두 연다', () => {
        expect(routesOf({ serialize: 'all', except: [], allowedAttributes: 'all' })).toEqual(
            expect.arrayContaining(['get /', 'post /', 'patch /:id', 'delete /:id']),
        );
        expect(
            routesOf({ serialize: 'all', except: ['destroy'], allowedAttributes: 'all' }),
        ).not.toContain('delete /:id');
    });
});
