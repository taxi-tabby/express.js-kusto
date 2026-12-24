import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const ATOMIC = 'application/vnd.api+json; ext="https://jsonapi.org/ext/atomic"';

/**
 * `/atomic` 의 각 작업은 같은 일을 하는 개별 라우트(POST / · PATCH /:id · DELETE /:id)와
 * **같은 보호**를 받아야 한다 — 미들웨어, 검증, 훅, 소프트 삭제, 응답 serialize.
 */
describe('CRUD /atomic 보호 (통합)', () => {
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
        await fixture.prisma.user.create({ data: { id: 'u1', email: 'a@a.com', name: 'Alice' } });
        await fixture.prisma.user.create({ data: { id: 'u2', email: 'b@b.com', name: 'Bob' } });
    });

    function run(options: any, operations: unknown, headers: Record<string, string> = {}) {
        const app = buildTestApp(fixture, options, 'User', '/users');
        return request(app)
            .post('/users/atomic')
            .set('Content-Type', ATOMIC)
            .set(headers)
            .send(JSON.stringify({ 'atomic:operations': operations }));
    }

    const add = (id: string, extra: any = {}) => ({
        op: 'add',
        data: { type: 'user', attributes: { id, email: `${id}@x.com`, name: id, ...extra } },
    });
    const update = (id: string, attributes: any) => ({
        op: 'update',
        ref: { type: 'user', id },
        data: { type: 'user', id, attributes },
    });
    const remove = (id: string) => ({ op: 'remove', ref: { type: 'user', id } });
    const user = (id: string) => fixture.prisma.user.findUnique({ where: { id } });

    describe('미들웨어', () => {
        const deny = (action: string) => ({
            middleware: {
                [action]: [
                    (req: any, res: any, next: any) =>
                        req.get('x-role') === 'admin'
                            ? next()
                            : res.status(401).json({ blocked: action }),
                ],
            },
        });

        it.each([
            ['create', add('n1')],
            ['update', update('u1', { name: 'Hacked' })],
            ['destroy', remove('u1')],
        ])('%s 미들웨어가 막으면 그 응답이 나가고 아무것도 쓰지 않는다', async (action, op) => {
            const res = await run(deny(action), [update('u2', { name: 'First' }), op]);
            expect(res.status).toBe(401);
            expect(res.body).toEqual({ blocked: action });
            expect(await user('n1')).toBeNull();
            expect(await user('u1')).toMatchObject({ name: 'Alice' });
            // 앞선 (막히지 않은) 작업도 저장되지 않는다.
            expect(await user('u2')).toMatchObject({ name: 'Bob' });
        });

        it('미들웨어가 통과시키면 실행된다', async () => {
            const res = await run(deny('create'), [add('n1')], { 'x-role': 'admin' });
            expect(res.status).toBe(200);
            expect(await user('n1')).not.toBeNull();
        });

        it('미들웨어는 작업마다 그 작업의 :id 와 본문을 본다 (소유권 검사)', async () => {
            const seen: any[] = [];
            const res = await run(
                {
                    middleware: {
                        update: [
                            (req: any, _res: any, next: any) => {
                                seen.push([req.params.id, req.body.data.attributes]);
                                next();
                            },
                        ],
                    },
                },
                [update('u1', { name: 'A2' }), update('u2', { name: 'B2' })],
            );
            expect(res.status).toBe(200);
            expect(seen).toEqual([
                ['u1', { name: 'A2' }],
                ['u2', { name: 'B2' }],
            ]);
        });

        it('미들웨어가 next(err) 로 끝내면 오류로 응답하고 쓰지 않는다', async () => {
            const res = await run(
                {
                    middleware: {
                        create: [(_req: any, _res: any, next: any) => next(new Error('nope'))],
                    },
                },
                [add('n1')],
            );
            expect(res.status).toBe(500);
            expect(await user('n1')).toBeNull();
        });
    });

    describe('훅', () => {
        it('beforeCreate/beforeUpdate 가 바꾼 데이터가 저장된다', async () => {
            const res = await run(
                {
                    hooks: {
                        beforeCreate: (data: any) => ({ ...data, name: `${data.name}!` }),
                        beforeUpdate: (data: any) => ({ ...data, name: `${data.name}?` }),
                    },
                },
                [add('n1'), update('u1', { name: 'A' })],
            );
            expect(res.status).toBe(200);
            expect(await user('n1')).toMatchObject({ name: 'n1!' });
            expect(await user('u1')).toMatchObject({ name: 'A?' });
        });

        it('beforeDestroy 의 HttpRejection 은 그 상태로 응답하고 배치 전체를 쓰지 않는다', async () => {
            const { HttpRejection } = require('@lib/http/errors/httpRejection');
            const res = await run(
                {
                    hooks: {
                        beforeDestroy: (id: string) => {
                            if (id === 'u1') throw new HttpRejection(403, 'OWNER_ONLY', 'no');
                        },
                    },
                },
                [add('n1'), remove('u1')],
            );
            expect(res.status).toBe(403);
            expect(res.body.errors[0].code).toBe('OWNER_ONLY');
            expect(await user('n1')).toBeNull();
            expect(await user('u1')).not.toBeNull();
        });

        it('after 훅은 커밋된 뒤에만 실행된다 — 롤백된 배치에서는 불리지 않는다', async () => {
            const called: string[] = [];
            const hooks = {
                afterCreate: (r: any) => void called.push(`create:${r.id}`),
                afterUpdate: (r: any) => void called.push(`update:${r.id}`),
                afterDestroy: (id: string) => void called.push(`destroy:${id}`),
            };
            const failed = await run({ hooks }, [add('n1'), update('missing', { name: 'x' })]);
            expect(failed.status).toBe(404);
            expect(called).toEqual([]);

            const ok = await run({ hooks }, [add('n1'), update('u1', { name: 'x' }), remove('u2')]);
            expect(ok.status).toBe(200);
            expect(called).toEqual(['create:n1', 'update:u1', 'destroy:u2']);
        });
    });

    it('validation.create 를 통과하지 못한 작업은 422 로 거부된다', async () => {
        const res = await run(
            { validation: { create: { body: { email: { type: 'email', required: true } } } } },
            [{ op: 'add', data: { type: 'user', attributes: { id: 'n1', name: 'x' } } }],
        );
        expect(res.status).toBe(422);
        expect(await user('n1')).toBeNull();
    });

    it('소프트 삭제 모델의 remove 는 행을 지우지 않고 삭제 표시만 한다', async () => {
        const res = await run({ softDelete: { enabled: true, field: 'deletedAt' } }, [
            remove('u1'),
        ]);
        expect(res.status).toBe(200);
        const row = await user('u1');
        expect(row).not.toBeNull();
        expect(row.deletedAt).toBeInstanceOf(Date);
    });

    it('응답에 serialize 가 적용된다 — omit 한 필드는 나오지 않는다', async () => {
        const res = await run({ serialize: { omit: ['email'] } }, [
            add('n1'),
            update('u1', { name: 'A2' }),
        ]);
        expect(res.status).toBe(200);
        expect(res.text).not.toContain('@');
        expect(res.body['atomic:results'][0].data.attributes.name).toBe('n1');
        expect(res.body['atomic:results'][1].data.attributes.name).toBe('A2');
    });

    it('결과는 Atomic Operations 확장의 result object 모양이다 ({ data } / {})', async () => {
        const res = await run({}, [add('n1'), remove('u1')]);
        expect(res.status).toBe(200);
        expect(res.body['atomic:results']).toEqual([
            { data: expect.objectContaining({ type: 'user', id: 'n1' }) },
            {},
        ]);
    });

    it('중간 작업이 실패하면 앞선 작업도 되돌린다', async () => {
        const res = await run({}, [add('n1'), add('n2', { email: 'a@a.com' })]);
        expect(res.status).toBe(409);
        expect(await user('n1')).toBeNull();
    });

    it('update 는 ref 없이 data.id 만으로도 대상을 가리킬 수 있다 (확장 명세의 기본 예제)', async () => {
        const res = await run({}, [
            { op: 'update', data: { type: 'user', id: 'u1', attributes: { name: 'A2' } } },
        ]);
        expect(res.status).toBe(200);
        expect(await user('u1')).toMatchObject({ name: 'A2' });
    });

    it.each([
        ['배열이 아닌 operations', { op: 'add' }],
        ['객체가 아닌 작업', ['add']],
        ['null 작업', [null]],
        ['모르는 op', [{ op: 'upsert', data: { type: 'user', attributes: {} } }]],
        ['data 없는 add', [{ op: 'add' }]],
        ['data 없는 update', [{ op: 'update', ref: { type: 'user', id: 'u1' } }]],
        ['대상 id 없는 update', [{ op: 'update', data: { type: 'user', attributes: {} } }]],
        ['ref 없는 remove', [{ op: 'remove' }]],
        [
            'ref.id 와 data.id 가 다른 update',
            [
                {
                    op: 'update',
                    ref: { type: 'user', id: 'u1' },
                    data: { type: 'user', id: 'u2', attributes: { name: 'x' } },
                },
            ],
        ],
        ['href 대상', [{ op: 'remove', href: '/users/u1' }]],
        ['lid 대상', [{ op: 'remove', ref: { type: 'user', lid: 'a' } }]],
    ])('잘못된 요청은 400 으로 거부한다: %s', async (_name, operations) => {
        const res = await run({}, operations);
        expect(res.status).toBe(400);
        expect(res.body.errors[0].status).toBe('400');
        expect(await fixture.prisma.user.count()).toBe(2);
        expect(await user('u1')).toMatchObject({ name: 'Alice' });
    });

    it('한 요청의 작업 수에 상한이 있다 (maxAtomicOperations)', async () => {
        const options = { maxAtomicOperations: 2 };
        const over = await run(options, [add('n1'), add('n2'), add('n3')]);
        expect(over.status).toBe(400);
        expect(over.body.errors[0].detail).toContain('2');
        expect(await fixture.prisma.user.count()).toBe(2);
        expect((await run(options, [add('n1'), add('n2')])).status).toBe(200);
    });

    it('오류 응답은 몇 번째 작업이 문제인지 가리킨다', async () => {
        const res = await run({}, [add('n1'), { op: 'remove' }]);
        expect(res.status).toBe(400);
        expect(res.body.errors[0].source.pointer).toBe('/atomic:operations/1');
    });
});
