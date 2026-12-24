import express from 'express';
import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const JSON_API = 'application/vnd.api+json';

/** 같은 행은 어느 경로로 닿아도 같은 리소스이고, 정상 요청은 옵션 조합과 무관하게 동작한다. */
describe('CRUD 일관성 (통합)', () => {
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
        await prisma.post.create({ data: { id: 'p1', title: 'Hello', authorId: 'u1' } });
        for (const [id, authorId, replyToId] of [
            ['c1', 'u1', null],
            ['c2', 'u1', 'c1'],
            ['c3', 'u2', null],
            ['c4', 'u1', 'c3'],
        ]) {
            await prisma.comment.create({
                data: {
                    id,
                    slug: `s-${id}`,
                    body: `body ${id}`,
                    postId: 'p1',
                    authorId,
                    replyToId,
                },
            });
        }
    });

    const comments = (options: any = {}) => buildTestApp(fixture, options, 'Comment', '/comments');
    const send = (target: any, method: 'post' | 'patch' | 'delete', url: string, body: unknown) =>
        request(target)[method](url).set('Content-Type', JSON_API).send(JSON.stringify(body));
    const comment = (id: string) => fixture.prisma.comment.findUnique({ where: { id } });

    describe('스키마의 기본 키가 아닌 primaryKey', () => {
        const bySlug = (options: any = {}) => comments({ primaryKey: 'slug', ...options });

        it('관계로 닿은 행도 같은 id 와 열리는 링크를 갖는다', async () => {
            const target = bySlug();
            const res = await request(target).get('/comments/s-c1/replies');
            expect(res.body.data.map((row: any) => row.id)).toEqual(['s-c2']);
            const { pathname } = new URL(res.body.data[0].links.self);
            expect((await request(target).get(pathname)).body.data.id).toBe('s-c2');

            const linkage = await request(target).get('/comments/s-c2/relationships/replyTo');
            expect(linkage.body.data).toEqual({ type: 'comment', id: 's-c1' });
        });

        it('include 의 식별자도 같다 (serializer 가 그 필드를 빼도)', async () => {
            const target = bySlug({ serializeIncludes: { replyTo: { omit: ['slug'] } } });
            const res = await request(target).get('/comments/s-c2?include=replyTo');
            expect(res.body.data.relationships.replyTo.data.id).toBe('s-c1');
            expect(res.body.included[0].id).toBe('s-c1');
        });

        it('응답에서 받은 id 로 관계를 바꾼다', async () => {
            const url = '/comments/s-c1/relationships/replies';
            const res = await send(bySlug(), 'patch', url, {
                data: [{ type: 'comment', id: 's-c3' }],
            });
            expect(res.status).toBe(204);
            expect((await comment('c3')).replyToId).toBe('c1');
            expect((await comment('c2')).replyToId).toBeNull();
        });

        it('scope 와 soft delete 를 함께 써도 목록 교체가 맞는 행을 고른다', async () => {
            const options = {
                scope: () => ({ postId: 'p1' }),
                softDelete: { enabled: true, field: 'hiddenAt' },
            };
            const url = '/comments/s-c1/relationships/replies';
            for (const target of [bySlug({ scope: options.scope }), bySlug(options)]) {
                const res = await send(target, 'patch', url, {
                    data: [{ type: 'comment', id: 's-c2' }],
                });
                expect(res.status).toBe(204);
                expect(await comment('c2')).toMatchObject({ replyToId: 'c1', hiddenAt: null });
            }
        });

        it('그 필드가 빈 자식도 soft delete 목록 교체에서 빠진다', async () => {
            await fixture.prisma.comment.update({ where: { id: 'c2' }, data: { slug: null } });
            const target = bySlug({ softDelete: { enabled: true, field: 'hiddenAt' } });
            const res = await send(target, 'patch', '/comments/s-c1/relationships/replies', {
                data: [{ type: 'comment', id: 's-c4' }],
            });
            expect(res.status).toBe(204);
            expect((await comment('c2')).hiddenAt).not.toBeNull();
        });

        it('scope 안의 부모는 select 로 골라도 사라지지 않는다', async () => {
            const target = bySlug({ scope: () => ({ authorId: 'u1' }) });
            const res = await request(target).get('/comments/s-c2?select=body,replyTo.body');
            expect(res.body.data.relationships.replyTo.data).toEqual({
                type: 'comment',
                id: 's-c1',
            });
        });
    });

    it('기본 키 필드가 없는 복합 키 모델로 돌아오는 관계도 읽는다', async () => {
        const { prisma } = fixture;
        await prisma.tag.create({ data: { id: 't1', name: 'tag' } });
        await prisma.postTag.create({ data: { postId: 'p1', tagId: 't1' } });
        const target = buildTestApp(fixture, { primaryKey: 'postId' }, 'PostTag', '/links');
        const page = 'page[number]=1&page[size]=5';
        const res = await request(target).get(`/links?include=tag.posts&${page}`);
        expect(res.status).toBe(200);
        const plain = buildTestApp(fixture, {}, 'Tag', '/tags');
        const tags = await request(plain).get('/tags/t1?include=posts');
        expect(tags.body.data.relationships.posts.data).toEqual([{ type: 'posttag', id: 'p1:t1' }]);
    });

    describe('비어 있을 수 있는 관계로 정렬할 때의 커서', () => {
        it('이어 읽을 수 없는 커서를 주거나 받지 않는다', async () => {
            const page = await request(comments()).get(
                '/comments?sort=replyTo.body&page[number]=1&page[size]=2',
            );
            expect(page.status).toBe(200);
            expect(page.body.metadata.pagination).toMatchObject({ hasNext: true });
            expect(page.body.metadata.pagination.nextCursor).toBeUndefined();

            const res = await request(comments()).get(
                '/comments?sort=-replyTo.body&page[cursor]=c1&page[size]=2',
            );
            expect(res.status).toBe(400);
            expect(res.body.errors[0].code).toBe('INVALID_SORT');
        });

        it('필수 관계로 정렬하면 끝까지 이어 읽는다', async () => {
            const target = comments();
            const seen: string[] = [];
            let cursor: string | undefined;
            do {
                const at = cursor ? `page[cursor]=${cursor}` : 'page[number]=1';
                const res = await request(target).get(
                    `/comments?sort=-author.name&${at}&page[size]=1`,
                );
                seen.push(...res.body.data.map((row: any) => row.id));
                cursor = res.body.metadata.pagination.nextCursor;
            } while (cursor && seen.length < 10);
            expect(seen).toEqual(['c3', 'c1', 'c2', 'c4']);
        });
    });

    describe('외래 키 속성과 relationships 를 함께 쓴다', () => {
        const toPost = { post: { data: { type: 'post', id: 'p1' } } };
        const toUser = (id: string) => ({ author: { data: { type: 'user', id } } });

        it('훅이 외래 키를 정하고 클라이언트가 다른 관계를 보낸다 (scope 문서의 방법)', async () => {
            const target = comments({
                scope: () => ({ authorId: 'u1' }),
                hooks: { beforeCreate: (data: any) => ({ ...data, authorId: 'u1' }) },
            });
            const res = await send(target, 'post', '/comments', {
                data: {
                    type: 'comment',
                    id: 'new',
                    attributes: { body: 'x' },
                    relationships: toPost,
                },
            });
            expect(res.status).toBe(201);
            expect(await comment('new')).toMatchObject({ postId: 'p1', authorId: 'u1' });
        });

        it('훅이 정한 외래 키는 클라이언트가 보낸 관계를 이긴다', async () => {
            const target = comments({
                hooks: { beforeCreate: (data: any) => ({ ...data, authorId: 'u1' }) },
            });
            const res = await send(target, 'post', '/comments', {
                data: {
                    type: 'comment',
                    id: 'new',
                    attributes: { body: 'x' },
                    relationships: { ...toPost, ...toUser('u2') },
                },
            });
            expect(res.status).toBe(201);
            expect((await comment('new')).authorId).toBe('u1');
        });

        it('읽은 리소스를 그대로 돌려보낼 수 있다', async () => {
            const target = comments();
            const { body } = await request(target).get('/comments/c2?include=author,replyTo');
            const res = await send(target, 'patch', '/comments/c2', { data: body.data });
            expect(res.status).toBe(200);
            expect(await comment('c2')).toMatchObject({ authorId: 'u1', replyToId: 'c1' });
        });

        it('관계를 비우면서 다른 외래 키를 속성으로 바꾼다', async () => {
            const res = await send(comments(), 'patch', '/comments/c2', {
                data: {
                    type: 'comment',
                    id: 'c2',
                    attributes: { authorId: 'u2' },
                    relationships: { replyTo: { data: null } },
                },
            });
            expect(res.status).toBe(200);
            expect(await comment('c2')).toMatchObject({ authorId: 'u2', replyToId: null });
        });

        it.each([
            ['다른 대상', toUser('u2'), 'authorId', 'u1', 'author'],
            ['비우기', { replyTo: { data: null } }, 'replyToId', 'c1', 'replyTo'],
        ])('속성과 관계가 어긋나면 422 다: %s', async (_name, relationships, key, value, name) => {
            const res = await send(comments(), 'patch', '/comments/c2', {
                data: { type: 'comment', id: 'c2', attributes: { [key]: value }, relationships },
            });
            expect(res.status).toBe(422);
            expect(res.body.errors[0].source.pointer).toBe(`/data/relationships/${name}`);
        });
    });

    it.each(['delete', 'patch'] as const)(
        '필수 외래 키를 가진 자식은 떼어낼 수 없다 (%s → 422)',
        async (method) => {
            const target = buildTestApp(fixture);
            const data = method === 'delete' ? [{ type: 'comment', id: 'c1' }] : [];
            const res = await send(target, method, '/posts/p1/relationships/comments', { data });
            expect(res.status).toBe(422);
            expect(res.body.errors[0].code).toBe('RELATIONSHIP_VIOLATION');
        },
    );

    it('두 경로로 고른 같은 리소스는 양쪽 필드를 모두 갖는다', async () => {
        const res = await request(buildTestApp(fixture)).get(
            '/posts/p1?select=author.name,comments.author.email',
        );
        const alice = res.body.included.find((row: any) => row.type === 'user' && row.id === 'u1');
        expect(alice.attributes).toEqual({ name: 'Alice', email: 'a@a.com' });
    });

    it('컬럼이 담을 수 없는 수로 거르면 서버 오류가 아니다', async () => {
        const res = await request(comments()).get(
            '/comments?filter[rank_gt]=3000000000&page[number]=1&page[size]=5',
        );
        // sqlite 의 정수는 64비트라 정상 조회다.
        expect(res.status).toBe(fixture.provider === 'sqlite' ? 200 : 422);
    });

    it('앞선 미들웨어가 적은 Vary 를 지우지 않는다', async () => {
        const app = express();
        app.use((_req, res, next) => {
            res.vary('Origin');
            next();
        });
        app.use(buildTestApp(fixture));
        const res = await request(app).get('/posts/p1');
        expect(res.headers.vary.split(/, ?/).sort()).toEqual(['Accept', 'Origin']);
    });

    describe('beforeShow 가 관계에 건 조건', () => {
        const options = {
            hooks: {
                beforeShow: (find: any) => ({
                    ...find,
                    include: { ...find.include, comments: { where: { authorId: 'u2' } } },
                }),
            },
        };
        it.each([
            ['soft delete', { softDelete: { enabled: true, field: 'hiddenAt' } }, 'Comment'],
            ['scope', { scope: () => ({ postId: 'p1' }) }, 'Comment'],
        ])('%s 조건과 함께 적용된다', async (_name, extra, model) => {
            const hooks = {
                beforeShow: (find: any) => ({
                    ...find,
                    include: { ...find.include, replies: { where: { authorId: 'u2' } } },
                }),
            };
            await fixture.prisma.comment.update({
                where: { id: 'c3' },
                data: { replyToId: 'c1' },
            });
            const target = buildTestApp(fixture, { ...extra, hooks }, model, '/comments');
            for (const url of ['/comments/c1/replies', '/comments/c1/relationships/replies']) {
                const res = await request(target).get(url);
                expect(res.body.data.map((row: any) => row.id)).toEqual(['c3']);
            }
        });
        it('거를 조건이 없으면 훅의 조건만 적용된다', async () => {
            const res = await request(buildTestApp(fixture, options)).get('/posts/p1/comments');
            expect(res.body.data.map((row: any) => row.id)).toEqual(['c3']);
        });
    });

    describe('폼 본문', () => {
        /** 전역 미들웨어처럼 폼도 파싱하는 앱. 다른 사이트의 폼은 사전 확인 없이 쿠키와 함께 온다. */
        const withForms = (options: any = {}) => {
            const app = express();
            app.use(express.urlencoded({ extended: true }));
            app.use(buildTestApp(fixture, options, 'Tag', '/tags'));
            return app;
        };
        it.each([
            ['post', '/tags'],
            ['patch', '/tags/t1'],
            ['put', '/tags/t1'],
        ] as const)('%s %s 는 415 다', async (method, url) => {
            await fixture.prisma.tag.create({ data: { id: 't1', name: 'before' } });
            const res = await request(withForms())
                [method](url)
                .type('form')
                .send({ data: { type: 'tag', id: 't1', attributes: { name: 'forged' } } });
            expect(res.status).toBe(415);
            expect(await fixture.prisma.tag.findMany()).toEqual([{ id: 't1', name: 'before' }]);
        });
    });
});
