import request from 'supertest';
import { bootDbFixture, truncateAll, DbFixture } from '@tests/_setup/db-fixture';
import { applyPrismaManagerMock, buildTestApp } from '../_shared/test-app';

const JSON_API = 'application/vnd.api+json';
const ATOMIC = `${JSON_API}; ext="https://jsonapi.org/ext/atomic"`;

/**
 * after 훅은 커밋된 뒤에 돈다. 훅이 실패해도 저장은 이미 끝났으므로 실패로 답하면 클라이언트가
 * 다시 보내 중복 저장한다. 성공으로 답하되, 훅이 응답을 가릴 수도 있었으므로 속성은 싣지 않는다.
 */
describe('CRUD after 훅의 실패 (통합)', () => {
    let fixture: DbFixture;
    let errorLog: jest.SpyInstance;

    beforeAll(async () => {
        fixture = await bootDbFixture();
        applyPrismaManagerMock(fixture);
    });
    afterAll(async () => {
        await fixture.teardown();
    });
    beforeEach(async () => {
        await fixture.prisma.user.create({ data: { id: 'u1', email: 'a@a.com', name: 'Alice' } });
        await fixture.prisma.user.create({ data: { id: 'u2', email: 'b@b.com', name: 'Bob' } });
        errorLog = jest.spyOn(require('@ext/winston').log, 'Error').mockImplementation(() => {});
    });
    afterEach(async () => {
        errorLog.mockRestore();
        await truncateAll(fixture);
    });

    const softDelete = { enabled: true, field: 'deletedAt' };
    const fail = () => {
        throw new Error('mail server is down');
    };
    const everyAfter = (value: any) => ({
        afterCreate: () => value,
        afterUpdate: () => value,
        afterRecover: () => value,
    });
    const app = (options: any) => buildTestApp(fixture, options, 'User', '/users');
    const user = (id: string) => fixture.prisma.user.findUnique({ where: { id } });
    const body = (id: string | undefined, attributes: any) =>
        JSON.stringify({ data: { type: 'user', ...(id && { id }), attributes } });

    function expectSaved(res: request.Response, status: number, id: string) {
        expect(res.status).toBe(status);
        expect(res.body.data).toMatchObject({ type: 'user', id });
        expect(res.body.data).not.toHaveProperty('attributes');
        expect(res.body.meta).toMatchObject({ afterCommitFailed: true });
        expect(res.text).not.toContain('mail server');
        expect(errorLog).toHaveBeenCalledTimes(1);
    }

    it('생성: 201 이고 행이 남는다', async () => {
        const res = await request(app({ hooks: { afterCreate: async () => fail() } }))
            .post('/users')
            .set('Content-Type', JSON_API)
            .send(body(undefined, { id: 'n1', email: 'n@x.com', name: 'New' }));
        expectSaved(res, 201, 'n1');
        expect(await user('n1')).not.toBeNull();
    });

    it('수정: 200 이고 값이 저장된다. 훅이 행을 고치다 실패해도 id 는 저장된 값이다', async () => {
        const hooks = {
            afterUpdate: (row: any) => {
                delete row.id;
                fail();
            },
        };
        const res = await request(app({ hooks }))
            .patch('/users/u1')
            .set('Content-Type', JSON_API)
            .send(body('u1', { name: 'A2' }));
        expectSaved(res, 200, 'u1');
        expect(await user('u1')).toMatchObject({ name: 'A2' });
    });

    it('HttpRejection 도 저장을 되돌리지 못하므로 성공으로 답한다', async () => {
        const { HttpRejection } = require('@lib/http/errors/httpRejection');
        const afterUpdate = () => {
            throw new HttpRejection(403, 'NOPE', 'no');
        };
        const res = await request(app({ hooks: { afterUpdate } }))
            .patch('/users/u1')
            .set('Content-Type', JSON_API)
            .send(body('u1', { name: 'A2' }));
        expectSaved(res, 200, 'u1');
    });

    it('삭제와 복구', async () => {
        const hard = await request(app({ hooks: { afterDestroy: fail } })).delete('/users/u2');
        expect(hard.status).toBe(200);
        expect(hard.body.meta).toEqual({ afterCommitFailed: true });
        expect(await user('u2')).toBeNull();
        expect(errorLog).toHaveBeenCalledTimes(1);

        const soft = await request(app({ softDelete, hooks: { afterDestroy: fail } })).delete(
            '/users/u1',
        );
        expect(soft.status).toBe(200);
        expect(soft.body.meta).toMatchObject({ operation: 'soft_delete', afterCommitFailed: true });

        errorLog.mockClear();
        const recovered = await request(app({ softDelete, hooks: { afterRecover: fail } })).post(
            '/users/u1/recover',
        );
        expectSaved(recovered, 200, 'u1');
        expect((await user('u1')).deletedAt).toBeNull();
    });

    it('/atomic: 한 훅이 실패해도 나머지 훅이 돌고, 그 결과에만 표시된다', async () => {
        const called: string[] = [];
        const hooks = {
            afterUpdate: (row: any) => {
                called.push(row.id);
                if (row.id === 'u1') fail();
            },
            afterDestroy: (id: string) => {
                called.push(id);
                fail();
            },
        };
        const update = (id: string) => ({
            op: 'update',
            data: { type: 'user', id, attributes: { name: 'x' } },
        });
        await fixture.prisma.user.create({ data: { id: 'u3', email: 'c@c.com', name: 'C' } });
        const res = await request(app({ hooks }))
            .post('/users/atomic')
            .set('Content-Type', ATOMIC)
            .send(
                JSON.stringify({
                    'atomic:operations': [
                        update('u1'),
                        { op: 'remove', ref: { type: 'user', id: 'u3' } },
                        update('u2'),
                    ],
                }),
            );
        expect(res.status).toBe(200);
        expect(called).toEqual(['u1', 'u3', 'u2']);
        const [first, second, third] = res.body['atomic:results'];
        expect(first.data).toMatchObject({ type: 'user', id: 'u1' });
        expect(first.data).not.toHaveProperty('attributes');
        expect(first.meta).toEqual({ afterCommitFailed: true });
        expect(second).toEqual({ meta: { afterCommitFailed: true } });
        expect(third.data.attributes.name).toBe('x');
        expect(third).not.toHaveProperty('meta');
        expect(errorLog).toHaveBeenCalledTimes(2);
    });

    describe('저장된 뒤 응답을 만들다 실패해도 저장은 성공으로 답한다', () => {
        it.each([
            ['serialize 함수가 던짐', { serialize: () => fail() }],
            ['after 훅이 id 없는 값을 돌려줌', { hooks: everyAfter({ email: 'x' }) }],
        ])('%s', async (_name, options) => {
            const created = await request(app(options))
                .post('/users')
                .set('Content-Type', JSON_API)
                .send(body(undefined, { id: 'n1', email: 'n@x.com', name: 'New' }));
            expectSaved(created, 201, 'n1');
            errorLog.mockClear();

            const updated = await request(app(options))
                .patch('/users/u1')
                .set('Content-Type', JSON_API)
                .send(body('u1', { name: 'A2' }));
            expectSaved(updated, 200, 'u1');
            errorLog.mockClear();

            await fixture.prisma.user.update({
                where: { id: 'u1' },
                data: { deletedAt: new Date() },
            });
            const recovered = await request(app({ ...options, softDelete })).post(
                '/users/u1/recover',
            );
            expectSaved(recovered, 200, 'u1');
        });

        it('/atomic 은 그 작업에만 표시한다', async () => {
            const serialize = (row: any) => (row.id === 'u1' ? fail() : row);
            const operations = ['u1', 'u2'].map((id) => ({
                op: 'update',
                data: { type: 'user', id, attributes: { name: 'x' } },
            }));
            const res = await request(app({ serialize }))
                .post('/users/atomic')
                .set('Content-Type', ATOMIC)
                .send(JSON.stringify({ 'atomic:operations': operations }));
            expect(res.status).toBe(200);
            const [first, second] = res.body['atomic:results'];
            expect(first.data).not.toHaveProperty('attributes');
            expect(first.meta).toEqual({ afterCommitFailed: true });
            expect(second.data.attributes.name).toBe('x');
        });
    });

    it('훅이 성공하면 응답에 표시가 없다', async () => {
        const res = await request(app({ hooks: { afterUpdate: () => undefined } }))
            .patch('/users/u1')
            .set('Content-Type', JSON_API)
            .send(body('u1', { name: 'A2' }));
        expect(res.body.data.attributes.name).toBe('A2');
        expect(res.body.meta?.afterCommitFailed).toBeUndefined();
    });
});
