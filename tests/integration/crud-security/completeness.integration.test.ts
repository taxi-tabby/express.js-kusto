import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const JSON_API = 'application/vnd.api+json';
const PAGE = 'page[number]=1&page[size]=10';
const SOFT = { softDelete: { enabled: true, field: 'deletedAt' } };

/** CRUD 의 덜 끝난 부분들: 쓰기 입력, 범위(scope), 훅 반환값, 응답 모양, 페이지 링크. */
describe('CRUD 완성도 (통합)', () => {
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
        const { prisma } = fixture;
        await prisma.user.create({ data: { id: 'u1', email: 'a@a.com', name: 'Alice' } });
        await prisma.user.create({ data: { id: 'u2', email: 'b@b.com', name: 'Bob' } });
        await prisma.post.create({
            data: { id: 'p1', title: 'Hello', content: 'secret-a', authorId: 'u1' },
        });
        await prisma.post.create({
            data: { id: 'p2', title: 'World', content: 'secret-b', authorId: 'u2' },
        });
        await prisma.comment.create({
            data: { id: 'c1', body: 'nice', postId: 'p1', authorId: 'u2' },
        });
        await prisma.comment.create({
            data: { id: 'c2', body: 'meh', postId: 'p1', authorId: 'u1' },
        });
    });

    const app = (options: any = {}, model = 'Post', path = '/posts') =>
        buildTestApp(fixture, options, model, path);
    const send = (target: any, method: 'post' | 'patch' | 'delete', url: string, body: unknown) =>
        request(target)[method](url).set('Content-Type', JSON_API).send(JSON.stringify(body));
    const post = (id: string) => fixture.prisma.post.findUnique({ where: { id } });
    const user = (id: string) => fixture.prisma.user.findUnique({ where: { id } });
    const patchPost = (options: any, attributes: any, extra: any = {}) =>
        send(app(options), 'patch', '/posts/p1', {
            data: { type: 'post', id: 'p1', attributes, ...extra },
        });

    describe('attributes 는 스칼라 값만 받는다', () => {
        it.each([
            ['관계 중첩 쓰기', { author: { update: { name: 'Hacked' } } }],
            ['스칼라에 연산자 객체', { title: { set: 'x' } }],
            ['스칼라에 배열', { title: ['x'] }],
        ])('%s 는 400', async (_name, attributes) => {
            const res = await patchPost({}, attributes);
            expect(res.status).toBe(400);
            expect((await user('u1')).name).toBe('Alice');
            expect((await post('p1')).title).toBe('Hello');
        });

        it('create 도 같은 규칙이다', async () => {
            const res = await send(app(), 'post', '/posts', {
                data: {
                    type: 'post',
                    attributes: {
                        id: 'px',
                        title: 'X',
                        author: { create: { email: 'z@z.com', name: 'Z' } },
                    },
                },
            });
            expect(res.status).toBe(400);
            expect(await fixture.prisma.user.count()).toBe(2);
        });

        it('배열이나 문자열은 attributes/리소스가 될 수 없다', async () => {
            expect((await patchPost({}, ['x'])).status).toBe(400);
            const list = await send(app(), 'post', '/posts', { data: [{ type: 'post' }] });
            expect(list.status).toBe(400);
        });

        it('update 의 attributes 로 기본 키나 삭제 표시를 바꿀 수 없다', async () => {
            expect((await patchPost(SOFT, { id: 'other' })).status).toBe(400);
            expect((await patchPost(SOFT, { deletedAt: '2020-01-01T00:00:00Z' })).status).toBe(400);
            expect((await patchPost(SOFT, { id: 'p1', title: 'Same id' })).status).toBe(200);
            expect(await post('p1')).toMatchObject({ title: 'Same id', deletedAt: null });
        });

        it('allowedAttributes 는 속성과 관계 양쪽을 제한한다', async () => {
            const options = { allowedAttributes: ['title'] };
            expect((await patchPost(options, { title: 'Ok' })).status).toBe(200);
            expect((await patchPost(options, { content: 'no' })).status).toBe(400);
            const viaRelation = await patchPost(
                options,
                {},
                { relationships: { author: { data: { type: 'user', id: 'u2' } } } },
            );
            expect(viaRelation.status).toBe(400);
            const viaRoute = await send(app(options), 'patch', '/posts/p1/relationships/author', {
                data: { type: 'user', id: 'u2' },
            });
            expect(viaRoute.status).toBe(400);
            expect(await post('p1')).toMatchObject({ title: 'Ok', authorId: 'u1' });
        });
    });

    describe('scope 는 모든 작업에 적용된다', () => {
        const options = { scope: () => ({ authorId: 'u1' }) };

        it('목록과 전체 개수', async () => {
            const res = await request(app(options)).get(`/posts?${PAGE}`);
            expect(res.body.data.map((r: any) => r.id)).toEqual(['p1']);
            expect(res.body.meta.total).toBe(1);
        });

        it.each([
            ['show', (a: any) => request(a).get('/posts/p2')],
            ['관계', (a: any) => request(a).get('/posts/p2/author')],
            [
                'update',
                (a: any) =>
                    send(a, 'patch', '/posts/p2', {
                        data: { type: 'post', id: 'p2', attributes: { title: 'x' } },
                    }),
            ],
            ['destroy', (a: any) => request(a).delete('/posts/p2')],
            [
                '관계 변경',
                (a: any) =>
                    send(a, 'patch', '/posts/p2/relationships/author', {
                        data: { type: 'user', id: 'u1' },
                    }),
            ],
            [
                'atomic',
                (a: any) =>
                    send(a, 'post', '/posts/atomic', {
                        'atomic:operations': [{ op: 'remove', ref: { type: 'post', id: 'p2' } }],
                    }),
            ],
        ])('%s: 범위 밖의 행은 404 이고 바뀌지 않는다', async (_name, act) => {
            expect((await act(app(options))).status).toBe(404);
            expect(await post('p2')).toMatchObject({ title: 'World', authorId: 'u2' });
        });

        it('recover 도 범위 밖의 행을 알리지 않는다', async () => {
            await fixture.prisma.post.update({
                where: { id: 'p2' },
                data: { deletedAt: new Date() },
            });
            const res = await request(app({ ...options, ...SOFT })).post('/posts/p2/recover');
            expect(res.status).toBe(404);
            expect((await post('p2')).deletedAt).not.toBeNull();
        });

        it('scope 가 조건을 돌려주지 않으면 전체를 내주지 않고 실패한다', async () => {
            const res = await request(app({ scope: () => undefined })).get(`/posts?${PAGE}`);
            expect(res.status).toBe(500);
            expect(res.body.data).toBeUndefined();
        });
    });

    describe('훅 반환값', () => {
        it('before 훅이 아무것도 돌려주지 않으면 원래 값을 쓴다', async () => {
            const res = await patchPost(
                { hooks: { beforeUpdate: () => undefined } },
                { title: 'Kept' },
            );
            expect(res.status).toBe(200);
            expect((await post('p1')).title).toBe('Kept');
        });

        it('after 훅이 돌려준 값이 응답이 된다', async () => {
            const res = await patchPost(
                { hooks: { afterUpdate: (row: any) => ({ ...row, title: 'From hook' }) } },
                { title: 'Stored' },
            );
            expect(res.body.data.attributes.title).toBe('From hook');
            expect((await post('p1')).title).toBe('Stored');
        });
    });

    describe('소프트 삭제', () => {
        beforeEach(async () => {
            await fixture.prisma.post.update({
                where: { id: 'p1' },
                data: { deletedAt: new Date('2020-01-01') },
            });
        });

        it('삭제된 행은 수정하거나 다시 삭제할 수 없다 (410)', async () => {
            expect((await patchPost(SOFT, { title: 'x' })).status).toBe(410);
            expect((await request(app(SOFT)).delete('/posts/p1')).status).toBe(410);
            expect(await post('p1')).toMatchObject({
                title: 'Hello',
                deletedAt: new Date('2020-01-01'),
            });
        });

        it('include_deleted 는 allowIncludeDeleted 로 연 요청만 쓸 수 있다', async () => {
            const guarded = {
                softDelete: {
                    ...SOFT.softDelete,
                    allowIncludeDeleted: (req: any) => req.get('x-role') === 'admin',
                },
            };
            const open = { softDelete: { ...SOFT.softDelete, allowIncludeDeleted: true } };
            const url = '/posts/p1?include_deleted=true';
            expect((await request(app(SOFT)).get(url)).status).toBe(403);
            expect((await request(app(open)).get(url)).status).toBe(200);
            expect((await request(app(guarded)).get(url)).status).toBe(403);
            const admin = await request(app(guarded)).get(url).set('x-role', 'admin');
            expect(admin.status).toBe(200);
        });
    });

    it('관계 교체는 대상 모델을 스키마에서 정한다 — 요청의 type 이 다른 표를 지우지 못한다', async () => {
        // User(softDelete) 의 posts 를 바꾸면서 type 을 comment 로 속인다. Comment 에는 deletedAt 이 없고
        // Post 에는 있다: 목록에서 빠진 Post 만 삭제 표시가 되어야 한다.
        await fixture.prisma.post.create({ data: { id: 'p3', title: 'Third', authorId: 'u1' } });
        const res = await send(app(SOFT, 'User', '/users'), 'patch', '/users/u1', {
            data: {
                type: 'user',
                id: 'u1',
                relationships: { posts: { data: [{ type: 'comment', id: 'p3' }] } },
            },
        });
        expect(res.status).toBe(200);
        expect((await post('p1')).deletedAt).not.toBeNull();
        expect((await post('p3')).deletedAt).toBeNull();
        expect((await post('p2')).deletedAt).toBeNull();
        expect(await fixture.prisma.comment.count()).toBe(2);
    });

    describe('검증', () => {
        const body = { title: { type: 'string', required: true, minLength: 3 } };

        it('validation 은 attributes 를 검사하고 JSON:API 오류로 답한다', async () => {
            const res = await patchPost({ validation: { update: { body } } }, { title: 'x' });
            expect(res.status).toBe(422);
            expect(res.body.errors[0]).toMatchObject({
                status: '422',
                source: { pointer: '/data/attributes/title' },
            });
            const ok = await patchPost({ validation: { update: { body } } }, { title: 'long' });
            expect(ok.status).toBe(200);
        });

        it('문서 전체 스키마(data 키)도 계속 쓸 수 있다', async () => {
            const options = {
                validation: { update: { body: { data: { type: 'object', required: true } } } },
            };
            expect((await patchPost(options, { title: 'long' })).status).toBe(200);
        });

        it('validation 이 있어도 미들웨어는 주입 인자를 받는다', async () => {
            let args = 0;
            const res = await patchPost(
                {
                    validation: { update: { body } },
                    middleware: {
                        update: [
                            (_q: any, _s: any, next: any, injected: any, repo: any, db: any) => {
                                args = [injected, repo, db].filter(Boolean).length;
                                next();
                            },
                        ],
                    },
                },
                { title: 'long' },
            );
            expect(res.status).toBe(200);
            expect(args).toBe(3);
        });
    });

    describe('응답 모양', () => {
        it('resourceType 이 응답 type 이 된다', async () => {
            const res = await request(app({ resourceType: 'articles' })).get('/posts/p1');
            expect(res.body.data.type).toBe('articles');
        });

        it('fields[type] 가 적용된다', async () => {
            const res = await request(app()).get(
                `/posts?${PAGE}&include=author&fields[post]=title&fields[user]=name`,
            );
            expect(res.status).toBe(200);
            expect(res.body.data[0].attributes).toEqual({ title: 'Hello' });
            expect(res.body.included[0].attributes).toEqual({ name: 'Alice' });
        });

        it('관계의 type 은 스키마의 대상 모델이다', async () => {
            const res = await request(app()).get('/posts/p1?include=comments');
            expect(res.body.data.relationships.comments.data).toEqual(
                expect.arrayContaining([{ type: 'comment', id: 'c1' }]),
            );
            expect(res.body.included[0].type).toBe('comment');
            // 이 라우터는 comment 의 주소를 모르므로 틀린 self 링크를 만들지 않는다.
            expect(res.body.included[0].links).toBeUndefined();
        });

        it('빈 관계도 빈 배열로 나온다', async () => {
            const res = await request(app()).get('/posts/p2?include=comments');
            expect(res.body.data.relationships.comments.data).toEqual([]);
        });

        it('부모와 자식 include 를 함께 쓸 수 있다', async () => {
            for (const include of [
                'comments,comments.author',
                'comments.author,comments',
                'comments&include=comments.author',
            ]) {
                const res = await request(app()).get(`/posts/p1?include=${include}`);
                expect(res.status).toBe(200);
                const types = res.body.included.map((r: any) => r.type).sort();
                expect(types).toEqual(['comment', 'comment', 'user', 'user']);
            }
        });

        it('복합 키 모델도 include 된다', async () => {
            await fixture.prisma.tag.create({ data: { id: 't1', name: 'x' } });
            await fixture.prisma.postTag.create({ data: { postId: 'p1', tagId: 't1' } });
            const res = await request(app()).get('/posts/p1?include=tags');
            expect(res.status).toBe(200);
            expect(res.body.included[0]).toMatchObject({
                type: 'posttag',
                attributes: { postId: 'p1', tagId: 't1' },
            });
            expect(res.body.included[0].id).toBeTruthy();
        });

        it('관계 라우트의 링크가 실제 주소를 가리킨다', async () => {
            const target = app();
            const res = await request(target).get('/posts/p1/relationships/author');
            expect(new URL(res.body.links.self).pathname).toBe('/posts/p1/relationships/author');
            expect(new URL(res.body.links.related).pathname).toBe('/posts/p1/author');
        });

        it('serializeIncludes 는 같은 모델로 가는 다른 경로에도 적용된다', async () => {
            const options = {
                serialize: { omit: ['content'] },
                serializeIncludes: { author: { omit: ['email'] } },
            };
            const nested = await request(app(options)).get('/posts/p1?include=comments.author');
            expect(nested.status).toBe(200);
            expect(nested.text).not.toMatch(/@[ab]\.com/);
            // author.posts 는 루트와 같은 Post 다.
            const back = await request(app(options)).get('/posts/p1?include=author.posts');
            expect(back.status).toBe(200);
            expect(back.text).not.toContain('secret-');
        });

        it('select 는 식별자를 잃지 않고, show 에서도 동작한다', async () => {
            const listed = await request(app()).get(`/posts?${PAGE}&select=title,author.name`);
            expect(listed.status).toBe(200);
            expect(listed.body.data[0]).toMatchObject({ id: 'p1', attributes: { title: 'Hello' } });
            expect(listed.body.data[0].attributes.content).toBeUndefined();
            expect(listed.body.included[0].attributes).toEqual({ name: 'Alice' });
            const shown = await request(app()).get('/posts/p1?select=title');
            expect(shown.body.data.attributes).toEqual({ title: 'Hello' });
        });
    });

    describe('필터', () => {
        const ids = async (query: string, options = {}) => {
            const res = await request(app(options)).get(`/posts?${PAGE}&${query}`);
            expect(res.status).toBe(200);
            return res.body.data.map((r: any) => r.id).sort();
        };

        it('같은 필드의 여러 조건은 모두 적용된다', async () => {
            expect(await ids('filter[title_eq]=Hello&filter[title_start]=W')).toEqual([]);
            expect(await ids('filter[title_ne]=Hello&filter[title_not_null]=true')).toEqual(['p2']);
        });

        it('필수 필드의 null 검사는 오류 없이 언제나 참이거나 거짓이다', async () => {
            const all = await ids('');
            expect(all.length).toBeGreaterThan(1);
            expect(await ids('filter[title_not_null]=true')).toEqual(all);
            expect(await ids('filter[title_null]=true')).toEqual([]);
            expect(await ids('filter[title_blank]=false')).toEqual(all);
            expect(
                await ids('filter[or][0][title_exists]=true&filter[or][1][title_eq]=zzz'),
            ).toEqual(all);
            expect(
                await ids('filter[or][0][title_null]=true&filter[or][1][title_eq]=Hello'),
            ).toEqual(['p1']);
        });

        it('목록 관계는 any 로 비교한다', async () => {
            expect(await ids('filter[comments.body_eq]=nice')).toEqual(['p1']);
            expect(await ids('filter[comments.author.name_start]=Bo')).toEqual(['p1']);
        });

        it('문자열 필드의 숫자·날짜 모양 값은 문자열로 비교한다', async () => {
            await fixture.prisma.post.create({ data: { id: '123', title: '42', authorId: 'u1' } });
            expect(await ids('filter[title_eq]=42')).toEqual(['123']);
            expect((await request(app()).get('/posts/123')).status).toBe(200);
        });

        it.each(['filter[deletedAt_null]=abc', 'filter[deletedAt_gt]=nonsense', 'filter=abc'])(
            '잘못된 값은 400 이다: %s',
            async (query) => {
                expect((await request(app()).get(`/posts?${PAGE}&${query}`)).status).toBe(400);
            },
        );
    });

    describe('페이지', () => {
        const path = (url: string) => {
            const parsed = new URL(url);
            return Object.fromEntries(parsed.searchParams);
        };

        it('링크가 필터와 정렬을 유지한다', async () => {
            const res = await request(app()).get(
                '/posts?page[number]=1&page[size]=1&sort=title&filter[title_ne]=zzz',
            );
            expect(path(res.body.links.next)).toEqual({
                'page[number]': '2',
                'page[size]': '1',
                sort: 'title',
                'filter[title_ne]': 'zzz',
            });
        });

        it('결과가 없어도 last 는 1쪽이다', async () => {
            const res = await request(app()).get(`/posts?${PAGE}&filter[title_eq]=none`);
            expect(path(res.body.links.last)['page[number]']).toBe('1');
        });

        it('page[offset]/page[limit] 를 쓸 수 있다', async () => {
            const res = await request(app()).get('/posts?page[offset]=1&page[limit]=1&sort=title');
            expect(res.status).toBe(200);
            expect(res.body.data.map((r: any) => r.id)).toEqual(['p2']);
            expect(path(res.body.links.prev)).toMatchObject({ 'page[offset]': '0' });
            const over = await request(app({ maxPageSize: 5 })).get(
                '/posts?page[offset]=0&page[limit]=6',
            );
            expect(over.status).toBe(400);
        });

        it.each(['page[number]=-1&page[size]=1', 'page[number]=1&page[size]=1abc'])(
            '잘못된 페이지 값은 400: %s',
            async (query) => {
                expect((await request(app()).get(`/posts?${query}`)).status).toBe(400);
            },
        );

        it('nextCursor 로 끝까지 이어 읽을 수 있다', async () => {
            const target = app();
            const first = await request(target).get(
                '/posts?page[number]=1&page[size]=1&sort=title',
            );
            const cursor = first.body.metadata.pagination.nextCursor;
            const second = await request(target).get(
                `/posts?page[cursor]=${cursor}&page[size]=1&sort=title`,
            );
            expect(second.status).toBe(200);
            expect(second.body.data.map((r: any) => r.id)).toEqual(['p2']);
            expect(second.body.metadata.pagination.nextCursor).toBeUndefined();
            expect(second.body.links.next).toBeUndefined();
        });
    });
});
