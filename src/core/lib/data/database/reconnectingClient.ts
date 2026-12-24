import { log } from '@ext/winston';
import { classifyConnectionFailure } from '@lib/data/database/databaseErrors';

/**
 * `PrismaManager.getWrap()` 이 돌려주는 클라이언트 프록시.
 *
 * 연결 오류면 재연결한 뒤 다시 보낸다. 다시 보내도 되는 경우만 보낸다:
 *   - 서버에 닿지 못한 오류 → 읽기, 쓰기 모두
 *   - 보낸 뒤 끊긴 오류 → 읽기만 (쓰기는 이미 반영됐을 수 있다)
 *   - `$transaction(callback)` → 콜백이 시작되기 전의 "닿지 못한" 오류만
 */
export interface ReconnectingClientSource {
    /** 지금 등록된 클라이언트. 재연결 뒤에는 새 클라이언트를 준다. */
    current(): any;
    /** 다시 붙었으면 true. 실패는 예외가 아니라 false 로 알린다. */
    reconnect(): Promise<boolean>;
}

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 2000;
const MAX_DELAY_MS = 8000;

const READ_OPERATIONS: ReadonlySet<string> = new Set([
    'findUnique',
    'findUniqueOrThrow',
    'findFirst',
    'findFirstOrThrow',
    'findMany',
    'count',
    'aggregate',
    'groupBy',
]);

/** 재연결을 붙이지 않는 메서드. `$extends` 가 만든 클라이언트에도 재연결은 없다. */
const UNWRAPPED_METHODS: ReadonlySet<string> = new Set([
    '$connect',
    '$disconnect',
    '$on',
    '$extends',
]);

/** 배열 `$transaction` 이 요소를 가져가는 내부 통로. 이미 단독으로 시작됐으면 false. */
const CLAIM = Symbol('kusto.claimForTransaction');

async function runWithReconnect<T>(
    source: ReconnectingClientSource,
    execute: () => PromiseLike<T>,
    canRetry: (error: unknown) => boolean,
): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await execute();
        } catch (error) {
            if (attempt >= MAX_RETRIES || !canRetry(error)) throw error;

            const delay = Math.min(BASE_DELAY_MS * Math.pow(1.5, attempt), MAX_DELAY_MS);
            log.Debug(
                `DB connection error detected, retrying in ${delay / 1000}s (${attempt + 1}/${MAX_RETRIES})`,
                { error },
            );
            await new Promise((resolve) => setTimeout(resolve, delay));
            await source.reconnect();
        }
    }
}

const isNeverSent = (error: unknown): boolean => classifyConnectionFailure(error) === 'never-sent';
const isConnectionFailure = (error: unknown): boolean => classifyConnectionFailure(error) !== null;

/**
 * 재연결이 붙은 PrismaPromise.
 *
 * 일반 Promise 로 감싸면 `$transaction([...])` 이 요소를 거부하고, 그때는 이미 각 쿼리가
 * 트랜잭션 밖에서 실행된 뒤다. 그래서 Prisma 의 것처럼 늦게 시작한다: `await`/`then` 하거나
 * `$transaction` 이 가져갈 때 시작하고, 둘 다 없으면 마이크로태스크에서 스스로 시작한다
 * (await 하지 않은 쓰기도 실행된다).
 */
function createReconnectingPromise(
    source: ReconnectingClientSource,
    execute: () => any,
    isRead: boolean,
): any {
    let running: Promise<any> | undefined;
    let claimed = false;
    let relationSource: any;

    const run = (): Promise<any> =>
        (running ??= runWithReconnect(source, execute, isRead ? isConnectionFailure : isNeverSent));

    void Promise.resolve().then(() => {
        if (!claimed) void run();
    });

    const promise = {
        then: (onFulfilled?: any, onRejected?: any) => run().then(onFulfilled, onRejected),
        catch: (onRejected?: any) => run().catch(onRejected),
        finally: (onFinally?: any) => run().finally(onFinally),
        requestTransaction: (transaction: unknown) => {
            claimed = true;
            const raw = execute();
            return raw.requestTransaction?.(transaction) ?? raw;
        },
        [CLAIM]: (): boolean => {
            claimed = true;
            return running === undefined;
        },
        [Symbol.toStringTag]: 'PrismaPromise',
    };

    return new Proxy(promise, {
        get(target, prop, receiver) {
            if (typeof prop === 'symbol' || prop in target) {
                return Reflect.get(target, prop, receiver);
            }
            // 관계 체이닝: client.user.findUnique(...).posts()
            relationSource ??= execute();
            if (typeof relationSource?.[prop] !== 'function') return relationSource?.[prop];
            return (...args: unknown[]) => {
                claimed = true;
                return createReconnectingPromise(source, () => execute()[prop](...args), isRead);
            };
        },
    });
}

function claimTransactionItems(items: readonly unknown[]): void {
    const startedAlone = items.filter((item) => (item as any)?.[CLAIM]?.() === false);
    if (startedAlone.length > 0) {
        throw new Error(
            `$transaction([...]): ${startedAlone.length} of ${items.length} queries already started on their own. ` +
                'Create every query in the same synchronous step as the $transaction call, or use $transaction(async (tx) => ...).',
        );
    }
}

async function runTransaction(source: ReconnectingClientSource, args: unknown[]): Promise<any> {
    const [work, ...rest] = args;
    if (Array.isArray(work)) {
        claimTransactionItems(work);
        return runWithReconnect(source, () => source.current().$transaction(...args), isNeverSent);
    }
    if (typeof work !== 'function') return source.current().$transaction(...args);

    let callbackStarted = false;
    const trackedWork = (tx: unknown) => {
        callbackStarted = true;
        return work(tx);
    };
    return runWithReconnect(
        source,
        () => source.current().$transaction(trackedWork, ...rest),
        (error) => !callbackStarted && isNeverSent(error),
    );
}

export function createReconnectingClient(source: ReconnectingClientSource): any {
    return new Proxy(source.current(), {
        get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (typeof prop === 'symbol') return value;
            if (UNWRAPPED_METHODS.has(prop)) {
                // 프록시를 this 로 부르면 Prisma 가 읽는 내부 객체까지 모델처럼 감싸진다.
                return typeof value === 'function'
                    ? (...args: unknown[]) => source.current()[prop](...args)
                    : value;
            }

            if (prop.startsWith('$') && typeof value === 'function') {
                if (prop === '$transaction') {
                    return (...args: unknown[]) => runTransaction(source, args);
                }
                // 원시 쿼리는 내용을 알 수 없으므로 쓰기로 본다.
                return (...args: unknown[]) =>
                    createReconnectingPromise(source, () => source.current()[prop](...args), false);
            }

            if (typeof value !== 'object' || value === null) return value;

            // Prisma 모델 (user, post 등)
            return new Proxy(value, {
                get(modelTarget, operation, modelReceiver) {
                    const modelValue = Reflect.get(modelTarget, operation, modelReceiver);
                    if (typeof modelValue !== 'function' || typeof operation === 'symbol') {
                        return modelValue;
                    }
                    return (...args: unknown[]) =>
                        createReconnectingPromise(
                            source,
                            () => source.current()[prop][operation](...args),
                            READ_OPERATIONS.has(operation),
                        );
                },
            });
        },
    });
}
