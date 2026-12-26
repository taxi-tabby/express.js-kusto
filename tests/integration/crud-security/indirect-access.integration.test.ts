import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const JSON_API = 'application/vnd.api+json';
const PAGE = 'page[number]=1&page[size]=10';
const SOFT = { softDelete: { enabled: true, field: 'deletedAt' } };

/** 루트 행이 아니라 관계 · select · 커서를 거쳐 돌아가는 길도 같은 규칙을 지키는가. */
describe('CRUD 간접 접근 (통합)', () => {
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
        const posts = [
            { id: 'p1', title: 'Hello', content: 'secret-a', authorId: 'u1' },
            { id: 'p2', title: 'World', content: 'secret-b', authorId: 'u2' },
            { id: 'p3', title: 'Gone', authorId: 'u1', deletedAt: new Date() },
            { id: 'p4', title: 'Draft', authorId: 'u1' },
        ];
        for (const data of posts) await prisma.post.create({ data });
        await prisma.comment.create({
            data: { id: 'c1', body: 'nice', postId: 'p1', authorId: 'u2' },
        });
    });

    const app = (options: any = {}, model = 'Post', path = '/posts') =>
        buildTestApp(fixture, options, model, path);
    const users = (options: any = {}) => app(options, 'User', '/users');
    const get = async (target: any, url: string) => {
        const res = await request(target).get(url);
        expect(res.status).toBe(200);
        return res.body;
    };
    const ids = (items: any[]) => items.map((item) => item.id).sort();
    const send = (target: any, method: 'post' | 'patch' | 'delete', url: string, body: unknown) =>
        request(target)[method](url).set('Content-Type', JSON_API).send(JSON.stringify(body));

    describe('삭제된 행은 목록 관계로도 보이지 않는다', () => {
        it.each(['/users/u1/posts', '/users/u1/relationships/posts'])('%s', async (url) => {
            expect(ids((await get(users(SOFT), url)).data)).toEqual(['p1', 'p4']);
            const deleted = `${url}?include_deleted=true`;
            expect((await request(users(SOFT)).get(deleted)).status).toBe(403);
            const open = users({ softDelete: { ...SOFT.softDelete, allowIncludeDeleted: true } });
            expect(ids((await get(open, deleted)).data)).toEqual(['p1', 'p3', 'p4']);
        });

        it('include · select · 필터', async () => {
            const included = (await get(users(SOFT), '/users/u1?include=posts')).included;
            expect(ids(included)).toEqual(['p1', 'p4']);
            const selected = (await get(users(SOFT), '/users/u1?select=name,posts.title')).included;
            expect(ids(selected)).toEqual(['p1', 'p4']);
            const found = await get(users(SOFT), `/users?${PAGE}&filter[posts.title_eq]=Gone`);
            expect(found.data).toEqual([]);
        });

        it('beforeShow 가 where 를 통째로 바꿔도 삭제된 행은 410 이다', async () => {
            const hooks = { beforeShow: (q: any) => ({ ...q, where: { id: q.where.id } }) };
            const res = await request(app({ ...SOFT, hooks })).get('/posts/p3');
            expect(res.status).toBe(410);
        });
    });

    describe('scope 는 루트 모델로 돌아오는 관계에도 적용된다', () => {
        const scope = () => ({ title: { not: 'Draft' }, deletedAt: null });

        it('목록 관계', async () => {
            const { included } = await get(app({ scope }), '/posts/p1?include=author.posts');
            expect(ids(included.filter((item: any) => item.type === 'post'))).toEqual(['p1']);
        });

        it('단일 관계는 범위 밖이면 null 이다', async () => {
            const body = await get(
                users({ scope: () => ({ id: 'u1' }) }),
                '/users/u1?include=posts.comments.author',
            );
            expect(JSON.stringify(body)).not.toContain('b@b.com');
        });

        it('관계 필터와 정렬', async () => {
            const target = app({ scope });
            const url = `/posts?${PAGE}&filter[author.posts.title_eq]=Draft`;
            expect((await get(target, url)).data).toEqual([]);
        });
    });

    describe('serializer 우회', () => {
        it('정확한 경로의 omit 이 루트 serialize 를 대신하지 않는다', async () => {
            const options = {
                serialize: { omit: ['email'] },
                serializeIncludes: { 'posts.author': { omit: ['name'] } },
            };
            const body = await get(users(options), '/users/u1?include=posts.author');
            expect(JSON.stringify(body)).not.toContain('a@a.com');
            const res = await request(users(options)).get(
                `/users?${PAGE}&filter[posts.author.email_start]=a`,
            );
            expect(res.status).toBe(400);
        });

        it('정확한 경로의 pick 은 그대로 따른다', async () => {
            const options = {
                serialize: { omit: ['email'] },
                serializeIncludes: { 'posts.author': { pick: ['email'] } },
            };
            const { included } = await get(users(options), '/users/u1?include=posts.author');
            const author = included.find((item: any) => item.type === 'user');
            expect(author.attributes).toEqual({ email: 'a@a.com' });
        });

        it.each(['/users/u1/posts', '/users/u1/relationships/posts'])(
            '함수형 루트 serializer 가 뺀 관계는 %s 로도 404',
            async (url) => {
                const serialize = ({ posts: _posts, ...rest }: any) => rest;
                expect((await request(users({ serialize })).get(url)).status).toBe(404);
            },
        );

        it('목록 serializer 가 뺀 행의 id 는 linkage 로도 나오지 않는다', async () => {
            const options = {
                serializeIncludes: {
                    posts: (posts: any[]) => posts.filter((p) => p.title !== 'Draft'),
                },
            };
            const { data } = await get(users(options), '/users/u1/relationships/posts');
            expect(ids(data)).toEqual(['p1', 'p3']);
        });

        it('함수형 serializer 는 select 와 무관하게 온전한 행을 받는다', async () => {
            const serialize = (u: any) => (u.name === 'Alice' ? { ...u, email: 'hidden' } : u);
            const { data } = await get(users({ serialize }), '/users/u1?select=email');
            expect(data.attributes).toEqual({ email: 'hidden' });
        });
    });

    describe('훅은 닿을 수 없는 행에 대해 불리지 않는다', () => {
        it.each([
            ['delete', '/posts/p2', 404],
            ['delete', '/posts/p3', 410],
            ['patch', '/posts/p2', 404],
            ['post', '/posts/p2/recover', 404],
            ['post', '/posts/p1/recover', 409],
        ] as const)('%s %s → %s', async (method, url, status) => {
            const hook = jest.fn();
            const target = app({
                ...SOFT,
                scope: () => ({ authorId: 'u1' }),
                hooks: { beforeDestroy: hook, beforeUpdate: hook, beforeRecover: hook },
            });
            const id = url.split('/')[2];
            const body = { data: { type: 'post', id, attributes: { title: 'x' } } };
            expect((await send(target, method, url, body)).status).toBe(status);
            expect(hook).not.toHaveBeenCalled();
        });
    });

    describe('페이지', () => {
        it.each([
            'page[offset]=0&page[cursor]=p1',
            'page[number]=0&page[cursor]=p1&page[size]=10',
            'page[number]=1&page[offset]=0&page[size]=1&page[limit]=1',
        ])('방식을 섞으면 400: %s', async (query) => {
            expect((await request(app()).get(`/posts?${query}`)).status).toBe(400);
        });

        it('볼 수 없는 행은 커서가 될 수 없다', async () => {
            const target = app({ ...SOFT, scope: () => ({ authorId: 'u1' }) });
            for (const id of ['p2', 'p3', 'nope']) {
                const res = await request(target).get(`/posts?page[cursor]=${id}&page[size]=1`);
                expect(res.status).toBe(400);
            }
        });

        it('정렬이 없어도 쪽 번호에서 커서로 이어 읽을 수 있다', async () => {
            await fixture.prisma.post.create({ data: { id: 'a0', title: 'Late', authorId: 'u1' } });
            const first = await get(app(), '/posts?page[number]=1&page[size]=2');
            const cursor = first.metadata.pagination.nextCursor;
            const rest = await get(app(), `/posts?page[cursor]=${cursor}&page[size]=10`);
            expect(ids([...first.data, ...rest.data])).toEqual(['a0', 'p1', 'p2', 'p3', 'p4']);
        });
    });

    it('select 와 include 를 함께 쓰면 둘 다 로드된다', async () => {
        const url = '/posts/p1?select=title,author.name&include=author.posts';
        const { included } = await get(app(), url);
        expect(included.map((item: any) => item.type)).toEqual(
            expect.arrayContaining(['user', 'post']),
        );
        const author = included.find((item: any) => item.type === 'user');
        expect(author.attributes).toEqual({ name: 'Alice' });
    });

    it('__proto__ 속성은 거부한다', async () => {
        const body =
            '{"data":{"type":"post","attributes":{"id":"px","title":"x","__proto__":{"authorId":"u1"}}}}';
        const seen = jest.fn();
        const res = await request(app({ hooks: { beforeCreate: seen } }))
            .post('/posts')
            .set('Content-Type', JSON_API)
            .send(body);
        expect(res.status).toBe(400);
        expect(seen).not.toHaveBeenCalled();
    });

    describe('/atomic', () => {
        it('다른 모델을 가리키는 작업은 거부한다', async () => {
            const res = await send(app(), 'post', '/posts/atomic', {
                'atomic:operations': [{ op: 'remove', ref: { type: 'user', id: 'p1' } }],
            });
            expect(res.status).toBe(400);
            expect(await fixture.prisma.post.count()).toBe(4);
        });

        it('폼 본문은 415 다', async () => {
            const res = await request(app())
                .post('/posts/atomic')
                .type('form')
                .send('atomic:operations[0][op]=remove&atomic:operations[0][ref][id]=p1');
            expect(res.status).toBe(415);
            expect(await fixture.prisma.post.count()).toBe(4);
        });
    });

    it('범위 밖의 행은 관계 라우트로도 고칠 수 없다', async () => {
        const target = users({ scope: () => ({ id: 'u1' }) });
        const res = await send(target, 'post', '/users/u2/relationships/posts', {
            data: [{ type: 'post', id: 'p1' }],
        });
        expect(res.status).toBe(404);
    });
});
