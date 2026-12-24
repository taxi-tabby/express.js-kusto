import { BaseRepository } from '@lib/data/database/baseRepository';
import { log } from '@ext/winston';

const client = { $transaction: async (work: (tx: unknown) => Promise<unknown>) => work('tx') };

class TestRepository extends BaseRepository<'default'> {
    constructor(transaction = client.$transaction) {
        super({ getWrap: () => ({ $transaction: transaction }) } as any);
    }
    protected getDatabaseName(): 'default' {
        return 'default';
    }
}

/** Prisma 7 + adapter-pg 에서 실제로 관찰한 에러 모양. */
function databaseError(name: string, message: string, fields: object = {}): Error {
    return Object.assign(new Error(message), { name, ...fields });
}

async function runsUntilSettled(error: unknown): Promise<number> {
    let runs = 0;
    await new TestRepository()
        .$transaction(
            async () => {
                runs++;
                throw error;
            },
            { retryAttempts: 3, retryDelay: 0 },
        )
        .catch(() => undefined);
    return runs;
}

describe('BaseRepository 재시도 판정과 배치', () => {
    beforeEach(() => {
        jest.spyOn(log, 'Error').mockImplementation(() => undefined as any);
        jest.spyOn(log, 'Warn').mockImplementation(() => undefined as any);
    });
    afterEach(() => jest.restoreAllMocks());

    it.each([
        [
            'COMMIT 에서 난 직렬화 실패',
            databaseError('DriverAdapterError', 'TransactionWriteConflict', {
                cause: { kind: 'TransactionWriteConflict', originalCode: '40001' },
            }),
        ],
        [
            '원시 쿼리에서 난 직렬화 실패(P2010)',
            databaseError('PrismaClientKnownRequestError', 'Raw query failed', {
                code: 'P2010',
                meta: { driverAdapterError: { cause: { kind: 'TransactionWriteConflict' } } },
            }),
        ],
        ['P2034', databaseError('PrismaClientKnownRequestError', 'conflict', { code: 'P2034' })],
        ['드라이버의 데드락 문구', databaseError('PrismaClientUnknownRequestError', 'deadlock')],
    ])('%s 는 retryAttempts 만큼 다시 실행한다', async (_label, error) => {
        expect(await runsUntilSettled(error)).toBe(3);
    });

    it.each([
        ['업무 에러의 문구가 비슷한 경우', new Error('connection request timeout: deadlock')],
        [
            '반영 여부를 알 수 없는 연결 끊김',
            databaseError('PrismaClientKnownRequestError', 'Server has closed the connection.', {
                code: 'P1017',
            }),
        ],
    ])('%s 는 다시 실행하지 않는다', async (_label, error) => {
        expect(await runsUntilSettled(error)).toBe(1);
    });

    it('retryDelay 0 을 기본값 1000ms 로 바꾸지 않는다', async () => {
        const startedAt = Date.now();

        await runsUntilSettled(
            databaseError('PrismaClientKnownRequestError', 'x', { code: 'P2034' }),
        );

        expect(Date.now() - startedAt).toBeLessThan(900);
    });

    it('isExpectedError 가 던져도 호출부는 원본 에러를 받는다', async () => {
        const original = new Error('already handled');

        await expect(
            new TestRepository().$transaction(
                async () => {
                    throw original;
                },
                {
                    isExpectedError: () => {
                        throw new TypeError('predicate bug');
                    },
                },
            ),
        ).rejects.toBe(original);
    });

    it.each([0, -1, 1.5, NaN])('batchSize %s 는 실행 전에 거부한다', async (batchSize) => {
        const operation = jest.fn(async () => 1);

        await expect(new TestRepository().$batchOperation([operation], batchSize)).rejects.toThrow(
            RangeError,
        );
        expect(operation).not.toHaveBeenCalled();
    });

    it('중간 묶음이 실패하면 이미 커밋된 개수와 결과를 에러에 붙인다', async () => {
        const failure = new Error('duplicate');
        const operations = [1, 2, 3, 4, 5].map((n) => async () => {
            if (n === 4) throw failure;
            return n;
        });

        const error: any = await new TestRepository()
            .$batchOperation(operations, 2)
            .catch((e) => e);

        expect(error).toBe(failure);
        expect(error.completedCount).toBe(2);
        expect(error.completedResults).toEqual([1, 2]);
    });
});
