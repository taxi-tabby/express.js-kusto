import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { ExpressRouter } from '@lib/http/routing/expressRouter';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const JSON_API = 'application/vnd.api+json';

/** 관계를 쓴 뒤 저장된 행이 요청과 같고, scope 밖의 행이 있는지 드러나지 않는다. */
describe('CRUD 관계 쓰기 (통합)', () => {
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
    });

    const app = (model: string, options: any = {}) =>
        buildTestApp(fixture, { atomic: true, ...options }, model, '/rows');
    const send = (target: any, method: 'post' | 'patch' | 'delete', url: string, body: unknown) =>
        request(target)[method](url).set('Content-Type', JSON_API).send(JSON.stringify(body));
    const update = (target: any, type: string, id: string, attributes: any, relationships: any) =>
        send(target, 'patch', `/rows/${id}`, { data: { type, id, attributes, relationships } });
    const refs = (type: string, ...ids: string[]) => ({ data: ids.map((id) => ({ type, id })) });
    const ref = (type: string, id: string) => ({ data: { type, id } });

    const copy = (value: any): any => {
        if (Array.isArray(value)) return value.map(copy);
        if (typeof value !== 'object' || value === null) return value;
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
    };

    describe('목록 교체', () => {
        it('파서가 만든 값의 타입이 DB 와 달라도 남긴 행을 떼어내지 않는다', async () => {
            const { ledger } = fixture.prisma;
            await ledger.create({ data: { id: 10n, owner: 'a' } });
            for (const [id, owner] of [
                [11n, 'a'],
                [12n, 'a'],
                [13n, 'b'],
                [14n, 'a'],
            ] as const) {
                await ledger.create({ data: { id, owner, parentId: 10n } });
            }
            const target = app('Ledger', {
                scope: () => ({ owner: 'a' }),
                primaryKeyParser: ExpressRouter.parseInt,
            });
            const url = '/rows/10/relationships/children';
            const res = await send(target, 'patch', url, refs('ledger', '11', '12'));
            expect(res.status).toBe(204);
            const rows = await ledger.findMany({
                where: { parentId: 10n },
                orderBy: { id: 'asc' },
            });
            expect(rows.map((row: any) => Number(row.id))).toEqual([11, 12, 13]);
        });

        it('찾을 수 없는 id 가 있으면 말없이 떼어내지 않고 거부한다', async () => {
            const { comment } = fixture.prisma;
            const base = { body: 'x', postId: 'p1', authorId: 'u1' };
            await comment.create({ data: { id: 'c1', slug: 's1', ...base } });
            await comment.create({ data: { id: 'c2', slug: 's2', replyToId: 'c1', ...base } });
            await comment.create({ data: { id: 'c3', replyToId: 'c1', ...base } });
            const target = app('Comment', { primaryKey: 'slug' });
            const url = '/rows/s1/relationships/replies';
            const { body } = await request(target).get(url);
            expect((await send(target, 'patch', url, { data: body.data })).status).toBe(404);
            expect(await comment.count({ where: { replyToId: 'c1' } })).toBe(2);
            expect((await send(target, 'patch', url, refs('comment', 's2'))).status).toBe(204);
            expect(await comment.count({ where: { replyToId: 'c1' } })).toBe(1);
        });

        it('scope 가 있어도 많은 행을 한 번에 비운다', async () => {
            const { ledger } = fixture.prisma;
            await ledger.create({ data: { id: 1n, owner: 'a' } });
            await ledger.createMany({
                data: Array.from({ length: 1100 }, (_, index) => ({
                    id: BigInt(100 + index),
                    owner: 'a',
                    parentId: 1n,
                })),
            });
            const target = app('Ledger', { scope: () => ({ owner: 'a' }) });
            const url = '/rows/1/relationships/children';
            expect((await send(target, 'patch', url, { data: [] })).status).toBe(204);
            expect(await ledger.count({ where: { parentId: 1n } })).toBe(0);
        });

        it('훅이 데이터를 깊은 복사해도 보이지 않는 행은 이어진 채로 남는다', async () => {
            const { ledger } = fixture.prisma;
            await ledger.create({ data: { id: 1n, owner: 'a' } });
            await ledger.create({ data: { id: 2n, owner: 'a', parentId: 1n } });
            await ledger.create({ data: { id: 3n, owner: 'b', parentId: 1n } });
            const target = app('Ledger', {
                scope: () => ({ owner: 'a' }),
                hooks: { beforeUpdate: copy },
            });
            const url = '/rows/1/relationships/children';
            expect((await send(target, 'patch', url, refs('ledger', '2'))).status).toBe(204);
            expect(await ledger.count({ where: { parentId: 1n } })).toBe(2);
        });

        it('훅이 목록을 제자리에서 고치면 고친 목록으로 바꾼다', async () => {
            const { ledger } = fixture.prisma;
            await ledger.create({ data: { id: 1n, owner: 'a' } });
            for (const id of [2n, 3n]) {
                await ledger.create({ data: { id, owner: 'a', parentId: 1n } });
            }
            const beforeUpdate = (data: any) => {
                data.children.set = data.children.set.filter(({ id }: any) => id !== 2n);
                return data;
            };
            const target = app('Ledger', {
                scope: () => ({ owner: 'a' }),
                hooks: { beforeUpdate },
            });
            const url = '/rows/1/relationships/children';
            expect((await send(target, 'patch', url, refs('ledger', '2', '3'))).status).toBe(204);
            const linked = await ledger.findMany({ where: { parentId: 1n } });
            expect(linked.map(({ id }: any) => id)).toEqual([3n]);
        });
    });

    describe('열을 나눠 쓰는 외래 키', () => {
        const paper = (id: string) => fixture.prisma.paper.findUnique({ where: { id } });
        const inT1 = { scope: () => ({ tenant: 'T1' }) };
        beforeEach(async () => {
            for (const data of [
                { id: 'a', tenant: 'T1', no: 1, groupId: 'u1' },
                { id: 'b', tenant: 'T1', no: 2, groupId: 'u1', followNo: 1, parentNo: 1 },
                { id: 'c', tenant: 'T1', no: 3, groupId: 'u1', followNo: 1, parentNo: 1 },
                { id: 'hidden', tenant: 'T2', no: 1, groupId: 'u2' },
                { id: 'free', tenant: 'T1', no: 9 },
            ]) {
                await fixture.prisma.paper.create({ data });
            }
        });

        it.each([
            ['목록 교체', 'patch', refs('paper', 'c')],
            ['빼기', 'delete', refs('paper', 'b')],
        ] as const)('%s: 뺀 자식은 그 관계만 끊긴다', async (_name, method, body) => {
            for (const options of [{}, inT1]) {
                const target = app('Paper', options);
                const at = (name: string) => `/rows/a/relationships/${name}`;
                expect((await send(target, method, at('followers'), body)).status).toBe(204);
                expect((await send(target, method, at('children'), body)).status).toBe(204);
                expect(await paper('b')).toMatchObject({
                    tenant: 'T1',
                    groupId: 'u1',
                    followNo: null,
                    parentNo: null,
                });
                expect(await paper('c')).toMatchObject({ followNo: 1, parentNo: 1 });
                await fixture.prisma.paper.update({
                    where: { id: 'b' },
                    data: { followNo: 1, parentNo: 1 },
                });
            }
        });

        it('두 관계가 같은 열을 다르게 정하면 섞지 않고 거부한다', async () => {
            const target = app('Paper');
            const mixed = { follows: ref('paper', 'a'), group: ref('user', 'u2') };
            expect((await update(target, 'paper', 'free', {}, mixed)).status).toBe(422);
            const cleared = { group: { data: null }, follows: ref('paper', 'a') };
            expect((await update(target, 'paper', 'free', {}, cleared)).status).toBe(422);
            expect(await paper('free')).toMatchObject({ groupId: null, followNo: null });
            const same = { follows: ref('paper', 'a'), group: ref('user', 'u1') };
            expect((await update(target, 'paper', 'free', {}, same)).status).toBe(200);
            expect(await paper('free')).toMatchObject({ groupId: 'u1', followNo: 1 });
        });

        it('관계로 나눠 쓰는 열을 바꿔 범위 밖의 행을 가리키지 못한다', async () => {
            const target = app('Paper', inT1);
            const url = '/rows/b/relationships/group';
            const hidden = await send(target, 'patch', url, ref('user', 'u2'));
            expect(await paper('b')).toMatchObject({ groupId: 'u1', followNo: 1 });
            await fixture.prisma.paper.delete({ where: { id: 'hidden' } });
            const missing = await send(target, 'patch', url, ref('user', 'u2'));
            expect([hidden.status, missing.status]).toEqual([422, 422]);
            expect(hidden.body.errors[0].detail).toBe(missing.body.errors[0].detail);
            expect((await send(target, 'patch', url, ref('user', 'u1'))).status).toBe(204);
        });

        it('참조할 값이 비어 있는 행에는 이을 수 없다', async () => {
            const target = app('Paper');
            const own = await update(target, 'paper', 'b', {}, { follows: ref('paper', 'free') });
            expect(own.status).toBe(422);
            const url = '/rows/free/relationships/followers';
            expect((await send(target, 'post', url, refs('paper', 'b'))).status).toBe(422);
            const dropsLink = { beforeUpdate: ({ followers: _followers, ...data }: any) => data };
            const ignored = app('Paper', { hooks: dropsLink });
            expect((await send(ignored, 'post', url, refs('paper', 'b'))).status).toBe(204);
            expect(await paper('b')).toMatchObject({ groupId: 'u1', followNo: 1 });
        });
    });

    it('훅이 복합 외래 키의 한 열을 채워도 관계를 비울 수 있다', async () => {
        const { folder } = fixture.prisma;
        await folder.create({ data: { tenant: 'T1', no: 1, slug: 'a' } });
        const parent = { parentTenant: 'T1', parentNo: 1 };
        await folder.create({ data: { tenant: 'T1', no: 2, slug: 'b', ...parent } });
        const target = app('Folder', {
            primaryKey: 'slug',
            hooks: { beforeUpdate: (data: any) => ({ ...data, parentTenant: 'T1' }) },
        });
        const url = '/rows/b/relationships/parent';
        expect((await send(target, 'patch', url, { data: null })).status).toBe(204);
        expect((await folder.findUnique({ where: { slug: 'b' } })).parentNo).toBeNull();
    });

    it('비어 있는 필수 1:1 관계를 비우는 것은 성공하고, 있으면 거부한다', async () => {
        await fixture.prisma.badge.create({ data: { userId: 'u1', label: 'x' } });
        const none = { data: null };
        const target = app('User');
        expect((await send(target, 'patch', '/rows/u2/relationships/badge', none)).status).toBe(
            204,
        );
        const held = await send(target, 'patch', '/rows/u1/relationships/badge', none);
        expect(held.status).toBe(422);
        expect(held.body.errors[0].code).toBe('RELATIONSHIP_VIOLATION');
        expect(await fixture.prisma.badge.count()).toBe(1);
    });

    it('관계로도 기본 키를 바꿀 수 없다', async () => {
        await fixture.prisma.badge.create({ data: { userId: 'u1', label: 'x' } });
        for (const options of [{}, { scope: () => ({ label: 'x' }) }]) {
            const target = app('Badge', { primaryKey: 'userId', ...options });
            const url = '/rows/u1/relationships/user';
            expect((await send(target, 'patch', url, ref('user', 'u2'))).status).toBe(422);
            expect((await send(target, 'patch', url, ref('user', 'u1'))).status).toBe(204);
            const missing = '/rows/ghost/relationships/user';
            expect((await send(target, 'patch', missing, ref('user', 'u2'))).status).toBe(404);
        }
        expect((await fixture.prisma.badge.findMany()).map((row: any) => row.userId)).toEqual([
            'u1',
        ]);
    });

    it('기본 키를 나눠 쓰는 선택 관계는 비우거나 같은 키 안에서 바꿀 수 있다', async () => {
        const { draft, draftVersion } = fixture.prisma;
        for (const [draftId, no] of [
            ['d1', 1],
            ['d1', 2],
            ['d2', 1],
        ] as const) {
            await draftVersion.create({ data: { id: `${draftId}-${no}`, draftId, no } });
        }
        await draft.create({ data: { id: 'd1', currentNo: 1 } });
        const target = app('Draft');
        const url = '/rows/d1/relationships/current';
        const point = (id: string) => send(target, 'patch', url, ref('draftVersion', id));
        expect((await point('d2-1')).status).toBe(422);
        expect((await point('d1-2')).status).toBe(204);
        expect((await draft.findMany())[0]).toMatchObject({ id: 'd1', currentNo: 2 });
        expect((await send(target, 'patch', url, { data: null })).status).toBe(204);
        expect((await draft.findMany())[0]).toMatchObject({ id: 'd1', currentNo: null });
    });

    it('scope 가 바뀌는 관계 자체에 걸려 있어도 목록을 바꾼다', async () => {
        const { ledger } = fixture.prisma;
        await ledger.create({ data: { id: 1n, owner: 'a' } });
        await ledger.create({ data: { id: 2n, owner: 'a', parentId: 1n } });
        await ledger.create({ data: { id: 3n, owner: 'a' } });
        const scope = () => ({ OR: [{ children: { some: {} } }, { id: { gt: 1n } }] });
        const url = '/rows/1/relationships/children';
        const res = await send(app('Ledger', { scope }), 'patch', url, refs('ledger', '3'));
        expect(res.status).toBe(204);
        expect((await ledger.findMany({ where: { parentId: 1n } })).length).toBe(1);
    });

    it('훅이 복합 고유 키로 이어도 만들 수 있다', async () => {
        await fixture.prisma.draftVersion.create({ data: { id: 'v', draftId: 'd1', no: 1 } });
        const connect = { draftId_no: { draftId: 'd1', no: 1 } };
        const beforeCreate = ({ id: _id, ...data }: any) => ({ ...data, current: { connect } });
        const target = app('Draft', { hooks: { beforeCreate } });
        const draft = { type: 'draft', attributes: {} };
        expect((await send(target, 'post', '/rows', { data: draft })).status).toBe(201);
        await fixture.prisma.draft.deleteMany();
        const operations = [{ op: 'add', data: draft }];
        const batch = await send(target, 'post', '/rows/atomic', {
            'atomic:operations': operations,
        });
        expect(batch.status).toBe(200);
    });

    describe('scope 밖의 행과 없는 행', () => {
        const inU1 = { primaryKey: 'slug', scope: () => ({ authorId: 'u1' }) };
        const base = { body: 'x', postId: 'p1' };
        beforeEach(async () => {
            const { comment } = fixture.prisma;
            await comment.create({ data: { id: 'root', slug: 'root', authorId: 'u1', ...base } });
            await comment.create({
                data: { id: 'secret', slug: 'secret', authorId: 'u2', ...base },
            });
            await comment.create({ data: { id: 'n', authorId: 'u1', replyToId: 'root', ...base } });
        });

        it('primaryKey 가 빈 채로 만들어도 저장 결과를 확인한다', async () => {
            const target = app('Comment', inU1);
            const create = (attributes: any) =>
                send(target, 'post', '/rows', {
                    data: { type: 'comment', attributes: { ...base, ...attributes } },
                });
            expect((await create({ authorId: 'u2' })).status).toBe(403);
            expect((await create({ authorId: 'u1', replyToId: 'secret' })).status).toBe(422);
            expect((await create({ authorId: 'u1', replyToId: 'root' })).status).toBe(201);
            expect(await fixture.prisma.comment.count()).toBe(4);
        });

        const answers = async (run: (target: any, id: string) => Promise<any>, options: any) => {
            const seen = [];
            for (const id of ['secret', 'missing']) {
                const { status, body } = await run(app('Comment', options), id);
                const errors = body.errors.map(({ code, detail, source }: any) => ({
                    code,
                    detail,
                    source,
                }));
                seen.push(JSON.stringify({ status, errors }).split(id).join('?'));
            }
            return seen;
        };
        it.each([
            [
                '잘못된 관계',
                (t: any, id: string) => update(t, 'comment', id, {}, { nope: { data: null } }),
            ],
            [
                '없는 대상',
                (t: any, id: string) =>
                    send(t, 'patch', `/rows/${id}/relationships/replyTo`, ref('comment', 'gone')),
            ],
            [
                'atomic 의 뒤따르는 오류',
                (t: any, id: string) =>
                    send(t, 'post', '/rows/atomic', {
                        'atomic:operations': [
                            { op: 'remove', ref: { type: 'comment', id } },
                            {
                                op: 'add',
                                data: { type: 'comment', attributes: { body: { a: 1 } } },
                            },
                        ],
                    }),
            ],
            [
                'atomic 의 없는 대상',
                (t: any, id: string) =>
                    send(t, 'post', '/rows/atomic', {
                        'atomic:operations': [
                            {
                                op: 'update',
                                ref: { type: 'comment', id, relationship: 'replyTo' },
                                ...ref('comment', 'gone'),
                            },
                        ],
                    }),
            ],
        ])('URL 의 id: %s 에도 같은 답을 한다', async (_name, run) => {
            const [hidden, missing] = await answers(run, inU1);
            expect(hidden).toBe(missing);
        });

        it('atomic 의 before 훅이 거부해도 같은 답을 한다', async () => {
            const refuse = () => {
                throw new Error('refused');
            };
            const hooks = { beforeUpdate: refuse, beforeDestroy: refuse };
            for (const item of [
                (id: string) => ({ op: 'remove', ref: { type: 'comment', id } }),
                (id: string) => ({ op: 'update', data: { type: 'comment', id, attributes: {} } }),
            ]) {
                const run = (t: any, id: string) =>
                    send(t, 'post', '/rows/atomic', { 'atomic:operations': [item(id)] });
                const [hidden, missing] = await answers(run, { ...inU1, hooks });
                expect(hidden).toBe(missing);
                expect(hidden).toContain('404');
            }
        });

        it('atomic 의 앞선 작업이 만드는 행에는 before 훅을 부른다', async () => {
            const beforeUpdate = jest.fn((data: any) => ({ ...data, body: 'hooked' }));
            const beforeCreate = (data: any) => ({ ...data, slug: 'made' });
            const target = app('Comment', { ...inU1, hooks: { beforeCreate, beforeUpdate } });
            const attributes = { ...base, authorId: 'u1' };
            const res = await send(target, 'post', '/rows/atomic', {
                'atomic:operations': [
                    { op: 'add', data: { type: 'comment', attributes } },
                    { op: 'update', data: { type: 'comment', id: 'made', attributes: {} } },
                ],
            });
            expect(res.status).toBe(200);
            const made = await fixture.prisma.comment.findUnique({ where: { slug: 'made' } });
            expect(made.body).toBe('hooked');
        });

        it('atomic 의 앞선 작업이 관계로 id 를 정한 행도 이어서 고친다', async () => {
            const beforeUpdate = jest.fn((data: any) => data);
            const scope = () => ({ label: { not: 'hidden' } });
            for (const hooks of [undefined, { beforeUpdate }]) {
                await fixture.prisma.badge.deleteMany();
                const target = app('Badge', { primaryKey: 'userId', scope, hooks });
                const add = {
                    type: 'badge',
                    attributes: { label: 'a' },
                    relationships: { user: ref('user', 'u1') },
                };
                const change = { type: 'badge', id: 'u1', attributes: { label: 'b' } };
                const res = await send(target, 'post', '/rows/atomic', {
                    'atomic:operations': [
                        { op: 'add', data: add },
                        { op: 'update', data: change },
                    ],
                });
                expect(res.status).toBe(200);
                expect((await fixture.prisma.badge.findMany())[0].label).toBe('b');
            }
            expect(beforeUpdate).toHaveBeenCalledTimes(1);
        });

        it.each([{}, { softDelete: { enabled: true, field: 'hiddenAt' } }])(
            '요청이 보이게 만든 자식은 목록에 없어도 떼어내지 않는다 (%j)',
            async (options) => {
                const { comment } = fixture.prisma;
                const reply = { ...base, replyToId: 'root' };
                await comment.create({ data: { id: 'theirs', authorId: 'u2', ...reply } });
                const target = app('Comment', {
                    ...options,
                    scope: () => ({ OR: [{ authorId: 'u1' }, { replyTo: { is: { rank: 9 } } }] }),
                });
                const replies = refs('comment');
                const res = await update(target, 'comment', 'root', { rank: 9 }, { replies });
                expect(res.status).toBe(200);
                const find = (id: string) => comment.findUnique({ where: { id } });
                expect(await find('theirs')).toMatchObject({ replyToId: 'root', hiddenAt: null });
                const mine = await find('n');
                expect(mine.replyToId === null || mine.hiddenAt !== null).toBe(true);
            },
        );

        it('참조되는 열을 함께 바꿔도 뺀 자식을 소프트 삭제한다', async () => {
            const { comment } = fixture.prisma;
            const softDelete = { enabled: true, field: 'hiddenAt' };
            for (const options of [inU1, { primaryKey: 'slug' }]) {
                await comment.update({ where: { id: 'n' }, data: { hiddenAt: null } });
                const target = app('Comment', { ...options, softDelete });
                const row = await comment.findUnique({ where: { slug: 'root' } });
                const attributes = { id: `${row.id}-new` };
                const replies = refs('comment');
                const res = await update(target, 'comment', 'root', attributes, { replies });
                expect(res.status).toBe(200);
                expect((await comment.findUnique({ where: { id: 'n' } })).hiddenAt).not.toBeNull();
            }
        });

        it('저장하는 사이 범위를 벗어난 행을 되가져오지 못한다', async () => {
            const { ledger } = fixture.prisma;
            await ledger.create({ data: { id: 1n, owner: 'a' } });
            await ledger.create({ data: { id: 2n, owner: 'a', parentId: 1n } });
            // prismaManager 를 가짜로 바꾼 뒤에 불러와야 스키마를 읽는다.
            const { CrudRuntime } = require('@lib/crud/crudRuntime');
            const { prepareUpdate } = require('@lib/crud/crudWrites');
            const rt = new CrudRuntime('default', fixture.prisma, 'Ledger', {
                allowedAttributes: 'all',
                scope: () => ({ owner: 'a' }),
            });
            const data = {
                type: 'ledger',
                id: '1',
                attributes: { owner: 'a' },
                relationships: { children: { data: [] } },
            };
            const req = { params: { id: '1' }, query: {}, body: { data } } as any;
            const write = await prepareUpdate(rt, req);
            // 트랜잭션이 이 행을 확인한 바로 뒤에 다른 요청이 소유자를 바꾼 것을 흉내 낸다.
            const findFirst = async (query: any) => {
                const row = await ledger.findFirst(query);
                await ledger.update({ where: { id: 1n }, data: { owner: 'b' } });
                return row;
            };
            const model = new Proxy(ledger, {
                get: (target, key) => (key === 'findFirst' ? findFirst : target[key]),
            });
            const saved = write.execute({ Ledger: model, ledger: model });
            await expect(saved).rejects.toMatchObject({ code: 'P2025' });
            expect((await ledger.findUnique({ where: { id: 1n } })).owner).toBe('b');
        });

        it.each([{}, { softDelete: { enabled: true, field: 'hiddenAt' } }])(
            '저장하는 사이 다른 부모로 옮겨진 자식은 건드리지 않는다 (%j)',
            async (options) => {
                const { comment } = fixture.prisma;
                const { CrudRuntime } = require('@lib/crud/crudRuntime');
                const { prepareUpdate } = require('@lib/crud/crudWrites');
                const rt = new CrudRuntime('default', fixture.prisma, 'Comment', {
                    allowedAttributes: 'all',
                    ...options,
                    scope: () => ({ authorId: 'u1' }),
                });
                const relationships = { replies: { data: [] } };
                const data = { type: 'comment', id: 'root', relationships };
                const req = { params: { id: 'root' }, query: {}, body: { data } } as any;
                const write = await prepareUpdate(rt, req);
                // 떼어내는 문장 바로 앞에 다른 요청이 끼어든 것을 흉내 낸다.
                const updateMany = async (query: any) => {
                    await comment.update({ where: { id: 'n' }, data: { replyToId: 'secret' } });
                    return comment.updateMany(query);
                };
                const model = new Proxy(comment, {
                    get: (target, key) => (key === 'updateMany' ? updateMany : target[key]),
                });
                await write.execute({ Comment: model, comment: model });
                expect(await comment.findUnique({ where: { id: 'n' } })).toMatchObject({
                    replyToId: 'secret',
                    hiddenAt: null,
                });
            },
        );

        it('저장하는 사이 다른 표의 변경으로 범위를 벗어난 행도 되가져오지 못한다', async () => {
            const { ledger } = fixture.prisma;
            await ledger.create({ data: { id: 1n, owner: 'a' } });
            await ledger.create({ data: { id: 2n, owner: 'a' } });
            await ledger.create({ data: { id: 3n, owner: 'x', parentId: 1n } });
            const { CrudRuntime } = require('@lib/crud/crudRuntime');
            const { prepareUpdate } = require('@lib/crud/crudWrites');
            const rt = new CrudRuntime('default', fixture.prisma, 'Ledger', {
                allowedAttributes: 'all',
                scope: () => ({ OR: [{ owner: 'a' }, { parent: { is: { owner: 'a' } } }] }),
            });
            const attributes = { parentId: '2' };
            const relationships = { children: { data: [] } };
            const data = { type: 'ledger', id: '3', attributes, relationships };
            const write = await prepareUpdate(rt, {
                params: { id: '3' },
                query: {},
                body: { data },
            } as any);
            // 확인한 뒤, 떼어내기 바로 앞에 부모의 소유자가 바뀐 것을 흉내 낸다.
            const updateMany = async (query: any) => {
                await ledger.update({ where: { id: 1n }, data: { owner: 'b' } });
                return ledger.updateMany(query);
            };
            const model = new Proxy(ledger, {
                get: (target, key) => (key === 'updateMany' ? updateMany : target[key]),
            });
            const saved = write.execute({ Ledger: model, ledger: model });
            await expect(saved).rejects.toMatchObject({ code: 'P2025' });
            expect((await ledger.findUnique({ where: { id: 3n } })).parentId).toBe(1n);
        });

        it('외래 키 속성과 다른 오류가 겹쳐도 같은 답을 한다', async () => {
            const data = (id: string) => ({
                type: 'comment',
                attributes: { ...base, slug: 'new', authorId: 'u1', replyToId: id },
                relationships: { replies: refs('comment', 'root') },
            });
            const run = (t: any, id: string) => send(t, 'post', '/rows', { data: data(id) });
            const [hidden, missing] = await answers(run, inU1);
            expect(hidden).toBe(missing);
        });

        it('1:1 외래 키 속성의 중복 오류로 드러나지 않는다', async () => {
            const { paper } = fixture.prisma;
            await paper.create({ data: { id: 'mine', tenant: 'T1', no: 1 } });
            await paper.create({ data: { id: 'secret', tenant: 'T2', no: 1 } });
            await paper.create({ data: { id: 'holder', tenant: 'T2', no: 2, nextId: 'secret' } });
            const target = app('Paper', { scope: () => ({ tenant: 'T1' }) });
            const status = async (nextId: string) =>
                (await update(target, 'paper', 'mine', { nextId }, undefined)).status;
            expect([await status('secret'), await status('missing')]).toEqual([422, 422]);
            expect(await status('mine')).toBe(200);
        });

        it('빈 값과 글자가 같은 id 로도 범위 밖의 행에 이을 수 없다', async () => {
            const { comment } = fixture.prisma;
            for (const id of ['undefined', 'null']) {
                await comment.create({ data: { id, authorId: 'u2', ...base } });
            }
            const target = app('Comment', { scope: () => ({ authorId: 'u1' }) });
            const attributes = { ...base, authorId: 'u1', replyToId: 'undefined' };
            const data = { type: 'comment', attributes };
            expect((await send(target, 'post', '/rows', { data })).status).toBe(422);
            const linked = await update(
                target,
                'comment',
                'root',
                { replyToId: 'null' },
                undefined,
            );
            expect(linked.status).toBe(422);
        });

        it.each(['update', 'remove'])(
            'atomic: 앞선 작업이 범위 안으로 들여온 행도 훅 없이 %s 하지 않는다',
            async (op) => {
                const { comment } = fixture.prisma;
                await comment.update({ where: { id: 'secret' }, data: { replyToId: 'root' } });
                const target = app('Comment', {
                    hooks: { beforeUpdate: (data: any) => data, beforeDestroy: () => undefined },
                    scope: () => ({
                        OR: [{ authorId: 'u1' }, { replyTo: { is: { body: 'open' } } }],
                    }),
                });
                const item = { type: 'comment', id: 'secret' };
                const res = await send(target, 'post', '/rows/atomic', {
                    'atomic:operations': [
                        {
                            op: 'update',
                            data: { type: 'comment', id: 'root', attributes: { body: 'open' } },
                        },
                        op === 'remove'
                            ? { op, ref: item }
                            : { op, data: { ...item, attributes: { body: 'y' } } },
                    ],
                });
                expect(res.status).toBe(404);
                expect(await comment.findUnique({ where: { id: 'secret' } })).toMatchObject(base);
            },
        );

        it('범위 밖의 행에는 before 훅을 부르지 않는다', async () => {
            const beforeUpdate = jest.fn((data: any) => data);
            const beforeDestroy = jest.fn();
            const target = app('Comment', { ...inU1, hooks: { beforeUpdate, beforeDestroy } });
            for (const op of [
                {
                    op: 'update',
                    data: { type: 'comment', id: 'secret', attributes: { body: 'y' } },
                },
                { op: 'remove', ref: { type: 'comment', id: 'secret' } },
            ]) {
                const res = await send(target, 'post', '/rows/atomic', {
                    'atomic:operations': [op],
                });
                expect(res.status).toBe(404);
            }
            expect(beforeUpdate).not.toHaveBeenCalled();
            expect(beforeDestroy).not.toHaveBeenCalled();
        });
    });
});
