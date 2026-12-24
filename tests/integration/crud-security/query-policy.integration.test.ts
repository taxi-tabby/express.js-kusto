import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const PAGE = 'page[number]=1&page[size]=10';

/**
 * 응답에서 감춘 필드는 **조건으로도** 쓸 수 없어야 한다.
 * `filter[secret_start]=a` 의 결과 개수, `sort=secret` 의 순서만으로도 값을 한 글자씩 알아낼 수 있다.
 */
describe('CRUD 조회 조건 정책 (통합)', () => {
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
    });

    const list = (options: any, query: string, model = 'Post', path = '/posts') =>
        request(buildTestApp(fixture, options, model, path)).get(`${path}?${PAGE}&${query}`);
    const ids = (res: any) => res.body.data.map((r: any) => r.id).sort();

    describe('감춘 필드', () => {
        it.each([
            ['omit 한 필드', { serialize: { omit: ['content'] } }],
            ['pick 하지 않은 필드', { serialize: { pick: ['id', 'title'] } }],
        ])('%s 로는 필터·정렬할 수 없다 (400)', async (_name, options) => {
            const filtered = await list(options, 'filter[content_start]=secret-a');
            expect(filtered.status).toBe(400);
            expect(filtered.body.errors[0].code).toBe('INVALID_FILTER');

            const sorted = await list(options, 'sort=-content');
            expect(sorted.status).toBe(400);
            expect(sorted.body.errors[0].code).toBe('INVALID_SORT');
        });

        it('OR 조건 안에서도 막힌다', async () => {
            const res = await list(
                { serialize: { omit: ['content'] } },
                'filter[or][0][title_eq]=none&filter[or][1][content_start]=secret-a',
            );
            expect(res.status).toBe(400);
            expect(res.body.errors[0].code).toBe('INVALID_FILTER');
        });

        it('보이는 필드는 그대로 필터·정렬된다', async () => {
            const res = await list(
                { serialize: { omit: ['content'] } },
                'filter[title_start]=He&sort=-title',
            );
            expect(res.status).toBe(200);
            expect(ids(res)).toEqual(['p1']);
        });

        it('관계 경로에도 serializeIncludes 가 적용된다', async () => {
            const options = { serializeIncludes: { author: { pick: ['id', 'name'] } } };
            const hidden = await list(options, 'filter[author.email_start]=a@');
            expect(hidden.status).toBe(400);
            expect((await list(options, 'sort=author.email')).status).toBe(400);

            const visible = await list(options, 'filter[author.name_eq]=Alice');
            expect(visible.status).toBe(200);
            expect(ids(visible)).toEqual(['p1']);
        });

        it('다른 경로로 돌아가도 같은 모델의 감춘 필드는 쓸 수 없다', async () => {
            // comments.author 도 User 다 — author 에만 pick 을 걸었어도 email 은 막혀야 한다.
            const options = { serializeIncludes: { author: { pick: ['id', 'name'] } } };
            const res = await list(options, 'filter[comments.author.email_start]=b@');
            expect(res.status).toBe(400);
        });

        it('감춘 필드의 거부 응답은 없는 필드의 거부 응답과 구별되지 않는다', async () => {
            const options = { serialize: { omit: ['content'] } };
            const hidden = await list(options, 'filter[content_eq]=x');
            const missing = await list(options, 'filter[nothere_eq]=x');
            const shape = (res: any, field: string) => ({
                status: res.status,
                code: res.body.errors[0].code,
                detail: res.body.errors[0].detail.split(field).join('<field>'),
            });
            expect(shape(hidden, 'content')).toEqual(shape(missing, 'nothere'));
        });

        it('함수형 serialize 는 무엇을 감추는지 알 수 없으므로, 허용 목록이 없으면 거부한다', async () => {
            const serialize = (row: any) => ({ id: row.id, title: row.title });
            const closed = await list({ serialize }, 'filter[content_start]=secret-a');
            expect(closed.status).toBe(400);
            expect(closed.body.errors[0].detail).toContain('allowedFilters');
            expect((await list({ serialize }, 'sort=content')).status).toBe(400);

            const opened = await list(
                { serialize, allowedFilters: ['title'], allowedSorts: ['title'] },
                'filter[title_eq]=Hello&sort=title',
            );
            expect(opened.status).toBe(200);
            expect(ids(opened)).toEqual(['p1']);
        });
    });

    describe('allowedFilters / allowedSorts', () => {
        it('목록에 없는 필드는 보이는 필드라도 거부한다', async () => {
            const options = { allowedFilters: ['title'], allowedSorts: ['title'] };
            expect((await list(options, 'filter[authorId_eq]=u1')).status).toBe(400);
            expect((await list(options, 'sort=authorId')).status).toBe(400);
            const ok = await list(options, 'filter[title_eq]=World&sort=-title');
            expect(ok.status).toBe(200);
            expect(ids(ok)).toEqual(['p2']);
        });

        it('빈 목록이면 어떤 필터·정렬도 받지 않는다', async () => {
            const options = { allowedFilters: [], allowedSorts: [] };
            expect((await list(options, 'filter[title_eq]=World')).status).toBe(400);
            expect((await list(options, 'sort=title')).status).toBe(400);
            expect((await list(options, '')).status).toBe(200);
        });

        it('서버가 명시했다면 감춘 필드도 조건으로 쓸 수 있다', async () => {
            const res = await list(
                { serialize: { omit: ['content'] }, allowedFilters: ['content'] },
                'filter[content_eq]=secret-b',
            );
            expect(res.status).toBe(200);
            expect(ids(res)).toEqual(['p2']);
            expect(res.text).not.toContain('secret-b"');
        });

        it('관계 경로를 허용할 수 있다', async () => {
            const options = {
                allowedFilters: ['author.name'],
                allowedIncludes: [],
            };
            const ok = await list(options, 'filter[author.name_eq]=Bob');
            expect(ok.status).toBe(200);
            expect(ids(ok)).toEqual(['p2']);
            expect((await list(options, 'filter[author.email_eq]=b@b.com')).status).toBe(400);
        });
    });

    describe('include 정책은 다른 파라미터로 우회할 수 없다', () => {
        const options = { allowedIncludes: ['comments'], includeMerge: true };

        it.each([
            ['filter', 'filter[author.name_eq]=Alice'],
            ['sort', 'sort=author.name'],
            ['select (관계 전체)', 'select=title,author'],
            ['select (관계 필드)', 'select=title,author.email'],
        ])('허용되지 않은 관계는 %s 로도 접근할 수 없다', async (_name, query) => {
            const res = await list(options, query);
            expect(res.status).toBe(400);
            expect(res.text).not.toContain('a@a.com');
        });

        it('maxIncludeDepth 도 select 에 적용된다', async () => {
            const res = await list({ maxIncludeDepth: 1 }, 'select=comments.author.name');
            expect(res.status).toBe(400);
            expect(res.body.errors[0].code).toBe('INCLUDE_DEPTH_EXCEEDED');
        });
    });

    describe('값으로 연산자를 넣을 수 없다', () => {
        it.each([
            ['중첩 연산자', 'filter[title_eq][startsWith]=H'],
            ['중첩 not', 'filter[title_eq][not]=zzz'],
            ['관계 연산자', 'filter[author_eq][email][startsWith]=a'],
            ['논리 연산자 NOT', 'filter[NOT][title]=Hello'],
            ['논리 연산자 AND', 'filter[AND][0][title]=Hello'],
            ['in 안의 객체', 'filter[title_in][0][startsWith]=H'],
            ['단일 값 연산자에 배열', 'filter[title_eq]=Hello&filter[title_eq]=World'],
            ['커서에 객체', ''],
        ])('%s 는 400 으로 거부한다', async (_name, query) => {
            const app = buildTestApp(fixture);
            const url = query
                ? `/posts?${PAGE}&${query}`
                : '/posts?page[cursor][startsWith]=p&page[size]=10';
            const res = await request(app).get(url);
            expect(res.status).toBe(400);
            expect(res.body.data).toBeUndefined();
        });

        it('관계 자체나 관계 이름으로는 필터할 수 없다', async () => {
            expect((await list({}, 'filter[author_eq]=u1')).status).toBe(400);
            expect((await list({}, 'filter[author_not_null]=true')).status).toBe(400);
        });
    });

    describe('페이지 크기 상한', () => {
        async function seedMany(count: number) {
            await fixture.prisma.tag.createMany({
                data: Array.from({ length: count }, (_, i) => ({
                    id: `t${String(i).padStart(4, '0')}`,
                    name: `tag${i}`,
                })),
            });
        }

        it('maxPageSize 를 넘으면 400 이고 최댓값을 알려 준다', async () => {
            const app = buildTestApp(fixture, { maxPageSize: 5 }, 'Tag', '/tags');
            const res = await request(app).get('/tags?page[number]=1&page[size]=6');
            expect(res.status).toBe(400);
            expect(res.body.errors[0].code).toBe('INVALID_PAGE_SIZE');
            expect(res.body.errors[0].detail).toContain('5');
            expect((await request(app).get('/tags?page[number]=1&page[size]=5')).status).toBe(200);
        });

        it('옵션을 주지 않아도 기본 상한이 있다', async () => {
            const app = buildTestApp(fixture, {}, 'Tag', '/tags');
            const res = await request(app).get('/tags?page[number]=1&page[size]=1000000');
            expect(res.status).toBe(400);
            expect(res.body.errors[0].code).toBe('INVALID_PAGE_SIZE');
        });

        it('커서 모드에서도 page[size] 만큼만 읽는다', async () => {
            await seedMany(20);
            const app = buildTestApp(fixture, {}, 'Tag', '/tags');
            const res = await request(app).get('/tags?page[cursor]=t0003&page[size]=4&sort=id');
            expect(res.status).toBe(200);
            // 커서가 가리키는 행은 이미 받은 마지막 행이므로 다음 행부터 시작한다.
            expect(res.body.data.map((r: any) => r.id)).toEqual([
                't0004',
                't0005',
                't0006',
                't0007',
            ]);
            const over = await request(app).get('/tags?page[cursor]=t0003&page[size]=1000000');
            expect(over.status).toBe(400);
        });
    });

    it('filter[or] 의 큰 인덱스가 서버를 멈추게 하지 않는다', async () => {
        const started = Date.now();
        const res = await list(
            {},
            'filter[or][999999999][title_eq]=Hello&filter[or][4000000000][title_eq]=World',
        );
        expect(res.status).toBe(200);
        expect(ids(res)).toEqual(['p1', 'p2']);
        expect(Date.now() - started).toBeLessThan(3000);
    });

    it('beforeIndex 훅이 던진 HttpRejection 은 그 상태로 응답한다', async () => {
        const { HttpRejection } = require('@lib/http/errors/httpRejection');
        const reject = () => {
            throw new HttpRejection(403, 'NO_TENANT', 'tenant required');
        };
        const app = buildTestApp(fixture, { hooks: { beforeIndex: reject, beforeShow: reject } });
        for (const url of [`/posts?${PAGE}`, '/posts/p1']) {
            const res = await request(app).get(url);
            expect(res.status).toBe(403);
            expect(res.body.errors[0].code).toBe('NO_TENANT');
        }
    });

    it('삭제 여부 확인(410)이 beforeShow 의 조건을 넘어 존재를 알리지 않는다', async () => {
        await fixture.prisma.post.update({ where: { id: 'p2' }, data: { deletedAt: new Date() } });
        const app = buildTestApp(fixture, {
            softDelete: { enabled: true, field: 'deletedAt' },
            hooks: {
                beforeShow: (options: any) => ({
                    ...options,
                    where: { ...options.where, authorId: 'u1' },
                }),
            },
        });
        // u1 에게 p2(u2 의 삭제된 글)는 "없는 글"이어야 한다.
        expect((await request(app).get('/posts/p2')).status).toBe(404);
        await fixture.prisma.post.update({ where: { id: 'p1' }, data: { deletedAt: new Date() } });
        expect((await request(app).get('/posts/p1')).status).toBe(410);
    });
});
