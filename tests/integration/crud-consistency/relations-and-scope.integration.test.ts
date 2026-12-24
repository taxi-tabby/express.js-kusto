import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const JSON_API = 'application/vnd.api+json';

/** 훅 · 1:1 관계 · 복합 키처럼 드문 조합에서도 scope 와 외래 키 규칙이 같다. */
describe('CRUD 관계와 scope (통합)', () => {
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
        const parent = { parentTenant: 'T1', parentNo: 1 };
        for (const data of [
            { tenant: 'T1', no: 1, slug: 'a' },
            { tenant: 'T1', no: 2, slug: 'b', ...parent },
            { tenant: 'T1', no: 3, slug: 'c', ...parent },
            { tenant: 'T2', no: 1, slug: 'hidden', title: 'secret', ...parent },
        ]) {
            await prisma.folder.create({ data });
        }
    });

    const inT1 = { scope: () => ({ tenant: 'T1' }) };
    const folders = (options: any = {}) =>
        buildTestApp(fixture, { primaryKey: 'slug', ...options }, 'Folder', '/folders');
    const send = (target: any, method: 'post' | 'patch' | 'delete', url: string, body: unknown) =>
        request(target)[method](url).set('Content-Type', JSON_API).send(JSON.stringify(body));
    const folder = (slug: string) => fixture.prisma.folder.findUnique({ where: { slug } });
    const ref = (id: string) => ({ data: { type: 'folder', id } });
    const patch = (target: any, id: string, attributes: any, relationships: any) =>
        send(target, 'patch', `/folders/${id}`, {
            data: { type: 'folder', id, attributes, relationships },
        });

    describe('훅이 조회할 관계를 정한다', () => {
        const children = { where: { title: null } };
        it.each([
            ['show', 'beforeShow', '/folders/a?include=children'],
            ['index', 'beforeIndex', '/folders?filter[slug]=a&page[number]=1&page[size]=5'],
        ])('%s 에서도 scope 밖의 행은 나오지 않는다', async (_name, hook, url) => {
            await fixture.prisma.folder.update({
                where: { slug: 'hidden' },
                data: { title: null },
            });
            const hooks = { [hook]: (find: any) => ({ ...find, include: { children } }) };
            const res = await request(folders({ ...inT1, hooks })).get(url);
            const [row] = [res.body.data].flat();
            expect(row.relationships.children.data.map((item: any) => item.id)).toEqual(['b', 'c']);
        });

        it('훅이 공유하는 객체에 요청의 조건을 쌓지 않는다', async () => {
            const shared = { children: { include: { children: true } } };
            const before = JSON.stringify(shared);
            const hooks = { beforeShow: (find: any) => ({ ...find, include: shared }) };
            const target = folders({ ...inT1, hooks });
            await request(target).get('/folders/a?include=children');
            await request(target).get('/folders/a/children');
            expect(JSON.stringify(shared)).toBe(before);
        });
    });

    describe('1:1 관계의 반대편을 scope 밖의 행이 차지하고 있다', () => {
        beforeEach(async () => {
            await fixture.prisma.folder.update({
                where: { slug: 'hidden' },
                data: { prevSlug: 'a' },
            });
        });
        const untouched = async () => expect((await folder('hidden')).prevSlug).toBe('a');

        it('보이지 않는 연결은 비우기로 끊기지 않는다', async () => {
            const url = '/folders/a/relationships/next';
            const res = await send(folders(inT1), 'patch', url, { data: null });
            expect(res.status).toBe(204);
            await untouched();
        });

        it('보이는 연결은 비워진다', async () => {
            await fixture.prisma.folder.update({ where: { slug: 'c' }, data: { prevSlug: 'b' } });
            const url = '/folders/b/relationships/next';
            const res = await send(folders(inT1), 'patch', url, { data: null });
            expect(res.status).toBe(204);
            expect((await folder('c')).prevSlug).toBeNull();
        });

        it.each([
            ['반대편에서', '/folders/a/relationships/next', 'c'],
            ['외래 키 쪽에서', '/folders/c/relationships/prev', 'a'],
        ])('%s 빼앗을 수 없다', async (_name, url, id) => {
            const res = await send(folders(inT1), 'patch', url, ref(id));
            expect(res.status).toBe(422);
            await untouched();
        });

        it('생성하면서 빼앗을 수도 없다', async () => {
            const res = await send(folders(inT1), 'post', '/folders', {
                data: {
                    type: 'folder',
                    id: 'new',
                    attributes: { tenant: 'T1', no: 9 },
                    relationships: { prev: ref('a') },
                },
            });
            expect(res.status).toBe(422);
            await untouched();
        });
    });

    it('복합 키 모델에서도 scope 안의 목록만 바꾼다', async () => {
        const url = '/folders/a/relationships/children';
        const res = await send(folders(inT1), 'patch', url, { data: [ref('b').data] });
        expect(res.status).toBe(204);
        expect((await folder('b')).parentNo).toBe(1);
        expect((await folder('c')).parentNo).toBeNull();
        expect((await folder('hidden')).parentNo).toBe(1);
    });

    describe('외래 키와 관계를 함께 쓴다', () => {
        it.each([
            ['복합 외래 키 관계', { ownerMail: 'a@a.com' }, { parent: ref('b') }],
            [
                '기본 키가 아닌 필드로 잇는 관계',
                { parentTenant: 'T1', parentNo: 2 },
                { owner: { data: { type: 'user', id: 'u1' } } },
            ],
        ])('%s', async (_name, attributes, relationships) => {
            const res = await patch(folders(), 'c', attributes, relationships);
            expect(res.status).toBe(200);
            expect(await folder('c')).toMatchObject({
                ownerMail: 'a@a.com',
                parentTenant: 'T1',
                parentNo: 2,
            });
        });

        it('읽은 리소스를 그대로 돌려보낼 수 있다', async () => {
            const { body } = await request(folders()).get('/folders/b?include=parent');
            const { tenant: _tenant, no: _no, ...attributes } = body.data.attributes;
            const res = await patch(folders(), 'b', attributes, body.data.relationships);
            expect(res.status).toBe(200);
            expect(await folder('b')).toMatchObject({ parentTenant: 'T1', parentNo: 1 });
        });

        it('생성: 훅은 외래 키를, 클라이언트는 다른 관계를 정한다', async () => {
            const hooks = {
                beforeCreate: (data: any) => ({ ...data, tenant: 'T1', ownerMail: 'a@a.com' }),
            };
            const res = await send(folders({ ...inT1, hooks }), 'post', '/folders', {
                data: {
                    type: 'folder',
                    id: 'new',
                    attributes: { no: 9 },
                    relationships: { parent: ref('a') },
                },
            });
            expect(res.status).toBe(201);
            expect(await folder('new')).toMatchObject({ parentNo: 1, ownerMail: 'a@a.com' });
        });

        it('관계를 떼는 요청에 훅이 다른 외래 키를 더한다', async () => {
            const hooks = { beforeUpdate: (data: any) => ({ ...data, ownerMail: 'a@a.com' }) };
            const url = '/folders/b/relationships/parent';
            const res = await send(folders({ hooks }), 'delete', url, ref('a'));
            expect(res.status).toBe(204);
            expect(await folder('b')).toMatchObject({ parentNo: null, ownerMail: 'a@a.com' });
        });

        it('훅이 받은 객체를 직접 고쳐도 훅의 외래 키가 이긴다', async () => {
            const beforeUpdate = (data: any) => {
                data.ownerMail = 'a@a.com';
            };
            const res = await patch(
                folders({ hooks: { beforeUpdate } }),
                'b',
                {},
                {
                    owner: { data: { type: 'user', id: 'u2' } },
                },
            );
            expect(res.status).toBe(200);
            expect((await folder('b')).ownerMail).toBe('a@a.com');
        });

        it('서로 어긋나면 422 다', async () => {
            const attributes = { parentTenant: 'T1', parentNo: 3 };
            const update = await patch(folders(), 'b', attributes, { parent: ref('a') });
            expect(update.status).toBe(422);
            const create = await send(folders(), 'post', '/folders', {
                data: {
                    type: 'folder',
                    id: 'new',
                    attributes: { tenant: 'T1', no: 9, ownerMail: 'a@a.com' },
                    relationships: { owner: { data: null } },
                },
            });
            expect(create.status).toBe(422);
            expect(await folder('new')).toBeNull();
        });

        it('다른 외래 키가 있든 없든 결과가 같다', async () => {
            const missing = { owner: { data: { type: 'user', id: 'nobody' } } };
            for (const attributes of [{}, { parentTenant: 'T1', parentNo: 1 }]) {
                const res = await patch(folders(), 'c', attributes, missing);
                expect(res.status).toBe(404);
            }
            for (const [id, attributes] of [
                ['b', {}],
                ['c', { ownerMail: 'a@a.com' }],
            ] as const) {
                const res = await patch(folders(), id, attributes, { prev: ref('a') });
                expect(res.status).toBe(200);
                expect((await folder(id)).prevSlug).toBe('a');
            }
            expect((await folder('b')).prevSlug).toBeNull();
        });
    });

    it('기본값 id 가 없는 복합 키 모델에서도 scope 가 단일 관계를 가린다', async () => {
        await fixture.prisma.folder.update({
            where: { slug: 'c' },
            data: { parentTenant: 'T2', parentNo: 1 },
        });
        const target = folders({ ...inT1, primaryKey: undefined });
        const res = await request(target).get(
            '/folders?include=parent&page[number]=1&page[size]=9',
        );
        expect(res.status).toBe(200);
        const parents = res.body.data.map((row: any) => row.relationships.parent.data?.id ?? null);
        expect(parents).toEqual([null, 'T1:1', null]);
    });

    it('단일 관계의 대상이 서로 다른 행이 많아도 읽는다', async () => {
        const many = Array.from({ length: 1100 }, (_, no) => ({
            id: `m${no}`,
            tenant: 'T1',
            no,
            nextId: no === 0 ? null : `m${no - 1}`,
        }));
        await fixture.prisma.paper.createMany({ data: many });
        await fixture.prisma.paper.update({ where: { id: 'm0' }, data: { nextId: 'm1099' } });
        const target = buildTestApp(fixture, { ...inT1, maxPageSize: 2000 }, 'Paper', '/papers');
        const res = await request(target).get(
            '/papers?include=next&page[number]=1&page[size]=1100',
        );
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1100);
        expect(res.body.data.every((row: any) => row.relationships.next.data)).toBe(true);
    });

    it('훅이 넣은 _count 도 scope 안의 행만 센다', async () => {
        for (const _count of [true, { select: { children: true } }]) {
            const hooks = {
                beforeShow: (find: any) => ({ ...find, include: { _count } }),
            };
            const res = await request(folders({ ...inT1, hooks })).get('/folders/a');
            expect(res.body.data.attributes._count.children).toBe(2);
        }
    });

    describe('다른 모델의 행이 외래 키를 가진다', () => {
        const comments = (...ids: string[]) => ({
            data: ids.map((id) => ({ type: 'comment', id })),
        });
        const posts = () =>
            buildTestApp(
                fixture,
                { scope: () => ({ authorId: 'u1' }), atomic: true },
                'Post',
                '/posts',
            );
        const postOf = async (id: string) =>
            (await fixture.prisma.comment.findUnique({ where: { id } })).postId;
        beforeEach(async () => {
            const { prisma } = fixture;
            await prisma.post.create({ data: { id: 'p2', title: 'mine', authorId: 'u1' } });
            await prisma.post.create({ data: { id: 'secret', title: 'x', authorId: 'u2' } });
            for (const [id, postId] of [
                ['mine', 'p2'],
                ['theirs', 'secret'],
            ] as const) {
                await prisma.comment.create({ data: { id, body: id, authorId: 'u1', postId } });
            }
        });

        const create = {
            type: 'post',
            attributes: { title: 'new', authorId: 'u1' },
            relationships: { comments: comments('theirs') },
        };
        it.each([
            ['관계 추가', 'post', '/posts/p1/relationships/comments', comments('theirs')],
            ['목록 교체', 'patch', '/posts/p1/relationships/comments', comments('theirs')],
            [
                '수정',
                'patch',
                '/posts/p1',
                { data: { type: 'post', id: 'p1', relationships: create.relationships } },
            ],
            ['생성', 'post', '/posts', { data: create }],
            [
                'atomic',
                'post',
                '/posts/atomic',
                { 'atomic:operations': [{ op: 'add', data: create }] },
            ],
        ] as const)(
            '%s: scope 밖의 행에 속한 것을 가져오지 못한다',
            async (_name, method, url, body) => {
                const res = await send(posts(), method, url, body);
                expect(await postOf('theirs')).toBe('secret');
                expect(res.status).toBe(422);
                expect(await fixture.prisma.post.count()).toBe(3);
            },
        );

        it('scope 안의 행끼리는 옮길 수 있다', async () => {
            const url = '/posts/p1/relationships/comments';
            expect((await send(posts(), 'post', url, comments('mine'))).status).toBe(204);
            expect(await postOf('mine')).toBe('p1');
            expect((await send(posts(), 'patch', url, comments('mine'))).status).toBe(204);
        });
    });

    describe('열을 나눠 쓰는 외래 키', () => {
        const papers = (options: any = {}) => buildTestApp(fixture, options, 'Paper', '/papers');
        const paper = (id: string) => fixture.prisma.paper.findUnique({ where: { id } });
        const link = (id: string) => ({ data: { type: 'paper', id } });
        const change = (target: any, id: string, attributes: any, relationships: any) =>
            send(target, 'patch', `/papers/${id}`, {
                data: { type: 'paper', id, attributes, relationships },
            });
        beforeEach(async () => {
            for (const data of [
                { id: 'x1', tenant: 'T1', no: 1, groupId: 'u1' },
                { id: 'x2', tenant: 'T1', no: 2, groupId: 'u1', parentNo: 1, followNo: 1 },
                { id: 'x3', tenant: 'T1', no: 3 },
                { id: 'y3', tenant: 'T2', no: 3 },
            ]) {
                await fixture.prisma.paper.create({ data });
            }
        });

        it('훅의 열과 대상의 열이 섞여 다른 행을 가리키지 않는다', async () => {
            const hooks = { beforeCreate: (data: any) => ({ ...data, tenant: 'T1' }) };
            const create = (id: string, no: number, parent: string) =>
                send(papers({ hooks }), 'post', '/papers', {
                    data: {
                        type: 'paper',
                        id,
                        attributes: { no },
                        relationships: { parent: link(parent) },
                    },
                });
            expect((await create('n1', 8, 'y3')).status).toBe(422);
            expect(await paper('n1')).toBeNull();
            expect((await create('n2', 9, 'x3')).status).toBe(201);
            expect(await paper('n2')).toMatchObject({ tenant: 'T1', parentNo: 3 });
        });

        it('관계를 비워도 다른 관계와 나눠 쓰는 열은 그대로다', async () => {
            const cleared = await change(papers(), 'x2', {}, { follows: { data: null } });
            expect(cleared.status).toBe(200);
            expect(await paper('x2')).toMatchObject({ groupId: 'u1', followNo: null });

            const url = '/papers/x2/relationships/parent';
            expect((await send(papers(), 'patch', url, { data: null })).status).toBe(204);
            expect(await paper('x2')).toMatchObject({ tenant: 'T1', parentNo: null });
        });

        it('필수 관계를 비우면 조용히 넘어가지 않고 거부한다', async () => {
            const user = await fixture.prisma.user.findFirst();
            const post = await fixture.prisma.post.create({
                data: { title: 'p', authorId: user.id },
            });
            const target = buildTestApp(fixture, {}, 'Post', '/posts');
            const none = { data: null };
            const url = `/posts/${post.id}`;
            const relationship = await send(target, 'patch', `${url}/relationships/author`, none);
            expect(relationship.status).toBeGreaterThanOrEqual(400);
            expect(relationship.status).toBeLessThan(500);
            const update = await send(target, 'patch', url, {
                data: { type: 'post', id: String(post.id), relationships: { author: none } },
            });
            expect(update.status).toBeGreaterThanOrEqual(400);
            expect(update.status).toBeLessThan(500);
        });

        it('비어 있는 관계가 든 리소스를 그대로 돌려보낼 수 있다', async () => {
            const { body } = await request(papers()).get('/papers/x1?include=group,follows,parent');
            const { attributes, relationships } = body.data;
            expect((await change(papers(), 'x1', attributes, relationships)).status).toBe(200);
            const created = await send(papers(), 'post', '/papers', {
                data: {
                    type: 'paper',
                    id: 'n1',
                    attributes: { tenant: 'T1', no: 9, groupId: 'u1' },
                    relationships: { follows: { data: null } },
                },
            });
            expect(created.status).toBe(201);
        });

        it('훅의 외래 키가 이기면 1:1 상대를 떼어내지 않는다', async () => {
            await fixture.prisma.paper.update({ where: { id: 'x1' }, data: { nextId: 'x3' } });
            const hooks = { beforeUpdate: (data: any) => ({ ...data, nextId: 'y3' }) };
            const res = await change(papers({ hooks }), 'x2', {}, { next: link('x3') });
            expect(res.status).toBe(200);
            expect((await paper('x2')).nextId).toBe('y3');
            expect((await paper('x1')).nextId).toBe('x3');
        });

        it('primaryKey 필드가 빈 행이 차지한 1:1 자리도 옮겨 온다', async () => {
            await fixture.prisma.paper.update({ where: { id: 'x1' }, data: { nextId: 'x3' } });
            await fixture.prisma.paper.update({ where: { id: 'x2' }, data: { code: 'k2' } });
            await fixture.prisma.paper.update({ where: { id: 'x3' }, data: { code: 'k3' } });
            const target = papers({ primaryKey: 'code' });
            const res = await change(target, 'k2', { groupId: 'u1' }, { next: link('k3') });
            expect(res.status).toBe(200);
            expect((await paper('x2')).nextId).toBe('x3');
            expect((await paper('x1')).nextId).toBeNull();
        });
    });

    it('beforeShow 가 식별자 없이 고른 부모도 scope 안이면 보인다', async () => {
        const hooks = {
            beforeShow: (find: any) => ({
                ...find,
                include: { parent: { select: { slug: true, title: true } } },
            }),
        };
        const res = await request(folders({ ...inT1, hooks })).get('/folders/b');
        expect(res.body.data.relationships.parent.data?.id).toBe('a');
    });

    describe('감춘 스키마 키', () => {
        it('includeMerge 여도 관계 라우트의 리소스는 id 를 갖는다', async () => {
            const merged = folders({
                includeMerge: true,
                serialize: { pick: ['title', 'children', 'parent'] },
                serializeIncludes: { parent: { pick: ['title'] } },
            });
            const parent = await request(merged).get('/folders/b/parent');
            expect(parent.body.data?.id).toBe('a');
            const children = await request(merged).get('/folders/a/relationships/children');
            expect(children.body.data.map((row: any) => row.id)).toEqual(['b', 'c', 'hidden']);
        });

        const target = () =>
            folders({
                serialize: { omit: ['no', 'title'] },
                serializeIncludes: { parent: { omit: ['title'] } },
            });
        it('primaryKey 가 식별자면 응답에도 필터에도 나오지 않는다', async () => {
            const res = await request(target()).get('/folders/b?include=parent');
            expect(res.body.data.id).toBe('b');
            expect(res.body.data.attributes).not.toHaveProperty('no');
            expect(res.body.included[0].id).toBe('a');
            expect(res.body.included[0].attributes).not.toHaveProperty('no');
            const filtered = await request(target()).get(
                '/folders?filter[no_gt]=1&page[number]=1&page[size]=5',
            );
            expect(filtered.status).toBe(400);
        });

        it('includeMerge 로 합친 관계에 감춘 primaryKey 를 되살리지 않는다', async () => {
            const merged = folders({
                includeMerge: true,
                serializeIncludes: { parent: { omit: ['slug'] } },
            });
            const res = await request(merged).get('/folders/b?include=parent');
            expect(res.body.data.attributes.parent).toMatchObject({ no: 1 });
            expect(res.body.data.attributes.parent).not.toHaveProperty('slug');
        });
    });

    describe('primaryKey 필드가 빈 행', () => {
        const comments = (options: any = {}) =>
            buildTestApp(fixture, { primaryKey: 'slug', ...options }, 'Comment', '/comments');
        beforeEach(async () => {
            const base = { body: 'x', postId: 'p1', authorId: 'u1' };
            await fixture.prisma.comment.create({ data: { id: 'c1', ...base } });
            await fixture.prisma.comment.create({
                data: { id: 'c2', slug: 's-c2', replyToId: 'c1', ...base },
            });
        });

        it('scope 안의 부모를 함께 읽는다', async () => {
            const target = comments({ scope: () => ({ authorId: 'u1' }) });
            const res = await request(target).get('/comments/s-c2?include=replyTo');
            expect(res.status).toBe(200);
            expect(res.body.included).toHaveLength(1);
        });

        it('쓸 수 없는 nextCursor 를 주지 않는다', async () => {
            const res = await request(comments()).get(
                '/comments?sort=slug&page[number]=1&page[size]=1',
            );
            expect(res.status).toBe(200);
            expect(res.body.data[0].id).toBe('c1');
            expect(res.body.metadata.pagination.nextCursor).toBeUndefined();
        });
    });
});
