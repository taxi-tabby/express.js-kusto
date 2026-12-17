import { BaseRepository } from '@lib/data/database/baseRepository';
import { log } from '@ext/winston';

// `$transaction` 이 콜백 안에서 던진 에러의 정체성을 지키는지 본다. 예전 `enhanceError` 는
// 원본을 버리고 항상 새 `Error` 를 만들어 던졌고, 그 결과 콜백 안에서 던진 도메인 에러
// 클래스의 `instanceof` 판정이 호출부에서 실패했다. 지금은 `Error` 인스턴스면 그 객체
// 자체에 트랜잭션 컨텍스트만 붙여 그대로 던지고, 원시값(속성을 붙일 대상이 없는 값)만
// 예전처럼 감싼다.

class DomainRejected extends Error {
    constructor(
        public readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = 'DomainRejected';
    }
}

/** `getWrap()` 이 콜백을 그대로 호출하는 최소 가짜 client 를 돌려주는 가짜 PrismaManager. */
function fakePrismaManager(
    clientTransaction: (cb: (tx: unknown) => Promise<unknown>) => Promise<unknown>,
) {
    return {
        getWrap: () => ({ $transaction: clientTransaction }),
    } as any;
}

/**
 * `getWrap()` 의 `$transaction` 이 받은 **두 번째 인자(옵션)** 를 기록하는 가짜.
 * `fakePrismaManager` 는 `(cb)` 한 자리만 받아 옵션을 버리므로, 옵션이
 * `BaseRepository.$transaction` 을 거쳐 실제 Prisma 호출까지 전달되는지는 이 가짜로 본다.
 */
function fakePrismaManagerRecordingOptions(calls: unknown[][]) {
    return {
        getWrap: () => ({
            $transaction: async (cb: (tx: unknown) => Promise<unknown>, opts?: unknown) => {
                calls.push([cb, opts]);
                return cb(undefined);
            },
        }),
    } as any;
}

class TestRepository extends BaseRepository<'default'> {
    protected getDatabaseName(): 'default' {
        return 'default';
    }
    public async run<R>(cb: () => Promise<R>): Promise<R> {
        return this.$transaction(async () => cb());
    }
    public async runWithOptions<R>(
        cb: () => Promise<R>,
        options: Parameters<BaseRepository<'default'>['$transaction']>[1],
    ): Promise<R> {
        return this.$transaction(async () => cb(), options);
    }
}

describe('BaseRepository.$transaction — 콜백 에러의 정체성', () => {
    beforeEach(() => {
        jest.spyOn(log, 'Error').mockImplementation(() => undefined as any);
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('Error 인스턴스는 클래스 그대로 호출부에 닿는다(instanceof 유지)', async () => {
        const repo = new TestRepository(fakePrismaManager(async (cb) => cb(undefined)));

        await expect(
            repo.run(async () => {
                throw new DomainRejected('NOT_OPEN', 'already handled');
            }),
        ).rejects.toBeInstanceOf(DomainRejected);
    });

    it('트랜잭션 컨텍스트(transactionId·attempts)를 원본 에러에 붙인다', async () => {
        const repo = new TestRepository(fakePrismaManager(async (cb) => cb(undefined)));

        let caught: any;
        try {
            await repo.run(async () => {
                throw new DomainRejected('NOT_OPEN', 'already handled');
            });
        } catch (e) {
            caught = e;
        }

        expect(caught).toBeInstanceOf(DomainRejected);
        expect(typeof caught.transactionId).toBe('string');
        expect(caught.attempts).toBe(1);
        // 메시지·이름은 원본 그대로다 — 새 Error 로 다시 쓰지 않는다.
        expect(caught.message).toBe('already handled');
        expect(caught.code).toBe('NOT_OPEN');
    });

    it('Object.freeze 된 에러도 같은 객체로 던진다(컨텍스트 부착은 best-effort)', async () => {
        const repo = new TestRepository(fakePrismaManager(async (cb) => cb(undefined)));
        const frozen = Object.freeze(new DomainRejected('NOT_OPEN', 'already handled'));

        let caught: unknown;
        try {
            await repo.run(async () => {
                throw frozen;
            });
        } catch (e) {
            caught = e;
        }

        expect(caught).toBe(frozen);
        expect(caught).toBeInstanceOf(DomainRejected);
    });

    it('원시값을 던지면(속성을 붙일 대상이 없으므로) 여전히 Error 로 감싼다', async () => {
        const repo = new TestRepository(fakePrismaManager(async (cb) => cb(undefined)));

        await expect(
            repo.run(async () => {
                throw 'plain string rejection';
            }),
        ).rejects.toThrow(/plain string rejection/);
    });
});

describe('BaseRepository.$transaction — isExpectedError 로 로그 레벨을 낮춘다', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('isExpectedError 가 true 면 log.Debug 로 남기고 log.Error 는 부르지 않는다', async () => {
        const errorSpy = jest.spyOn(log, 'Error').mockImplementation(() => undefined as any);
        const debugSpy = jest.spyOn(log, 'Debug').mockImplementation(() => undefined as any);
        const repo = new TestRepository(fakePrismaManager(async (cb) => cb(undefined)));

        await expect(
            repo.runWithOptions(
                async () => {
                    throw new DomainRejected('NOT_OPEN', 'already handled');
                },
                { isExpectedError: (e) => e instanceof DomainRejected },
            ),
        ).rejects.toBeInstanceOf(DomainRejected);

        expect(debugSpy).toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
    });

    it('isExpectedError 가 없거나 false 면 기존처럼 log.Error 를 부른다', async () => {
        const errorSpy = jest.spyOn(log, 'Error').mockImplementation(() => undefined as any);
        const repo = new TestRepository(fakePrismaManager(async (cb) => cb(undefined)));

        await expect(
            repo.run(async () => {
                throw new DomainRejected('NOT_OPEN', 'already handled');
            }),
        ).rejects.toBeInstanceOf(DomainRejected);
        await expect(
            repo.runWithOptions(
                async () => {
                    throw new Error('boom');
                },
                { isExpectedError: () => false },
            ),
        ).rejects.toThrow('boom');

        expect(errorSpy).toHaveBeenCalledTimes(2);
    });
});

// 옵션이 BaseRepository.$transaction 을 거쳐 실제 Prisma 클라이언트 $transaction 호출까지
// 전달되는지(배선) 직접 확인한다.
describe('BaseRepository.$transaction — 옵션이 실제로 Prisma 호출까지 전달된다', () => {
    it('두 번째 인자로 isolationLevel·maxWait·timeout 을 그대로 넘긴다', async () => {
        const calls: unknown[][] = [];
        const repo = new TestRepository(fakePrismaManagerRecordingOptions(calls));

        await repo.runWithOptions(async () => 'ok', {
            isolationLevel: 'ReadCommitted',
            maxWait: 30_000,
            timeout: 30_000,
        });

        expect(calls).toHaveLength(1);
        expect(calls[0]![1]).toEqual({
            isolationLevel: 'ReadCommitted',
            maxWait: 30_000,
            timeout: 30_000,
        });
    });
});
