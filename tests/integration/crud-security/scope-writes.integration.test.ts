import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const JSON_API = 'application/vnd.api+json';

/** 저장한 결과도 `scope` 안에 있어야 한다: 쓰기로 행을 범위 밖에 두거나 밖의 행과 이을 수 없다. */
describe('CRUD scope 와 쓰기 결과 (통합)', () => {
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
            ['mine', 'u1', null],
            ['reply', 'u1', 'mine'],
            ['theirs', 'u2', null],
            ['theirReply', 'u2', 'mine'],
        ]) {
            await prisma.comment.create({
                data: { id, body: id, postId: 'p1', authorId, replyToId },
            });
        }
    });

    const scope = () => ({ authorId: 'u1' });
    const posts = (options: any = {}) => buildTestApp(fixture, { scope, ...options });
    const comments = (options: any = {}) =>
        buildTestApp(fixture, { scope, ...options }, 'Comment', '/comments');
    const send = (target: any, method: 'post' | 'patch' | 'delete', url: string, body: unknown) =>
        request(target)[method](url).set('Content-Type', JSON_API).send(JSON.stringify(body));
    const post = (id: string) => fixture.prisma.post.findUnique({ where: { id } });
    const comment = (id: string) => fixture.prisma.comment.findUnique({ where: { id } });
    const patchComment = (id: string, rest: any) =>
        send(comments(), 'patch', `/comments/${id}`, { data: { type: 'comment', id, ...rest } });

    describe('행을 범위 밖에 둘 수 없다', () => {
        const toU2 = { author: { data: { type: 'user', id: 'u2' } } };

        it.each([
            ['속성', { attributes: { title: 'x', authorId: 'u2' } }],
            ['관계', { attributes: { title: 'x' }, relationships: toU2 }],
        ])('update: %s', async (_name, rest) => {
            const res = await send(posts(), 'patch', '/posts/p1', {
                data: { type: 'post', id: 'p1', ...rest },
            });
            expect(res.status).toBe(403);
            expect(await post('p1')).toMatchObject({ title: 'Hello', authorId: 'u1' });
        });

        it('관계 라우트', async () => {
            const res = await send(posts(), 'patch', '/posts/p1/relationships/author', toU2.author);
            expect(res.status).toBe(403);
            expect((await post('p1')).authorId).toBe('u1');
        });

        it('create', async () => {
            const after = jest.fn();
            const res = await send(posts({ hooks: { afterCreate: after } }), 'post', '/posts', {
                data: { type: 'post', attributes: { id: 'px', title: 'x', authorId: 'u2' } },
            });
            expect(res.status).toBe(403);
            expect(await post('px')).toBeNull();
            expect(after).not.toHaveBeenCalled();
        });

        it('atomic 은 앞선 작업까지 되돌리고 어긋난 작업을 가리킨다', async () => {
            const res = await send(posts(), 'post', '/posts/atomic', {
                'atomic:operations': [
                    { op: 'update', data: { type: 'post', id: 'p1', attributes: { title: 'x' } } },
                    {
                        op: 'add',
                        data: {
                            type: 'post',
                            attributes: { id: 'px', title: 'x', authorId: 'u2' },
                        },
                    },
                ],
            });
            expect(res.status).toBe(403);
            expect(JSON.stringify(res.body.errors)).toContain('/atomic:operations/1');
            expect((await post('p1')).title).toBe('Hello');
            expect(await post('px')).toBeNull();
        });
    });

    it('범위 안의 쓰기는 그대로 된다 (beforeCreate 가 채운 값 포함)', async () => {
        const hooks = { beforeCreate: (data: any) => ({ ...data, authorId: 'u1' }) };
        const created = await send(posts({ hooks }), 'post', '/posts', {
            data: { type: 'post', attributes: { id: 'px', title: 'x', authorId: 'u2' } },
        });
        expect(created.status).toBe(201);
        expect((await post('px')).authorId).toBe('u1');
        const updated = await send(posts(), 'patch', '/posts/p1', {
            data: { type: 'post', id: 'p1', attributes: { title: 'New' } },
        });
        expect(updated.status).toBe(200);
        expect((await post('p1')).title).toBe('New');
    });

    describe('같은 모델의 관계', () => {
        it('외래 키 속성으로 범위 밖의 행을 가리킬 수 없다', async () => {
            const res = await patchComment('mine', { attributes: { replyToId: 'theirs' } });
            expect(res.status).toBe(422);
            expect(res.body.errors[0].source.pointer).toBe('/data/attributes/replyToId');
            expect((await comment('mine')).replyToId).toBeNull();

            const attributes = { id: 'cx', body: 'x', postId: 'p1', authorId: 'u1' };
            const created = await send(comments(), 'post', '/comments', {
                data: { type: 'comment', attributes: { ...attributes, replyToId: 'theirs' } },
            });
            expect(created.status).toBe(422);
            expect(await comment('cx')).toBeNull();
        });

        it('범위 안의 행과 null 은 받는다', async () => {
            const linked = await patchComment('mine', { attributes: { replyToId: 'reply' } });
            expect(linked.status).toBe(200);
            expect((await comment('mine')).replyToId).toBe('reply');
            const cleared = await patchComment('mine', { attributes: { replyToId: null } });
            expect(cleared.status).toBe(200);
            expect((await comment('mine')).replyToId).toBeNull();
        });

        it('범위 밖의 행은 관계에서 뺄 수 없다', async () => {
            const res = await send(comments(), 'delete', '/comments/mine/relationships/replies', {
                data: [{ type: 'comment', id: 'theirReply' }],
            });
            expect(res.status).toBe(422);
            expect((await comment('theirReply')).replyToId).toBe('mine');
        });

        it('목록을 통째로 바꿔도 범위 밖의 행은 그대로 이어져 있다', async () => {
            const res = await patchComment('mine', { relationships: { replies: { data: [] } } });
            expect(res.status).toBe(200);
            expect((await comment('reply')).replyToId).toBeNull();
            expect((await comment('theirReply')).replyToId).toBe('mine');
        });

        it.each([
            ['일반', {}],
            ['soft delete', { softDelete: { enabled: true, field: 'hiddenAt' } }],
        ])(
            '준비와 저장 사이에 이어진 범위 밖의 행도 건드리지 않는다 (%s)',
            async (_name, extra) => {
                // beforeUpdate 는 준비가 끝난 뒤, 저장 전에 돈다 — 그 사이의 다른 요청을 흉내 낸다.
                const beforeUpdate = async () => {
                    await fixture.prisma.comment.update({
                        where: { id: 'theirs' },
                        data: { replyToId: 'mine' },
                    });
                };
                const target = comments({ ...extra, hooks: { beforeUpdate } });
                const res = await send(target, 'patch', '/comments/mine', {
                    data: { type: 'comment', id: 'mine', relationships: { replies: { data: [] } } },
                });
                expect(res.status).toBe(200);
                expect(await comment('theirs')).toMatchObject({
                    hiddenAt: null,
                    replyToId: 'mine',
                });
            },
        );

        const replies = { replies: { data: [{ type: 'comment', id: 'other' }] } };
        const soft = { softDelete: { enabled: true, field: 'hiddenAt' } };
        const newComment = { id: 'cx', body: 'x', postId: 'p1', authorId: 'u1' };
        it.each<[string, any, 'post' | 'patch', string, any]>([
            ['추가', {}, 'post', '/comments/mine/relationships/replies', replies.replies],
            ['교체', {}, 'patch', '/comments/mine/relationships/replies', replies.replies],
            [
                'soft delete 교체',
                soft,
                'patch',
                '/comments/mine/relationships/replies',
                replies.replies,
            ],
            [
                'create',
                {},
                'post',
                '/comments',
                { data: { type: 'comment', attributes: newComment, relationships: replies } },
            ],
        ])(
            '준비와 저장 사이에 범위를 벗어난 행은 잇지 않는다 (%s)',
            async (_name, extra, method, url, body) => {
                const { prisma } = fixture;
                await prisma.comment.create({ data: { ...newComment, id: 'other' } });
                const moveAway = async () => {
                    await prisma.comment.update({
                        where: { id: 'other' },
                        data: { authorId: 'u2' },
                    });
                };
                const hooks = { beforeUpdate: moveAway, beforeCreate: moveAway };
                const res = await send(comments({ ...extra, hooks }), method, url, body);
                expect(res.status).toBe(422);
                expect((await comment('other')).replyToId).toBeNull();
                expect((await comment('reply')).hiddenAt).toBeNull();
                expect(await comment('cx')).toBeNull();
            },
        );

        it.each(['post', 'patch', 'delete'] as const)(
            '없는 행과 범위 밖의 행을 구별할 수 없다 (%s)',
            async (method) => {
                const url = '/comments/mine/relationships/replies';
                const answer = async (id: string) => {
                    const res = await send(comments(), method, url, {
                        data: [{ type: 'comment', id }],
                    });
                    return { status: res.status, errors: res.body.errors };
                };
                expect(await answer('nope')).toMatchObject({ status: 422 });
                expect((await answer('nope')).errors[0].detail).toBe(
                    (await answer('theirs')).errors[0].detail,
                );
            },
        );

        it('훅 호출 여부로도 없는 행과 범위 밖의 행을 구별할 수 없다', async () => {
            const beforeUpdate = jest.fn();
            for (const id of ['nope', 'theirs']) {
                await send(
                    comments({ hooks: { beforeUpdate } }),
                    'post',
                    '/comments/mine/relationships/replies',
                    { data: [{ type: 'comment', id }] },
                );
            }
            expect(beforeUpdate).not.toHaveBeenCalled();
        });

        it.each([
            [
                '관계',
                (id: string) => ({ relationships: { replyTo: { data: { type: 'comment', id } } } }),
            ],
            ['외래 키 속성', (id: string) => ({ attributes: { replyToId: id } })],
        ])('atomic 의 다른 작업이 실패해도 구별할 수 없다 (%s)', async (_name, link) => {
            const answer = async (id: string, next: any[]) => {
                const update = { op: 'update', data: { type: 'comment', id: 'mine', ...link(id) } };
                const res = await send(comments(), 'post', '/comments/atomic', {
                    'atomic:operations': [update, ...next],
                });
                expect(res.status).toBeGreaterThanOrEqual(400);
                const errors = res.body.errors.map(({ status, code, detail, source }: any) => ({
                    status,
                    code,
                    detail,
                    source,
                }));
                return { status: res.status, errors };
            };
            const invalid = {
                op: 'update',
                data: { type: 'comment', id: 'reply', attributes: { body: { set: 'x' } } },
            };
            for (const next of [[], [invalid]]) {
                expect(await answer('theirs', next)).toEqual(await answer('nope', next));
            }
        });

        it('행 자체가 범위를 벗어나는 요청과 섞어도 구별할 수 없다', async () => {
            for (const id of ['nope', 'theirs']) {
                const res = await patchComment('mine', {
                    attributes: { authorId: 'u2', replyToId: id },
                });
                expect(res.status).toBe(422);
                expect(res.body.errors[0].source.pointer).toBe('/data/attributes/replyToId');
            }
        });

        it('다른 외래 키의 오류는 그대로 알린다', async () => {
            const res = await patchComment('mine', {
                attributes: { replyToId: 'reply', postId: 'nope' },
            });
            expect(JSON.stringify(res.body)).not.toContain('replyToId');
            expect((await comment('mine')).replyToId).toBeNull();
        });

        it('atomic 의 앞선 작업이 만든 행은 이을 수 있고, 같은 행을 두 번 적어도 된다', async () => {
            const { prisma } = fixture;
            const attributes = { id: 'cx', body: 'x', postId: 'p1', authorId: 'u1' };
            const ref = { type: 'comment', id: 'cx' };
            const res = await send(comments(), 'post', '/comments/atomic', {
                'atomic:operations': [
                    { op: 'add', data: { type: 'comment', attributes } },
                    {
                        op: 'add',
                        ref: { type: 'comment', id: 'mine', relationship: 'replies' },
                        data: [ref, ref],
                    },
                ],
            });
            expect(res.status).toBe(200);
            expect(await prisma.comment.count({ where: { replyToId: 'mine' } })).toBe(3);
        });

        it('soft delete 로 목록을 바꿔도 범위 밖의 행에는 삭제 표시를 하지 않는다', async () => {
            const options = { softDelete: { enabled: true, field: 'hiddenAt' } };
            const res = await send(comments(options), 'patch', '/comments/mine', {
                data: { type: 'comment', id: 'mine', relationships: { replies: { data: [] } } },
            });
            expect(res.status).toBe(200);
            expect((await comment('reply')).hiddenAt).not.toBeNull();
            expect(await comment('theirReply')).toMatchObject({
                hiddenAt: null,
                replyToId: 'mine',
            });
        });
    });
});
