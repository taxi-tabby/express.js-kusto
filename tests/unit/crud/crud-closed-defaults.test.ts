// 적지 않은 것은 열리지 않는다: 관계, 받을 속성, 삭제된 행. 그리고 저장 뒤의 실패는 본문으로 알린다.
import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';

const mockItem = { id: 'p1', title: 'Hello', content: null, authorId: 'u1', deletedAt: null };
const mockCalls: { method: string; args: any }[] = [];
const mockModel = new Proxy(
    {},
    {
        get: (_target, method: string) => async (args: any) => {
            mockCalls.push({ method, args });
            if (method === 'count') return 1;
            if (method === 'findMany') return [{ ...mockItem }];
            return { ...mockItem, ...args?.data };
        },
    },
);
const mockClient: any = {
    Post: mockModel,
    $transaction: (run: (tx: any) => Promise<any>) => run(mockClient),
};

jest.mock('@lib/data/database/prismaManager', () => {
    const { buildFieldTypeMapFromSchema } = jest.requireActual('@lib/data/database/fieldTypeMap');
    const schema = fs.readFileSync(
        path.resolve('tests/_fixtures/test-schema.sqlite.prisma'),
        'utf-8',
    );
    const manager = {
        getWrap: () => mockClient,
        getProviderForDatabase: () => 'sqlite',
        getFieldTypeMap: (_name: string, model: string) =>
            buildFieldTypeMapFromSchema(schema, model),
    };
    return { prismaManager: manager, PrismaManager: { getInstance: () => manager } };
});
jest.mock('@lib/data/di/dependencyInjector', () => ({
    DependencyInjector: {
        getInstance: () => ({ getInjectedModules: () => ({}), getInjectedMiddlewares: () => ({}) }),
    },
}));
jest.mock('@lib/data/database/repositoryManager', () => ({
    repositoryManager: { getRepository: () => undefined, getAllRepositories: () => ({}) },
}));
jest.mock('@lib/data/di/kustoManager', () => ({ kustoManager: {} }));

import { ExpressRouter } from '@lib/http/routing/expressRouter';
import { log } from '@ext/winston';

const JSON_API = 'application/vnd.api+json';
const PAGE = 'page[number]=1&page[size]=10';

/** 응답 필드를 보지 않는 테스트는 전부 내보낸다. 고르지 않은 경우는 `boot` 로 본다. */
const app = (options: any) => boot({ serialize: 'all', serializeIncludes: 'all', ...options });

function boot(options: any) {
    const server = express();
    server.set('query parser', 'extended');
    server.use(express.json({ type: ['application/json', JSON_API] }));
    const router = new ExpressRouter();
    router.CRUD('default' as any, 'Post' as any, options);
    server.use('/posts', router.build());
    return server;
}

