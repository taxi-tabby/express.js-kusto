import { PrismaManager } from '@lib/data/database/prismaManager';

/**
 * getWrap() 프록시의 재시도 규칙.
 * 가짜 클라이언트는 Prisma 7 의 계약(늦게 시작하는 PrismaPromise, 배열 $transaction 의 요소 검사)을
 * 그대로 흉내 낸다.
 */
function prismaPromise(run: (inTransaction: boolean) => Promise<any>, extra: object = {}): any {
    return {
        then: (a: any, b: any) => run(false).then(a, b),
        catch: (a: any) => run(false).catch(a),
        finally: (a: any) => run(false).finally(a),
        requestTransaction: () => run(true),
        [Symbol.toStringTag]: 'PrismaPromise',
        ...extra,
    };
}

const failure = (code: string, message = 'db error'): Error =>
    Object.assign(new Error(message), { code });

describe('getWrap 재시도 규칙', () => {
    let manager: any;
    let executed: string[];
    let errors: Error[];
    let client: any;

    const operation = (name: string, extra: (args: any) => object = () => ({})) =>
        jest.fn((args?: any) =>
            prismaPromise(async (inTransaction) => {
                executed.push(inTransaction ? `tx:${name}` : name);
                const error = errors.shift();
                if (error) throw error;
                return { name, args };
            }, extra(args)),
        );

    beforeEach(() => {
        jest.useFakeTimers();
        executed = [];
        errors = [];
        client = {
            user: {
                create: operation('create'),
                findUnique: operation('findUnique', () => ({
                    posts: () =>
                        prismaPromise(async () => {
                            executed.push('findUnique.posts');
                            return ['p1'];
                        }),
                })),
            },
            $executeRaw: operation('$executeRaw'),
            $transaction: jest.fn(async (work: any) => {
                if (Array.isArray(work)) {
                    const items = work.map((item) => {
                        if (item?.[Symbol.toStringTag] !== 'PrismaPromise') {
                            throw new Error(
                                'All elements of the array need to be Prisma Client promises.',
                            );
                        }
                        return item.requestTransaction({ kind: 'batch' });
                    });
                    return Promise.all(items);
                }
                const error = errors.shift();
                if (error) throw error;
                return work(client);
            }),
        };
        manager = PrismaManager.getInstance();
        manager.databases = new Map([['test', client]]);
        manager.initialized = true;
        manager.reconnectDatabase = jest.fn(async () => true);
    });

    afterEach(() => {
        jest.useRealTimers();
        delete manager.reconnectDatabase;
        manager.databases = new Map();
        manager.initialized = false;
    });

    it('$extends 는 프록시가 아니라 실제 클라이언트에서 실행된다', () => {
        // Prisma 의 $extends 는 this._extensions 에 덧붙인 새 클라이언트를 만든다.
        client._extensions = { append: (extension: object) => [extension] };
        client.$extends = function (this: any, extension: object) {
            return { applied: this._extensions.append(extension) };
        };

        expect(manager.getWrap('test').$extends({ name: 'x' })).toEqual({
            applied: [{ name: 'x' }],
        });
    });

    async function settle(promise: PromiseLike<any>): Promise<any> {
        const outcome = Promise.resolve(promise).then(
            (value) => ({ value }),
            (error) => ({ error }),
        );
        await jest.advanceTimersByTimeAsync(20000);
        return outcome;
    }

    it.each([
        ['P1017', failure('P1017')],
        ['ECONNRESET', failure('ECONNRESET')],
        ['pg 의 연결 끊김 메시지', new Error('Connection terminated unexpectedly')],
        [
            'P2010 안의 57P01',
            Object.assign(failure('P2010'), {
                meta: { driverAdapterError: { cause: { originalCode: '57P01' } } },
            }),
        ],
    ])('이미 보낸 뒤 끊긴 오류(%s)면 create 를 다시 실행하지 않는다', async (_label, error) => {
        errors = [error];

        const outcome = await settle(manager.getWrap('test').user.create({ data: {} }));

        expect(outcome.error).toBe(error);
        expect(executed).toEqual(['create']);
    });

    it('이미 보낸 뒤 끊긴 오류면 원시 쿼리를 다시 실행하지 않는다', async () => {
        errors = [failure('P1017')];

        const outcome = await settle(manager.getWrap('test').$executeRaw`UPDATE t SET n = n + 1`);

        expect(outcome.error).toMatchObject({ code: 'P1017' });
        expect(executed).toEqual(['$executeRaw']);
    });

    it('이미 보낸 뒤 끊긴 오류라도 읽기는 재연결 후 다시 실행한다', async () => {
        errors = [failure('P1017')];

        const outcome = await settle(manager.getWrap('test').user.findUnique({ where: {} }));

        expect(outcome.value).toEqual({ name: 'findUnique', args: { where: {} } });
        expect(executed).toEqual(['findUnique', 'findUnique']);
        expect(manager.reconnectDatabase).toHaveBeenCalledTimes(1);
    });

    it.each(['P1001', 'P2024', 'ECONNREFUSED', '53300'])(
        '서버에 닿지 못한 오류(%s)면 create 도 다시 실행한다',
        async (code) => {
            errors = [failure(code)];

            const outcome = await settle(manager.getWrap('test').user.create({ data: {} }));

            expect(outcome.value).toEqual({ name: 'create', args: { data: {} } });
            expect(executed).toEqual(['create', 'create']);
        },
    );

    it('콜백이 시작된 $transaction 은 서버에 닿지 못한 오류라도 다시 실행하지 않는다', async () => {
        const callback = jest.fn(async () => {
            throw failure('ECONNREFUSED');
        });

        const outcome = await settle(manager.getWrap('test').$transaction(callback));

        expect(outcome.error).toMatchObject({ code: 'ECONNREFUSED' });
        expect(callback).toHaveBeenCalledTimes(1);
    });

    it('콜백 시작 전에 연결을 얻지 못한 $transaction 은 다시 실행한다', async () => {
        errors = [failure('P2024')];
        const callback = jest.fn(async () => 'done');

        const outcome = await settle(manager.getWrap('test').$transaction(callback));

        expect(outcome.value).toBe('done');
        expect(callback).toHaveBeenCalledTimes(1);
        expect(client.$transaction).toHaveBeenCalledTimes(2);
    });

    it('배열 $transaction 은 각 쿼리를 트랜잭션 안에서 한 번만 실행한다', async () => {
        const wrap = manager.getWrap('test');

        const outcome = await settle(
            wrap.$transaction([wrap.user.create({ data: 1 }), wrap.user.create({ data: 2 })]),
        );

        expect(outcome.value).toEqual([
            { name: 'create', args: { data: 1 } },
            { name: 'create', args: { data: 2 } },
        ]);
        expect(executed).toEqual(['tx:create', 'tx:create']);
    });

    it('배열 요소가 이미 단독으로 실행됐으면 다시 실행하지 않고 오류를 낸다', async () => {
        const wrap = manager.getWrap('test');
        const early = wrap.user.create({ data: 1 });
        await early;

        const outcome = await settle(wrap.$transaction([early, wrap.user.create({ data: 2 })]));

        expect(outcome.error.message).toContain('1 of 2 queries already started on their own');
        expect(executed).toEqual(['create']);
    });

    it('await 하지 않은 쓰기도 한 번 실행된다', async () => {
        manager.getWrap('test').user.create({ data: {} });

        await jest.advanceTimersByTimeAsync(0);

        expect(executed).toEqual(['create']);
    });

    it('관계 체이닝(findUnique().posts())이 부모 쿼리를 따로 실행하지 않고 동작한다', async () => {
        const outcome = await settle(manager.getWrap('test').user.findUnique({}).posts());

        expect(outcome.value).toEqual(['p1']);
        expect(executed).toEqual(['findUnique.posts']);
    });
});
