import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const JSON_API = 'application/vnd.api+json';

/**
 * 관계 라우트는 부모 리소스의 다른 입구다.
 * 읽기(GET /:id/:relation, GET /:id/relationships/:relation)는 show 와,
 * 쓰기(POST/PATCH/DELETE /:id/relationships/:relation)는 update 와 같은 보호를 받아야 한다.
 */
describe('CRUD 관계 라우트 보호 (통합)', () => {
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
        await prisma.post.create({ data: { id: 'p1', title: 'Mine', authorId: 'u1' } });
        await prisma.post.create({ data: { id: 'p2', title: 'Theirs', authorId: 'u2' } });
        await prisma.comment.create({
            data: { id: 'c1', body: 'one', postId: 'p1', authorId: 'u2' },
        });
        await prisma.comment.create({
            data: { id: 'c2', body: 'two', postId: 'p2', authorId: 'u1' },
        });
    });

    const reads = [
        ['GET /:id/:relation', '/posts/p2/comments'],
        ['GET /:id/relationships/:relation', '/posts/p2/relationships/comments'],
    ] as const;

    describe('읽기는 show 와 같은 보호를 받는다', () => {
        it.each(reads)('%s: show 미들웨어가 먼저 실행된다', async (_name, url) => {
            const app = buildTestApp(fixture, {
                middleware: {
                    show: [(_req: any, res: any) => res.status(401).json({ blocked: true })],
                },
            });
            const res = await request(app).get(url);
            expect(res.status).toBe(401);
            expect(res.body).toEqual({ blocked: true });
        });

        it.each(reads)(
            '%s: beforeShow 의 조건(테넌트 격리)이 부모 조회에 적용된다',
            async (_name, url) => {
                const app = buildTestApp(fixture, {
                    hooks: {
                        beforeShow: (options: any) => {
                            options.where.authorId = 'u1';
                            return options;
                        },
                    },
                });
                // p2 는 다른 사용자(u2)의 글이다 — GET /posts/p2 와 똑같이 404 여야 한다.
                expect((await request(app).get('/posts/p2')).status).toBe(404);
                expect((await request(app).get(url)).status).toBe(404);
                expect((await request(app).get(url.replace('p2', 'p1'))).status).toBe(200);
            },
        );

        it.each(reads)('%s: 소프트 삭제된 부모는 410 이다', async (_name, url) => {
            await fixture.prisma.post.update({
                where: { id: 'p2' },
                data: { deletedAt: new Date() },
            });
            const app = buildTestApp(fixture, {
                softDelete: { enabled: true, field: 'deletedAt' },
            });
            const res = await request(app).get(url);
            expect(res.status).toBe(410);
            expect(res.body.errors[0].code).toBe('RESOURCE_DELETED');
        });

        it.each(reads)(
            '%s: allowedIncludes 에 없는 관계는 404 — 존재 여부도 알리지 않는다',
            async (_name, url) => {
                const app = buildTestApp(fixture, { allowedIncludes: ['author'] });
                const res = await request(app).get(url);
                expect(res.status).toBe(404);
                expect((await request(app).get('/posts/p2/author')).status).toBe(200);
            },
        );

        it.each([
            ['존재하지 않는 이름', '/posts/p1/nope'],
            ['스칼라 필드', '/posts/p1/title'],
            ['존재하지 않는 이름(linkage)', '/posts/p1/relationships/nope'],
            ['Prisma 특수 키', '/posts/p1/_count'],
        ])('관계가 아닌 이름은 404 다: %s', async (_name, url) => {
            const app = buildTestApp(fixture);
            expect((await request(app).get(url)).status).toBe(404);
        });

        it('CRUD 뒤에 등록한 GET /:id/<이름> 라우트를 가리지 않는다', async () => {
            const express = require('express');
            const { ExpressRouter } = require('@lib/http/routing/expressRouter');
            const router = new ExpressRouter();
            router.CRUD('default', 'Post', {
                except: [],
                allowedIncludes: 'all',
                allowedAttributes: 'all',
                serialize: 'all',
                serializeIncludes: 'all',
            });
            router.GET((_req: any, res: any) => res.json({ custom: true }), {
                path: '/:id/manifest',
            });
            const app = express();
            app.use('/posts', router.build());
            const res = await request(app).get('/posts/p1/manifest');
            expect(res.status).toBe(200);
            expect(res.body).toEqual({ custom: true });
        });
    });

    describe('쓰기는 update 와 같은 보호를 받는다', () => {
        const patchAuthor = (app: any, id = 'p1', author: string | null = 'u2') =>
            request(app)
                .patch(`/posts/${id}/relationships/author`)
                .set('Content-Type', JSON_API)
                .send(JSON.stringify({ data: author && { type: 'user', id: author } }));
        const authorOf = async (id: string) =>
            (await fixture.prisma.post.findUnique({ where: { id } })).authorId;

        it('update 미들웨어가 막으면 바뀌지 않는다', async () => {
            const app = buildTestApp(fixture, {
                middleware: {
                    update: [(_req: any, res: any) => res.status(403).json({ blocked: true })],
                },
            });
            const res = await patchAuthor(app);
            expect(res.status).toBe(403);
            expect(await authorOf('p1')).toBe('u1');
        });

        it('beforeUpdate 가 관계 변경도 받고, 거부하면 바뀌지 않는다', async () => {
            const { HttpRejection } = require('@lib/http/errors/httpRejection');
            const seen: any[] = [];
            const app = buildTestApp(fixture, {
                hooks: {
                    beforeUpdate: (data: any, req: any) => {
                        seen.push([req.params.id, Object.keys(data)]);
                        throw new HttpRejection(403, 'AUTHOR_LOCKED', 'author cannot change');
                    },
                },
            });
            const res = await patchAuthor(app);
            expect(res.status).toBe(403);
            expect(res.body.errors[0].code).toBe('AUTHOR_LOCKED');
            expect(seen).toEqual([['p1', ['author']]]);
            expect(await authorOf('p1')).toBe('u1');
        });

        it('소프트 삭제된 리소스의 관계는 바꿀 수 없다 (410)', async () => {
            await fixture.prisma.post.update({
                where: { id: 'p1' },
                data: { deletedAt: new Date() },
            });
            const app = buildTestApp(fixture, {
                softDelete: { enabled: true, field: 'deletedAt' },
            });
            const res = await patchAuthor(app);
            expect(res.status).toBe(410);
            expect(await authorOf('p1')).toBe('u1');
        });

        it('보호가 통과되면 관계가 바뀌고 afterUpdate 가 불린다', async () => {
            const after: any[] = [];
            const app = buildTestApp(fixture, {
                hooks: { afterUpdate: (result: any) => void after.push(result.id) },
            });
            const res = await patchAuthor(app);
            expect(res.status).toBe(204);
            expect(await authorOf('p1')).toBe('u2');
            expect(after).toEqual(['p1']);
        });

        it.each([
            ['없는 관계', 'nope', 404],
            ['스칼라 필드', 'title', 404],
        ])('%s 이름에는 404 로 답한다', async (_name, relation, status) => {
            const app = buildTestApp(fixture);
            const res = await request(app)
                .patch(`/posts/p1/relationships/${relation}`)
                .set('Content-Type', JSON_API)
                .send(JSON.stringify({ data: { type: 'user', id: 'u2' } }));
            expect(res.status).toBe(status);
        });

        it.each([
            ['id 가 객체', { type: 'user', id: { startsWith: 'u' } }],
            ['id 누락', { type: 'user' }],
            ['type 누락', { id: 'u2' }],
            ['문자열', 'u2'],
        ])('잘못된 식별자는 4xx 로 거부한다: %s', async (_name, data) => {
            const app = buildTestApp(fixture);
            const res = await request(app)
                .patch('/posts/p1/relationships/author')
                .set('Content-Type', JSON_API)
                .send(JSON.stringify({ data }));
            expect([400, 422]).toContain(res.status);
            expect(await authorOf('p1')).toBe('u1');
        });
    });
});
