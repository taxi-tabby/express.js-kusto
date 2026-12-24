import { PrismaManager } from '@lib/data/database/prismaManager';

/** SELECT 1 에 정해진 대로 답하는 클라이언트. `alive` 를 바꿔 서버 상태를 흉내 낸다. */
class FakeClient {
    static created: FakeClient[] = [];
    static nextAlive = true;
    alive: boolean;
    disconnected = false;
    pings = 0;

    constructor() {
        this.alive = FakeClient.nextAlive;
        FakeClient.created.push(this);
    }
    async $connect(): Promise<void> {}
    async $disconnect(): Promise<void> {
        this.disconnected = true;
    }
    async $queryRawUnsafe(): Promise<unknown> {
        this.pings++;
        if (!this.alive) throw new Error("Can't reach database server");
        return [{ ok: 1 }];
    }
}

describe('PrismaManager 재연결과 상태 확인', () => {
    let manager: any;
    let original: FakeClient;

    beforeEach(() => {
        FakeClient.created = [];
        FakeClient.nextAlive = true;
        original = new FakeClient();
        manager = PrismaManager.getInstance();
        manager.initialized = true;
        manager.databases = new Map([['main', original]]);
        manager.configs = new Map([['main', { name: 'main', schemaPath: '', isGenerated: true }]]);
        manager.clientTypes = new Map([['main', FakeClient]]);
        manager.reconnectionAttempts = new Map();
        manager.reconnectionCooldowns = new Map();
        manager.unreachable = new Set();
        manager.cachedHealth = undefined;
        manager.buildClientOptions = async () => ({});
        manager.getDatabaseUrl = () => 'postgresql://localhost/x';
    });

    afterEach(() => {
        jest.useRealTimers();
        delete manager.buildClientOptions;
        delete manager.getDatabaseUrl;
        manager.initialized = false;
        manager.databases = new Map();
        manager.configs = new Map();
        manager.clientTypes = new Map();
        manager.unreachable = new Set();
    });

    it('기존 클라이언트가 응답하면 새로 만들지 않고 그대로 쓴다', async () => {
        await expect(manager.reconnectDatabase('main')).resolves.toBe(true);

        expect(FakeClient.created).toEqual([original]);
        expect(original.disconnected).toBe(false);
    });

    it('동시에 불러도 새 클라이언트는 하나만 만든다', async () => {
        original.alive = false;

        const results = await Promise.all([
            manager.reconnectDatabase('main'),
            manager.reconnectDatabase('main'),
            manager.reconnectDatabase('main'),
        ]);

        expect(results).toEqual([true, true, true]);
        expect(FakeClient.created).toHaveLength(2);
        expect(manager.databases.get('main')).toBe(FakeClient.created[1]);
        expect(original.disconnected).toBe(true);
    });

    it('응답이 늦을 뿐인 클라이언트는 교체해도 바로 닫지 않는다 — 풀에서 기다리는 쿼리가 끝날 시간을 준다', async () => {
        jest.useFakeTimers();
        original.$queryRawUnsafe = () => new Promise(() => {});

        const reconnected = manager.reconnectDatabase('main');
        await jest.advanceTimersByTimeAsync(3000);

        expect(await reconnected).toBe(true);
        expect(manager.databases.get('main')).toBe(FakeClient.created[1]);
        expect(original.disconnected).toBe(false);
        await jest.advanceTimersByTimeAsync(60000);
        expect(original.disconnected).toBe(true);
    });

    it('종료하면 닫기를 기다리던 이전 클라이언트도 닫는다', async () => {
        jest.useFakeTimers();
        original.$queryRawUnsafe = () => new Promise(() => {});
        const reconnected = manager.reconnectDatabase('main');
        await jest.advanceTimersByTimeAsync(3000);
        await reconnected;

        await manager.disconnectAll();

        expect(original.disconnected).toBe(true);
    });

    it('새 클라이언트도 응답하지 않으면 닫고, 기존 클라이언트를 등록된 채로 둔다', async () => {
        original.alive = false;
        FakeClient.nextAlive = false;

        await expect(manager.reconnectDatabase('main')).resolves.toBe(false);

        expect(FakeClient.created[1]?.disconnected).toBe(true);
        expect(manager.databases.get('main')).toBe(original);
        expect(original.disconnected).toBe(false);
        expect(manager.getReconnectionAttempts('main')).toBe(1);
    });

    it('3회 실패하면 30초 동안 확인조차 하지 않는다', async () => {
        original.alive = false;
        FakeClient.nextAlive = false;
        for (let i = 0; i < 3; i++) await manager.reconnectDatabase('main');
        const pingsAfterThree = original.pings;

        await expect(manager.reconnectDatabase('main')).resolves.toBe(false);

        expect(pingsAfterThree).toBe(3);
        expect(original.pings).toBe(3);
    });

    it('응답하지 않는 ping 은 3초 뒤 실패로 본다', async () => {
        jest.useFakeTimers();
        original.$queryRawUnsafe = () => new Promise(() => {});

        const health = manager.healthCheck();
        await jest.advanceTimersByTimeAsync(3000);

        expect(await health).toEqual({
            overall: 'unhealthy',
            databases: [
                {
                    name: 'main',
                    status: 'unhealthy',
                    error: 'Database ping timed out after 3000ms',
                },
            ],
        });
    });

    it('healthCheck 는 클라이언트가 없는 DB 도 전체 판정에 넣는다', async () => {
        manager.configs.set('broken', { name: 'broken', schemaPath: '', isGenerated: false });

        const health = await manager.healthCheck();

        expect(health.overall).toBe('degraded');
        expect(health.databases.map((d: any) => [d.name, d.status])).toEqual([
            ['main', 'healthy'],
            ['broken', 'not-connected'],
        ]);
    });

    it('설정된 DB 가 없으면 healthy 다', async () => {
        manager.configs = new Map();

        await expect(manager.healthCheck()).resolves.toEqual({ overall: 'healthy', databases: [] });
    });

    it('확인에 실패한 DB 는 상태에서 connected 가 아니지만 클라이언트는 계속 쓸 수 있다', async () => {
        original.alive = false;

        await manager.healthCheck();

        expect(manager.getStatus()).toMatchObject({ connectedDatabases: 0, totalDatabases: 1 });
        expect(manager.isConnected('main')).toBe(true);
        expect(() => manager.getWrap('main')).not.toThrow();
    });

    it('getCachedHealth 는 5초 동안 확인 하나를 나눠 쓰고, 지나면 다시 확인한다', async () => {
        jest.useFakeTimers();

        await Promise.all([manager.getCachedHealth(), manager.getCachedHealth()]);
        await manager.getCachedHealth();
        expect(original.pings).toBe(1);

        await jest.advanceTimersByTimeAsync(5000);
        original.alive = false;
        expect((await manager.getCachedHealth()).overall).toBe('unhealthy');
        expect(original.pings).toBe(2);
    });
});
