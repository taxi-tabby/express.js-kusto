import { BaseRepository } from '@lib/data/database/baseRepository';
import { log } from '@ext/winston';

/** 참여 DB 마다 트랜잭션 옵션과 실행 순서를 기록하는 가짜 PrismaManager. */
function makeRepository(events: string[], timeouts: Record<string, number>) {
    const databases = ['a', 'b', 'c'];
    const manager = {
        isConnected: () => true,
        healthCheck: async () => ({
            overall: 'healthy',
            databases: databases.map((name) => ({ name, status: 'healthy' })),
        }),
        getProviderForDatabase: () => 'sqlite',
        getClientSync: (name: string) => ({
            $queryRaw: async () => [{ ok: 1 }],
            $transaction: async (work: any, options: any) => {
                timeouts[name] = options.timeout;
                return work({});
            },
        }),
    };
    class Repo extends BaseRepository<any> {
        protected getDatabaseName() {
            return 'a';
        }
    }
    const participant = (database: string, extra: object = {}) => ({
        database,
        operation: async () => {
            events.push(`commit ${database}`);
        },
        rollbackOperation: async () => {
            events.push(`undo ${database}`);
        },
        ...extra,
    });
    return { repo: new Repo(manager as any), participant };
}

describe('분산 트랜잭션 보상', () => {
    let events: string[];
    let timeouts: Record<string, number>;
    const failing = async () => {
        throw new Error('rejected');
    };

    beforeEach(() => {
        events = [];
        timeouts = {};
        jest.spyOn(log, 'Error').mockImplementation(() => undefined as any);
        jest.spyOn(log, 'Warn').mockImplementation(() => undefined as any);
    });
    afterEach(() => jest.restoreAllMocks());

    it('실제 커밋 순서(우선순위)의 역순으로 되돌린다', async () => {
        const { repo, participant } = makeRepository(events, timeouts);

        await repo.$runDistributedTransaction([
            participant('a', { priority: 1 }),
            participant('b', { priority: 10 }),
            participant('c', { priority: 0, operation: failing }),
        ]);

        expect(events).toEqual(['commit b', 'commit a', 'undo a', 'undo b']);
    });

    it('참여자의 timeout 이 commitTimeout 보다 먼저다', async () => {
        const { repo, participant } = makeRepository(events, timeouts);

        await repo.$runDistributedTransaction(
            [participant('a', { timeout: 60000 }), participant('b')],
            { commitTimeout: 7000 },
        );

        expect(timeouts).toEqual({ a: 60000, b: 7000 });
    });

    it('모두 되돌렸으면 보상을 다시 실행하라고 권하지 않는다', async () => {
        const { repo, participant } = makeRepository(events, timeouts);

        const outcome = await repo.$runDistributedTransaction([
            participant('a'),
            participant('b', { operation: failing }),
        ]);

        expect(outcome.recommendations).toEqual(['Fix underlying issues and retry']);
    });

    it('되돌리지 못한 DB 가 있으면 그 이름을 알린다', async () => {
        const { repo, participant } = makeRepository(events, timeouts);

        const outcome = await repo.$runDistributedTransaction([
            participant('a', { rollbackOperation: undefined }),
            participant('b', { operation: failing }),
        ]);

        expect(outcome.recommendations).toEqual([
            'Undo the committed changes by hand in: a',
            'Do not retry before the committed changes are undone',
        ]);
    });
});