describe('CRUD 의 닫힌 기본값', () => {
    beforeEach(() => {
        mockCalls.length = 0;
    });

    describe('allowedIncludes 를 적지 않으면 관계를 볼 수 없다', () => {
        const read = { only: ['index', 'show'] };

        it.each([
            ['include', `/posts?${PAGE}&include=author`],
            ['중첩 include', '/posts/p1?include=comments.author'],
            ['select', '/posts/p1?select=title,author.email'],
            ['관계 필터', `/posts?${PAGE}&filter[author.email_start]=a`],
            ['관계 정렬', `/posts?${PAGE}&sort=author.email`],
        ])('%s 는 400 이고 조회하지 않는다', async (_name, url) => {
            expect((await request(app(read)).get(url)).status).toBe(400);
            expect(mockCalls).toEqual([]);
        });

        it.each(['/posts/p1/author', '/posts/p1/relationships/author'])(
            '%s 는 404',
            async (url) => {
                expect((await request(app(read)).get(url)).status).toBe(404);
                expect(mockCalls).toEqual([]);
            },
        );

        it('자기 필드의 조회 · 필터 · 정렬 · select 는 그대로 된다', async () => {
            const url = `/posts?${PAGE}&filter[title_eq]=Hello&sort=-title&select=title`;
            expect((await request(app(read)).get(url)).status).toBe(200);
        });

        it("적은 관계만, 'all' 이면 전부, 함께 싣는 관계는 적지 않아도 열린다", async () => {
            const include = async (options: any, name: string) =>
                (await request(app({ ...read, ...options })).get(`/posts/p1?include=${name}`))
                    .status;
            expect(await include({ allowedIncludes: ['author'] }, 'author')).toBe(200);
            expect(await include({ allowedIncludes: ['author'] }, 'comments')).toBe(400);
            expect(await include({ allowedIncludes: 'all' }, 'comments')).toBe(200);
            expect(await include({ defaultIncludes: ['author'] }, 'author')).toBe(200);
            expect(await include({ defaultIncludes: ['author'] }, 'comments')).toBe(400);
        });
    });

    describe('행을 돌려주는 액션을 열면 응답에 나갈 필드를 적어야 한다', () => {
        const all = { serialize: 'all', allowedAttributes: 'all' };
        const softDelete = { enabled: true, field: 'deletedAt' };

        it.each([
            ['only', { only: ['index', 'show'] }, /default\.Post: index, show .*serialize/],
            [
                'except',
                { except: ['destroy'], allowedAttributes: 'all' },
                /default\.Post: index, show, create, update 을.*serialize/,
            ],
            ['create', { only: ['create'], allowedAttributes: 'all' }, /create .*serialize/],
            ['recover', { only: ['recover'], softDelete }, /recover .*serialize/],
            ['빈 객체', { only: ['show'], serialize: {} }, /serialize/],
            ['값이 없는 pick', { only: ['show'], serialize: { pick: undefined } }, /serialize/],
            ['이름 하나', { only: ['show'], serialize: 'title' }, /serialize/],
        ])('%s: 모델과 고칠 방법을 알리며 던진다', (_name, options, message) => {
            expect(() => boot(options)).toThrow(message);
        });

        it.each([
            { only: ['destroy'] },
            // softDelete 가 없으면 복구 라우트가 없다.
            { except: ['index', 'show', 'create', 'update'] },
            { only: ['index'], serialize: 'all' },
            { only: ['index'], serialize: { pick: [] } },
            { only: ['index'], serialize: { omit: ['content'] } },
        ])('%j 는 부팅된다', (options) => {
            expect(() => boot(options)).not.toThrow();
        });

        it('열린 관계의 필드도 적어야 한다', () => {
            const open = (options: object) => () => boot({ only: ['show'], ...all, ...options });
            expect(open({ allowedIncludes: ['author'] })).toThrow(/author.*serializeIncludes/);
            expect(open({ defaultIncludes: ['author'] })).toThrow(/author.*serializeIncludes/);
            // 허용한 경로의 앞부분도 열린다.
            expect(
                open({
                    allowedIncludes: ['comments.author'],
                    serializeIncludes: { 'comments.author': 'all' },
                }),
            ).toThrow(/'comments'/);
            expect(open({ allowedIncludes: 'all' })).toThrow(/serializeIncludes/);
            expect(open({ allowedIncludes: 'all', serializeIncludes: { author: 'all' } })).toThrow(
                /'comments'/,
            );
            expect(
                open({ allowedIncludes: ['author'], serializeIncludes: { author: {} } }),
            ).toThrow(/author.*serializeIncludes/);
            expect(open({ allowedIncludes: ['author'], serializeIncludes: 'author' })).toThrow(
                /serializeIncludes/,
            );
        });

        it.each([
            { allowedIncludes: ['author'], serializeIncludes: { author: { pick: ['name'] } } },
            { allowedIncludes: 'all', serializeIncludes: 'all' },
            // 같은 모델은 한 번만, 루트로 돌아오는 경로는 serialize 로 이미 정했다.
            {
                allowedIncludes: ['comments.author', 'author.posts'],
                serializeIncludes: { comments: 'all', author: { pick: ['name'] } },
            },
        ])('%j 는 부팅된다', (options) => {
            expect(() => boot({ only: ['show'], serialize: 'all', ...options })).not.toThrow();
        });

        it('본문을 돌려주지 않는 액션만 열면 관계의 필드를 묻지 않는다', () => {
            expect(() => boot({ only: ['destroy'], allowedIncludes: ['author'] })).not.toThrow();
        });

        it('고르지 않은 필드는 응답에 없고, 필터와 정렬로도 알아낼 수 없다', async () => {
            const server = boot({ only: ['index', 'show'], serialize: { pick: ['title'] } });
            const res = await request(server).get('/posts/p1');
            expect(res.body.data.attributes).toEqual({ title: 'Hello' });
            for (const query of ['filter[authorId_start]=u', 'sort=authorId']) {
                expect((await request(server).get(`/posts?${PAGE}&${query}`)).status).toBe(400);
            }
        });

        it("'all' 이면 모든 필드가 나가고 필터와 정렬도 된다", async () => {
            const server = boot({ only: ['index', 'show'], serialize: 'all' });
            const res = await request(server).get('/posts/p1');
            expect(res.body.data.attributes).toMatchObject({ title: 'Hello', authorId: 'u1' });
            const url = `/posts?${PAGE}&filter[authorId_start]=u&sort=authorId`;
            expect((await request(server).get(url)).status).toBe(200);
        });

        it("관계의 'all' 은 같은 모델의 다른 항목이 감춘 필드를 되살리지 않는다", async () => {
            const filter = async (serializeIncludes: unknown) => {
                const server = boot({
                    only: ['index'],
                    serialize: 'all',
                    allowedIncludes: ['author', 'comments.author'],
                    serializeIncludes,
                });
                const url = `/posts?${PAGE}&filter[author.email_start]=a`;
                return (await request(server).get(url)).status;
            };
            expect(await filter('all')).toBe(200);
            expect(await filter({ comments: 'all', author: 'all' })).toBe(200);
            const hidden = { 'comments.author': { omit: ['email'] }, comments: 'all' };
            expect(await filter({ ...hidden, author: 'all' })).toBe(400);
        });

        it('열었지만 pick 에 없어 나가지 않는 관계는 경고한다', () => {
            const warn = jest.spyOn(log, 'Warn').mockImplementation(() => undefined as any);
            const options = {
                only: ['show'],
                allowedIncludes: ['author'],
                serializeIncludes: 'all',
            };
            boot({ ...options, serialize: { pick: ['title', 'author'] } });
            // 0.7.0 이전 안내의 예제
            boot({
                only: ['index', 'show'],
                allowedIncludes: ['author', 'comments.author'],
                serialize: { pick: ['title', 'author', 'comments'] },
                serializeIncludes: {
                    author: { pick: ['name'] },
                    comments: { pick: ['body', 'author'] },
                },
            });
            expect(warn).not.toHaveBeenCalled();
            boot({ ...options, serialize: { pick: ['title'] } });
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0]?.[0]).toContain('author');
            warn.mockRestore();
        });
    });

    describe('create 나 update 를 열면 allowedAttributes 를 적어야 한다', () => {
        it.each([
            ['only create', { only: ['create'] }, /default\.Post: create .*allowedAttributes/],
            [
                'except',
                { except: ['destroy'] },
                /default\.Post: create, update .*allowedAttributes/,
            ],
        ])('%s: 모델과 고칠 방법을 알리며 던진다', (_name, options, message) => {
            expect(() => app(options)).toThrow(message);
        });

        it.each([
            { only: ['index', 'show', 'destroy'] },
            { except: ['create', 'update'] },
            { only: ['create'], allowedAttributes: [] },
        ])('%j 는 부팅된다', (options) => {
            expect(() => app(options)).not.toThrow();
        });

        const patch = (allowedAttributes: unknown, attributes: object) =>
            request(app({ only: ['update'], allowedAttributes }))
                .patch('/posts/p1')
                .set('Content-Type', JSON_API)
                .send({ data: { type: 'post', id: 'p1', attributes } });

        it("적은 속성만, 'all' 이면 전부 받는다", async () => {
            expect((await patch(['title'], { title: 'x' })).status).toBe(200);
            expect((await patch('all', { content: 'x' })).status).toBe(200);
            mockCalls.length = 0;
            expect((await patch(['title'], { title: 'x', content: 'y' })).status).toBe(400);
            // 'all' 에 들어 있는 글자를 이름으로 쓰는 속성이 새지 않는지: 문자열 includes 와 헷갈리면 통과한다.
            expect((await patch([], { al: 'y' })).status).toBe(400);
            expect(mockCalls).toEqual([]);
        });
    });

    it('include_deleted 는 allowIncludeDeleted 를 적어야 쓸 수 있다', async () => {
        const get = async (allowIncludeDeleted?: unknown) => {
            const softDelete = { enabled: true, field: 'deletedAt', allowIncludeDeleted };
            const server = app({ only: ['index'], softDelete });
            return (await request(server).get(`/posts?${PAGE}&include_deleted=true`)).status;
        };
        expect(await get()).toBe(403);
        expect(await get(false)).toBe(403);
        expect(await get(() => false)).toBe(403);
        expect(await get(true)).toBe(200);
        expect(await get(() => true)).toBe(200);
    });

    describe('본문 없는 쓰기의 after 훅 실패는 200 과 meta 로 알린다', () => {
        let errorLog: jest.SpyInstance;
        beforeEach(() => {
            errorLog = jest.spyOn(log, 'Error').mockImplementation(() => undefined as any);
        });
        afterEach(() => errorLog.mockRestore());
        const fail = () => {
            throw new Error('mail server is down');
        };
        const failed = { jsonapi: { version: '1.1' }, meta: { afterCommitFailed: true } };

        it('완전 삭제', async () => {
            const remove = (hooks: object) =>
                request(app({ only: ['destroy'], hooks })).delete('/posts/p1');
            const res = await remove({ afterDestroy: fail });
            expect(res.status).toBe(200);
            expect(res.body).toEqual(failed);
            expect(res.headers['content-type']).toContain(JSON_API);
            expect(errorLog).toHaveBeenCalledTimes(1);
            const ok = await remove({ afterDestroy: () => undefined });
            expect(ok.status).toBe(204);
            expect(ok.text).toBe('');
        });

        it('관계 변경', async () => {
            const change = (hooks: object) =>
                request(app({ only: ['update'], allowedAttributes: ['author'], hooks }))
                    .patch('/posts/p1/relationships/author')
                    .set('Content-Type', JSON_API)
                    .send({ data: { type: 'user', id: 'u1' } });
            const res = await change({ afterUpdate: fail });
            expect(res.status).toBe(200);
            expect(res.body).toEqual(failed);
            expect((await change({})).status).toBe(204);
        });
    });
});
