import { TransactionCommitManager } from '@lib/data/database/transactionCommitManager';

/** 준비 단계의 제한 시간 타이머가 남으면 일회성 스크립트가 최대 prepareTimeout 만큼 끝나지 않는다. */
describe('TransactionCommitManager 준비 단계 타이머', () => {
    const client = {
        $queryRaw: async () => [{ ok: 1 }],
        $transaction: async (callback: (tx: unknown) => unknown) => callback({}),
    };
    const run = (healthCheck: () => Promise<unknown>, prepareTimeout: number) =>
        new TransactionCommitManager({
            isConnected: () => true,
            healthCheck,
            getClientSync: () => client,
            getProviderForDatabase: () => 'sqlite',
        } as any).executeDistributedTransaction(
            [{ database: 'default', operation: async () => 'done' } as any],
            { enableLogging: false, prepareTimeout },
        );
    const healthy = async () => ({ databases: [{ name: 'default', status: 'healthy' }] });
    const timers = () =>
        process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;

    it('트랜잭션이 끝나면 타이머를 남기지 않는다', async () => {
        const before = timers();
        const result = await run(healthy, 5000);
        expect(result.success).toBe(true);
        expect(timers()).toBe(before);
    });

    it('준비가 제한 시간을 넘기면 여전히 실패한다', async () => {
        const result = await run(() => new Promise(() => {}), 20);
        expect(result.success).toBe(false);
        expect(result.error?.message).toBe('Prepare phase timeout (20ms)');
    });
});
