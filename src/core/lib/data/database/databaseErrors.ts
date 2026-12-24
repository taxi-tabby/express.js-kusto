/**
 * DB 에러 분류의 단일 출처 — 재연결 재시도(getWrap)와 트랜잭션 재시도(`$transaction`)가 함께 쓴다.
 * 의존성 없는 순수 모듈.
 */

/**
 * 연결 오류가 났을 때 요청이 서버에 닿았는지.
 *   - `never-sent`: 연결을 얻지 못했다. 아무것도 실행되지 않았으므로 무엇이든 다시 보내도 된다.
 *   - `ambiguous`: 보낸 뒤 끊겼다. 서버가 이미 반영했을 수 있으므로 읽기만 다시 보낸다.
 */
export type ConnectionFailure = 'never-sent' | 'ambiguous';

/** Prisma 코드, PostgreSQL SQLSTATE, Node 시스템 코드, driver adapter 의 kind 를 한 표에 둔다. */
const CONNECTION_FAILURES: ReadonlyMap<string, ConnectionFailure> = new Map<
    string,
    ConnectionFailure
>([
    ['P1001', 'never-sent'], // Can't reach database server
    ['P1011', 'never-sent'], // Error opening a TLS connection
    ['P2024', 'never-sent'], // Timed out fetching a connection from the pool
    ['P2037', 'never-sent'], // Too many database connections opened
    ['53300', 'never-sent'], // too_many_connections
    ['57P03', 'never-sent'], // cannot_connect_now (서버 기동 중)
    ['08001', 'never-sent'], // sqlclient_unable_to_establish_sqlconnection
    ['08004', 'never-sent'], // sqlserver_rejected_establishment_of_sqlconnection
    ['ECONNREFUSED', 'never-sent'],
    ['ENOTFOUND', 'never-sent'],
    ['EAI_AGAIN', 'never-sent'],
    ['EHOSTUNREACH', 'never-sent'],
    ['ENETUNREACH', 'never-sent'],
    ['DatabaseNotReachable', 'never-sent'],
    ['TlsConnectionError', 'never-sent'],
    ['TooManyConnections', 'never-sent'],

    ['P1002', 'ambiguous'], // Database server was reached but timed out
    ['P1008', 'ambiguous'], // Operations timed out
    ['P1017', 'ambiguous'], // Server has closed the connection
    ['08000', 'ambiguous'], // connection_exception
    ['08003', 'ambiguous'], // connection_does_not_exist
    ['08006', 'ambiguous'], // connection_failure
    ['08007', 'ambiguous'], // transaction_resolution_unknown
    ['08P01', 'ambiguous'], // protocol_violation
    ['57P01', 'ambiguous'], // admin_shutdown
    ['57P02', 'ambiguous'], // crash_shutdown
    ['ECONNRESET', 'ambiguous'],
    ['ETIMEDOUT', 'ambiguous'],
    ['EPIPE', 'ambiguous'],
    ['ECONNABORTED', 'ambiguous'],
    ['SocketTimeout', 'ambiguous'],
    ['ConnectionClosed', 'ambiguous'],
]);

/** 코드 없이 메시지로만 오는 `pg` / `pg-pool` 의 연결 오류. */
const PG_MESSAGES: ReadonlyArray<readonly [string, ConnectionFailure]> = [
    ['timeout exceeded when trying to connect', 'never-sent'],
    ['Connection terminated due to connection timeout', 'never-sent'],
    ['Connection terminated unexpectedly', 'ambiguous'],
];

interface ErrorNode {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    errorCode?: unknown;
    kind?: unknown;
    originalCode?: unknown;
    cause?: unknown;
    meta?: { code?: unknown; driverAdapterError?: unknown };
}

/** 에러와 그 안의 원인들을 바깥쪽부터 준다 (`cause`, `meta.driverAdapterError`). */
function* errorChain(error: unknown): Generator<ErrorNode> {
    const seen = new Set<unknown>();
    const queue: unknown[] = [error];
    while (queue.length > 0) {
        const current = queue.shift();
        if (typeof current !== 'object' || current === null || seen.has(current)) continue;
        seen.add(current);
        const node = current as ErrorNode;
        yield node;
        queue.push(node.meta?.driverAdapterError, node.cause);
    }
}

function codesOf(node: ErrorNode): string[] {
    return [node.code, node.errorCode, node.meta?.code, node.originalCode, node.kind].filter(
        (code): code is string => typeof code === 'string',
    );
}

/** 연결 오류면 그 종류를, 아니면 `null` 을 준다. 가장 바깥에서 알아본 원인이 이긴다. */
export function classifyConnectionFailure(error: unknown): ConnectionFailure | null {
    for (const node of errorChain(error)) {
        for (const code of codesOf(node)) {
            const failure = CONNECTION_FAILURES.get(code);
            if (failure) return failure;
        }
        if (node.name === 'PrismaClientInitializationError') return 'never-sent';
        const message = node.message;
        if (typeof message === 'string') {
            const known = PG_MESSAGES.find(([text]) => message.includes(text));
            if (known) return known[1];
        }
    }
    return null;
}

/** 롤백이 확정된 실패. 트랜잭션 전체를 다시 실행해도 두 번 반영되지 않는다. */
const ROLLED_BACK_CODES: ReadonlySet<string> = new Set([
    'P2028', // 트랜잭션을 시작하지 못했거나 제한 시간을 넘겨 롤백됨
    'P2034', // write conflict / deadlock
    'TransactionWriteConflict',
    '40001', // serialization_failure
    '40P01', // deadlock_detected
    '55P03', // lock_not_available
]);
const ROLLED_BACK_MESSAGES = ['deadlock', 'lock timeout', 'serialization failure'];
const DATABASE_ERROR_NAME = /^(PrismaClient\w*Error|DriverAdapterError)$/;

/**
 * 트랜잭션을 다시 실행해 볼 만한 실패인지 (충돌, 데드락, 제한 시간 초과).
 *
 * 메시지 비교는 Prisma/드라이버 에러에만 한다 — 콜백이 던진 업무 에러의 문구("timeout" 등)로
 * 트랜잭션을 다시 돌리지 않기 위해서다. 연결 끊김은 넣지 않는다: COMMIT 도중 끊기면 이미
 * 반영됐을 수 있고, 시작 전의 연결 실패는 getWrap() 이 이미 재시도한다.
 */
export function isRetryableTransactionError(error: unknown): boolean {
    for (const node of errorChain(error)) {
        if (codesOf(node).some((code) => ROLLED_BACK_CODES.has(code))) return true;
        if (typeof node.name === 'string' && DATABASE_ERROR_NAME.test(node.name)) {
            const message = typeof node.message === 'string' ? node.message.toLowerCase() : '';
            if (ROLLED_BACK_MESSAGES.some((text) => message.includes(text))) return true;
        }
    }
    return false;
}
