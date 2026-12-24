import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const JSON_API = 'application/vnd.api+json';
const ATOMIC = 'application/vnd.api+json; ext="https://jsonapi.org/ext/atomic"';

/**
 * `only` / `except` 로 끈 액션은 **어떤 경로로도** 실행되지 않아야 한다.
 * `/atomic` 과 관계 라우트는 별도 액션이 아니라 create/update/destroy/show 의 다른 입구다.
 */
describe('CRUD 라우트 노출 범위 (통합)', () => {
    let fixture: DbFixture;

    beforeAll(async () => {
        fixture = await bootDbFixture();
        applyPrismaManagerMock(fixture);
    });
    afterAll(async () => {
        await fixture.teardown();
    });
    afterEach(async () => {
        await truncateAll(fixture);
    });
    beforeEach(async () => {
        await fixture.prisma.user.create({
            data: {
                id: 'u1',
                email: 'a@a.com',
                name: 'Alice',
                posts: { create: [{ id: 'p1', title: 'Hello' }] },
            },
        });
        await fixture.prisma.user.create({ data: { id: 'u2', email: 'b@b.com', name: 'Bob' } });
        await fixture.prisma.comment.create({
            data: { id: 'c1', body: 'hi', postId: 'p1', authorId: 'u1' },
        });
    });

    const addPost = {
        op: 'add',
        data: { type: 'post', attributes: { id: 'px', title: 'X', authorId: 'u1' } },
    };
    const updatePost = {
        op: 'update',
        ref: { type: 'post', id: 'p1' },
        data: { type: 'post', id: 'p1', attributes: { title: 'Changed' } },
    };
    const removePost = { op: 'remove', ref: { type: 'post', id: 'p1' } };

    function atomic(app: any, operations: unknown) {
        return request(app)
            .post('/posts/atomic')
            .set('Content-Type', ATOMIC)
            .send(JSON.stringify({ 'atomic:operations': operations }));
    }

    describe("only: ['index', 'show'] (읽기 전용)", () => {
        const options = { only: ['index', 'show'] };

        it('POST /atomic 으로 쓸 수 없다', async () => {
            const app = buildTestApp(fixture, options);
            const res = await atomic(app, [addPost]);
            expect(res.status).toBe(404);
            expect(await fixture.prisma.post.findUnique({ where: { id: 'px' } })).toBeNull();
        });

        it.each(['post', 'patch', 'delete'] as const)(
            '%s /:id/relationships/:relation 으로 관계를 바꿀 수 없다',
            async (method) => {
                const app = buildTestApp(fixture, options);
                const res = await request(app)
                    [method]('/posts/p1/relationships/author')
                    .set('Content-Type', JSON_API)
                    .send(JSON.stringify({ data: { type: 'user', id: 'u2' } }));
                expect(res.status).toBe(404);
                const row = await fixture.prisma.post.findUnique({ where: { id: 'p1' } });
                expect(row.authorId).toBe('u1');
            },
        );

        it('관계 읽기는 show 의 일부라 그대로 동작한다', async () => {
            const app = buildTestApp(fixture, options);
            const related = await request(app).get('/posts/p1/author');
            expect(related.status).toBe(200);
            expect(related.body.data.id).toBe('u1');
            const linkage = await request(app).get('/posts/p1/relationships/author');
            expect(linkage.status).toBe(200);
            expect(linkage.body.data.id).toBe('u1');
        });
    });

    it("show 가 꺼져 있으면(only: ['index']) 관계 읽기 라우트도 없다", async () => {
        const app = buildTestApp(fixture, { only: ['index'] });
        expect((await request(app).get('/posts/p1/author')).status).toBe(404);
        expect((await request(app).get('/posts/p1/relationships/author')).status).toBe(404);
    });

    it("except: ['update'] 이면 관계 변경 라우트가 없다", async () => {
        const app = buildTestApp(fixture, { except: ['update'] });
        const res = await request(app)
            .patch('/posts/p1/relationships/author')
            .set('Content-Type', JSON_API)
            .send(JSON.stringify({ data: { type: 'user', id: 'u2' } }));
        expect(res.status).toBe(404);
        const row = await fixture.prisma.post.findUnique({ where: { id: 'p1' } });
        expect(row.authorId).toBe('u1');
    });

    it.each([
        ['destroy', ['create', 'update'], removePost],
        ['update', ['create', 'destroy'], updatePost],
        ['create', ['update', 'destroy'], addPost],
    ])(
        '/atomic 은 꺼진 액션(%s)의 작업을 403 으로 거부하고 배치 전체를 쓰지 않는다',
        async (_disabled, only, forbidden) => {
            const app = buildTestApp(fixture, { only });
            // 같은 배치의 앞선 허용 작업도 저장되면 안 된다.
            const allowed = [addPost, updatePost, removePost].filter((op) => op !== forbidden);
            const res = await atomic(app, [allowed[0], forbidden]);
            expect(res.status).toBe(403);
            expect(res.body.errors[0].code).toBe('OPERATION_NOT_ALLOWED');
            const rows = await fixture.prisma.post.findMany();
            expect(rows).toEqual([expect.objectContaining({ id: 'p1', title: 'Hello' })]);
        },
    );

    it('atomic: false 면 쓰기 액션이 켜져 있어도 /atomic 라우트가 없다', async () => {
        const app = buildTestApp(fixture, { atomic: false });
        expect((await atomic(app, [addPost])).status).toBe(404);
        expect(await fixture.prisma.post.findUnique({ where: { id: 'px' } })).toBeNull();
    });

    it('softDelete 를 켜지 않은 모델에는 recover 라우트가 없다', async () => {
        const app = buildTestApp(fixture);
        const res = await request(app).post('/posts/p1/recover');
        expect(res.status).toBe(404);
        expect(res.body.errors).toBeUndefined();
    });
});
