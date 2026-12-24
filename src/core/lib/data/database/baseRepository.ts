import { prismaManager, PrismaManager } from '@lib/data/database/prismaManager';
import { DatabaseClientMap } from '@lib/types/generated-db-types';
import type { DatabaseNamesUnion } from '@lib/types/generated-db-types';
import {
    classifyConnectionFailure,
    isRetryableTransactionError,
} from '@lib/data/database/databaseErrors';
import { log } from '@ext/winston';
import {
    TransactionCommitManager,
    TransactionParticipant,
    TransactionCommitOptions,
    TransactionCommitResult,
    TransactionState,
} from '@lib/data/database/transactionCommitManager';

/**
 * 분산 트랜잭션 작업 정의
 * 자동화된 분산 트랜잭션을 위한 인터페이스 (보상 트랜잭션 지원)
 * @template TDatabase 데이터베이스 타입 (database 속성의 값에 따라 operation 매개변수 타입이 자동 추론됨)
 */
export interface DistributedTransactionOperation<
    // DB 가 없는 프로젝트에서는 이름 타입이 `never` 라 `<any>` 도 제약을 어긴다 — 그래서 string 으로 받는다.
    TDatabase extends string = DatabaseNamesUnion,
> {
    database: TDatabase;
    operation: (prisma: DatabaseClientMap[TDatabase]) => Promise<any>;
    timeout?: number | undefined;

    /** 트랜잭션 우선순위 (높을수록 먼저 커밋) */
    priority?: number | undefined;

    /** 특정 리소스에 대한 락 요구사항 */
    requiredLocks?: string[] | undefined;

    /** 보상 트랜잭션 - 실패 시 되돌리기 위한 작업 */
    rollbackOperation?: ((prisma: DatabaseClientMap[TDatabase]) => Promise<void>) | undefined;
}

/**
 * 리포지터리의 통합된 규칙을 위한 기본 확장용 클래스.
 * 이 클래스를 상속받아 각 더욱 편리하게 repository를 구현할 목적.
 */
export abstract class BaseRepository<T extends DatabaseNamesUnion> {
    /**
     * PrismaManager 인스턴스. 생성자에서 주입받거나 싱글턴 기본값으로 설정된다.
     */
    protected db: PrismaManager;

    /** 2PC 매니저 인스턴스 */
    private twoPhaseCommitManager: TransactionCommitManager;

    /**
     * 리포지터리의 데이터베이스 이름. 하위 클래스의 `getDatabaseName()` 구현 결과로
     * 생성자에서 설정되며, 타입 안전성을 보장한다.
     */
    protected repositoryDatabaseName!: T;

    /**
     * 생성자
     * @param prismaManagerInstance PrismaManager 인스턴스 (선택적)
     */
    constructor(prismaManagerInstance?: PrismaManager) {
        this.db = prismaManagerInstance || prismaManager;
        this.twoPhaseCommitManager = new TransactionCommitManager(this.db);

        // 하위 클래스에서 데이터베이스 설정을 완료했는지 확인
        this.validateRepositorySetup();
    }

    /**
     * 추상 메서드: 하위 클래스에서 반드시 구현해야 함
     * 데이터베이스 이름을 반환하여 타입 안전성을 보장
     */
    protected abstract getDatabaseName(): T;

    /**
     * 리포지터리 설정 검증 및 초기화
     * 생성자에서 자동으로 호출되며, 하위 클래스의 getDatabaseName() 구현을 강제
     */
    private validateRepositorySetup(): void {
        // getDatabaseName()이 구현되지 않으면 런타임 에러 발생
        const databaseName = this.getDatabaseName();

        if (!databaseName) {
            throw new Error(
                `Repository must implement getDatabaseName() method and return a valid database name. Current class: ${this.constructor.name}`,
            );
        }

        this.repositoryDatabaseName = databaseName;
    }

    /**
     * 리포지터리의 데이터베이스 클라이언트
     * @returns 타입 안전한 Prisma 클라이언트
     */
    protected get client(): DatabaseClientMap[T] {
        return this.db.getWrap(this.repositoryDatabaseName);
    }

    /**
     * `client` 와 동일한 인스턴스를 Promise 로 래핑한 변형 (await 컨텍스트용 편의 함수).
     * 별도의 비동기 작업을 수행하지 않으며, 재연결 로직은 `client` 와 동일하게 `getWrap()` 의 lazy 프록시에 위임된다.
     * @returns 타입 안전한 Prisma 클라이언트 (Promise)
     */
    protected async getAsyncClient(): Promise<DatabaseClientMap[T]> {
        return this.db.getWrap(this.repositoryDatabaseName) as DatabaseClientMap[T];
    }

    /**
     * 타입 안전성을 위한 분산 트랜잭션 작업 생성 헬퍼 메서드
     * database 값에 따라 operation 매개변수 타입이 자동으로 추론됩니다.
     *
     * @template TDatabase 데이터베이스 타입
     * @param database 데이터베이스 이름
     * @param operation 실행할 작업 함수
     * @param rollbackOperation 보상 트랜잭션 함수 (선택적)
     * @param options 추가 옵션들
     * @returns 타입 안전한 분산 트랜잭션 작업 객체
     */

    public $createDistributedOperation<TDatabase extends DatabaseNamesUnion>(
        database: TDatabase,
        operation: (prisma: DatabaseClientMap[TDatabase]) => Promise<any>,
        options?: {
            timeout?: number;
            rollbackOperation?: (prisma: DatabaseClientMap[TDatabase]) => Promise<void>;
            priority?: number;
            requiredLocks?: string[];
        },
    ): DistributedTransactionOperation<TDatabase> {
        return {
            database,
            operation,
            timeout: options?.timeout,
            rollbackOperation: options?.rollbackOperation,
            priority: options?.priority,
            requiredLocks: options?.requiredLocks,
        };
    }

    /**
     * 고급 트랜잭션 처리 메서드 — 성능 모니터링, 에러 핸들링 통합.
     * 자동 재시도는 `options.retryAttempts >= 2` 로 명시 지정한 경우에만 동작한다 (기본 1 = 재시도 없음).
     */
    public async $transaction<R>(
        callback: (prisma: DatabaseClientMap[T]) => Promise<R>,
        options?: {
            isolationLevel?:
                'ReadUncommitted' | 'ReadCommitted' | 'RepeatableRead' | 'Serializable';
            maxWait?: number;
            timeout?: number;
            retryAttempts?: number;
            retryDelay?: number;
            enableLogging?: boolean;
            /**
             * 콜백이 던진 에러가 "예상된 업무 거절" 인지 판정한다. `true` 면 실패 로그를
             * `log.Debug` 로 낮춘다 — 콜백 안에서 던지는 409 성격의 도메인 에러가 인프라
             * 장애와 같은 `log.Error` 로 찍히면, 그 잦음이 그대로 로그 소음이 된다.
             * 인프라 실패(연결 끊김·타임아웃 등)는 이 콜백이 없거나 `false` 를 돌려주는 한
             * 여전히 `log.Error` 로 남는다.
             */
            isExpectedError?: (e: unknown) => boolean;
        },
    ): Promise<R> {
        const config = {
            isolationLevel: options?.isolationLevel || 'Serializable',
            maxWait: options?.maxWait ?? 5000,
            timeout: options?.timeout ?? 30000,
            retryAttempts: Math.max(1, options?.retryAttempts ?? 1),
            retryDelay: options?.retryDelay ?? 1000,
            enableLogging: options?.enableLogging ?? true,
            isExpectedError: options?.isExpectedError,
        };

        const txId = this.generateTransactionId();
        const startTime = process.hrtime.bigint();

        if (config.enableLogging) {
            log.Silly(`Transaction ${txId} started`, { database: this.repositoryDatabaseName });
        }

        for (let attempt = 1; attempt <= config.retryAttempts; attempt++) {
            try {
                const client = this.client as any;
                const result = await client.$transaction(
                    async (prisma: DatabaseClientMap[T]) => callback(prisma),
                    {
                        isolationLevel: config.isolationLevel,
                        maxWait: config.maxWait,
                        timeout: config.timeout,
                    },
                );

                if (config.enableLogging) {
                    const duration = Number(process.hrtime.bigint() - startTime) / 1_000_000;
                    log.Debug(`Transaction ${txId} completed`, {
                        duration: `${duration.toFixed(2)}ms`,
                        attempts: attempt,
                    });
                }
                return result;
            } catch (error) {
                const isLastAttempt = attempt >= config.retryAttempts;
                const isRetryable = isRetryableTransactionError(error);

                if (!isRetryable || isLastAttempt) {
                    const duration = Number(process.hrtime.bigint() - startTime) / 1_000_000;
                    const logDetails = {
                        duration: `${duration.toFixed(2)}ms`,
                        attempts: attempt,
                        error: error instanceof Error ? error.message : String(error),
                    };
                    // 예상된 업무 거절(예: 409 성격의 도메인 에러)은 인프라 실패와 소리를 달리한다.
                    // 판정은 호출부가 `isExpectedError` 로 옵트인한 경우에만 적용된다 —
                    // 프레임워크가 에러 메시지를 훑어 추측하지 않는다.
                    if (this.isExpected(error, config.isExpectedError)) {
                        log.Debug(`Transaction ${txId} rejected (expected)`, logDetails);
                    } else {
                        log.Error(`Transaction ${txId} failed`, logDetails);
                    }
                    throw this.attachTransactionContext(error, txId, attempt);
                }

                if (config.enableLogging) {
                    log.Warn(`Transaction ${txId} retry ${attempt}`, {
                        error: this.getErrorType(error),
                    });
                }
                await this.sleep(config.retryDelay * attempt);
            }
        }

        throw new Error(`Transaction ${txId} failed after ${config.retryAttempts} attempts`);
    }

    /** 판정 함수가 던져도 호출부는 트랜잭션의 원본 에러를 받아야 한다. */
    private isExpected(error: unknown, predicate?: (e: unknown) => boolean): boolean {
        try {
            return predicate?.(error) ?? false;
        } catch (predicateError) {
            log.Warn('isExpectedError threw; treating the transaction error as unexpected', {
                error: predicateError,
            });
            return false;
        }
    }

    /**
     * 작업을 `batchSize` 개씩 묶어 묶음마다 트랜잭션 하나로 순서대로 실행한다.
     *
     * 전체가 하나의 트랜잭션은 아니다. 중간 묶음이 실패하면 앞 묶음은 이미 커밋돼 있으므로,
     * 던지는 에러에 `completedCount` 와 `completedResults` 를 붙인다 (이어서 실행하려면
     * `operations.slice(error.completedCount)`).
     */
    public async $batchOperation<R>(
        operations: Array<(prisma: DatabaseClientMap[T]) => Promise<R>>,
        batchSize: number = 100,
    ): Promise<R[]> {
        if (!Number.isInteger(batchSize) || batchSize < 1) {
            throw new RangeError(`batchSize must be an integer of 1 or more, got ${batchSize}`);
        }
        const results: R[] = [];

        for (let i = 0; i < operations.length; i += batchSize) {
            const batch = operations.slice(i, i + batchSize);
            try {
                const batchResults = await this.$transaction(async (prisma) => {
                    return Promise.all(batch.map((op) => op(prisma)));
                });
                results.push(...batchResults);
            } catch (error) {
                try {
                    Object.assign(error as object, {
                        completedCount: results.length,
                        completedResults: results,
                    });
                } catch {
                    // 얼려진 에러 — 부가 정보를 못 붙여도 원본을 던진다.
                }
                throw error;
            }
        }

        return results;
    }

    /**
     * 비동기 sleep 함수
     */
    private sleep(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /**
     * 트랜잭션 실패를 호출부로 넘긴다. **원본 에러 객체를 그대로 던진다** —
     * 콜백 안에서 던진 도메인 에러 클래스의 호출부 `instanceof` 판정이 여기서 깨지면
     * 안 되기 때문이다. 새 `Error` 로 감싸 던지던 예전 동작은 클래스 정체성을 지웠다 —
     * 그 결과는 로그로만 남기고(바로 위 로그 호출), 던지는 값 자체는 건드리지 않는다.
     * 원시값(예: `throw 'x'`)은 속성을 붙일 대상이 없으므로 예전처럼 감싼다.
     */
    private attachTransactionContext(
        error: unknown,
        transactionId: string,
        attempts: number,
    ): unknown {
        if (!(error instanceof Error)) {
            return new Error(
                `Transaction ${transactionId} failed after ${attempts} attempts: ${String(error)}`,
            );
        }

        // 붙이는 것은 어디까지나 부가 정보다 — 얼려진(Object.freeze) 도메인 에러라면
        // strict mode 대입이 TypeError 를 던지고, 그 TypeError 가 원본 에러를 밀어내며
        // 호출부의 `instanceof` 판정을 깨버린다. 붙이기는 best-effort 로 두고,
        // 실패해도 원본 에러는 그대로 던진다.
        try {
            (error as Error & { transactionId?: string; attempts?: number }).transactionId =
                transactionId;
            (error as Error & { transactionId?: string; attempts?: number }).attempts = attempts;
        } catch {
            // 얼려진 에러 등 — 컨텍스트를 못 붙여도 원본 정체성은 지킨다.
        }
        return error;
    }

    /**
     * 트랜잭션 ID 생성
     */
    private generateTransactionId(): string {
        const timestamp = Date.now().toString(36);
        const random = Math.random().toString(36).substring(2, 8);
        return `tx_${this.repositoryDatabaseName}_${timestamp}_${random}`;
    }

    /**
     * 에러 타입 분류
     */
    private getErrorType(error: unknown): string {
        if (!(error instanceof Error)) return 'unknown';
        const message = error.message.toLowerCase();

        const errorMap: Record<string, string> = {
            deadlock: 'deadlock',
            timeout: 'timeout',
            connection: 'connection',
            constraint: 'constraint_violation',
            serialization: 'serialization_failure',
            syntax: 'syntax_error',
        };

        const matchedKey = Object.keys(errorMap).find((key) => message.includes(key));
        // matchedKey 는 errorMap 의 키이므로 값이 항상 있다 — ?? 는 타입 좁히기용.
        return matchedKey ? (errorMap[matchedKey] ?? 'database_error') : 'database_error';
    }
    /**
     * Saga Pattern 분산 트랜잭션 실행 (내부 메서드)
     * 여러 데이터베이스에 걸친 분산 트랜잭션을 Saga Pattern + 보상 트랜잭션으로 처리
     *
     * @param operations 각 데이터베이스별 실행할 작업들
     * @param options Saga 실행 옵션
     * @returns 분산 트랜잭션 실행 결과
     */
    private async distributedTransaction<TResult = any>(
        operations: readonly DistributedTransactionOperation<any>[],
        options: TransactionCommitOptions = {},
    ): Promise<TransactionCommitResult<TResult>> {
        const participants: Omit<TransactionParticipant, 'state'>[] = operations.map((op) => ({
            database: op.database as DatabaseNamesUnion,
            operation: op.operation,
            timeout: op.timeout,
            rollbackOperation: op.rollbackOperation,
            priority: op.priority,
            requiredLocks: op.requiredLocks,
        }));
        return await this.twoPhaseCommitManager.executeDistributedTransaction<TResult>(
            participants,
            {
                enableLogging: true,
                enableCompensation: true, // 보상 트랜잭션 활성화
                ...options,
            },
        );
    }

    /**
     * 분산 트랜잭션 상태 검증
     * 실제 실행 전에 커밋 가능성을 미리 검사
     *
     * @param operations 검증할 작업들
     * @returns 커밋 가능성과 이유
     */
    private async validateDistributedTransaction(
        operations: readonly DistributedTransactionOperation<any>[],
    ): Promise<{
        canProceed: boolean;
        issues: string[];
        databaseStates: { database: string; connected: boolean; healthy: boolean }[];
    }> {
        const issues: string[] = [];
        const databaseStates: { database: string; connected: boolean; healthy: boolean }[] = [];

        // 1. 데이터베이스 연결 상태 확인
        for (const operation of operations) {
            const connected = this.db.isConnected(operation.database);
            let healthy = false;

            if (connected) {
                try {
                    const healthCheck = await this.db.healthCheck();
                    const dbHealth = healthCheck.databases.find(
                        (db) => db.name === operation.database,
                    );
                    healthy = dbHealth?.status === 'healthy';
                } catch (_error) {
                    healthy = false;
                }
            }

            databaseStates.push({
                database: operation.database,
                connected,
                healthy,
            });

            if (!connected) {
                issues.push(`Database ${operation.database} is not connected`);
            }
            if (!healthy) {
                issues.push(`Database ${operation.database} is not healthy`);
            }
        }

        // 2. 중복 데이터베이스 확인
        const databaseNames = operations.map((op) => op.database);
        const duplicates = databaseNames.filter(
            (name, index) => databaseNames.indexOf(name) !== index,
        );
        if (duplicates.length > 0) {
            issues.push(`Duplicate databases detected: ${[...new Set(duplicates)].join(', ')}`);
        }

        // 3. 최소 참여자 수 확인
        if (operations.length < 2) {
            issues.push('Distributed transaction requires at least 2 participants');
        }

        return {
            canProceed: issues.length === 0,
            issues,
            databaseStates,
        };
    }

    /**
     * 트랜잭션 복구 기능
     * 실패한 Saga 트랜잭션의 상태를 분석하고 복구 방안 제시
     */
    private analyzeTransactionFailure(result: TransactionCommitResult): {
        canRecover: boolean;
        recoveryStrategy: 'retry' | 'manual-intervention' | 'compensating-transaction';
        analysis: string;
        recommendations: string[];
    } {
        const recommendations: string[] = [];
        let canRecover = false;
        let recoveryStrategy: 'retry' | 'manual-intervention' | 'compensating-transaction' =
            'manual-intervention';
        let analysis = '';

        // 실패 원인 분석
        const failedParticipants = result.participants.filter(
            (p) => p.state === TransactionState.FAILED || p.state === TransactionState.TIMEOUT,
        );

        const committedParticipants = result.participants.filter(
            (p) => p.state === TransactionState.COMMITTED,
        );
        // 보상은 이미 실행된 뒤다 — 커밋됐는데 보상에 성공하지 못한 DB 만 사람 손이 필요하다.
        const undone = new Set(
            (result.compensationResults ?? []).filter((r) => r.success).map((r) => r.database),
        );
        const notUndone = committedParticipants.filter((p) => !undone.has(p.database));

        if (notUndone.length > 0) {
            const databases = notUndone.map((p) => p.database).join(', ');
            analysis = 'Some committed changes were not undone - data is inconsistent';
            canRecover = false;
            recoveryStrategy = 'compensating-transaction';
            recommendations.push(
                `Undo the committed changes by hand in: ${databases}`,
                'Do not retry before the committed changes are undone',
            );
        } else {
            analysis =
                committedParticipants.length > 0
                    ? 'Every committed change was undone by its rollbackOperation'
                    : 'No participant committed';
            canRecover = true;
            recoveryStrategy = 'retry';
            recommendations.push('Fix underlying issues and retry');
        }

        for (const participant of failedParticipants) {
            if (classifyConnectionFailure(participant.error) === 'ambiguous') {
                recommendations.push(
                    `The connection to ${participant.database} was lost; check whether its changes were committed`,
                );
            }
        }

        // 구체적인 에러 분석
        for (const participant of failedParticipants) {
            if (participant.error) {
                const errorMessage = participant.error.message.toLowerCase();

                if (errorMessage.includes('timeout')) {
                    recommendations.push(`Increase timeout for database ${participant.database}`);
                } else if (errorMessage.includes('deadlock')) {
                    recommendations.push(
                        `Check for deadlock issues in database ${participant.database}`,
                    );
                } else if (errorMessage.includes('connection')) {
                    recommendations.push(`Check database connection for ${participant.database}`);
                } else if (errorMessage.includes('constraint')) {
                    recommendations.push(
                        `Check data constraints in database ${participant.database}`,
                    );
                }
            }
        }

        return {
            canRecover,
            recoveryStrategy,
            analysis,
            recommendations: [...new Set(recommendations)], // 중복 제거
        };
    }

    /**
     * Saga Pattern 분산 트랜잭션 실행 (메인 메서드)
     * 사전 검증, Saga 실행, 실패 분석을 모두 포함한 완전한 분산 트랜잭션 메서드
     *
     * @param operations 실행할 작업들 (createDistributedOperation 를 사용하여 생성하여야 타입 추론이 완전함)
     * @param options Saga 실행 옵션
     * @returns 분산 트랜잭션 실행 결과
     */
    public async $runDistributedTransaction<TResult = any>(
        operations: readonly (
            | DistributedTransactionOperation<any>
            | {
                  database: DatabaseNamesUnion;
                  operation: (prisma: any) => Promise<any>;
                  timeout?: number;
              }
        )[],
        options: {
            prepareTimeout?: number;
            commitTimeout?: number;
            enableLogging?: boolean;
            isolationLevel?:
                'ReadUncommitted' | 'ReadCommitted' | 'RepeatableRead' | 'Serializable';
            skipValidation?: boolean; // 검증 단계를 건너뛸지 여부
        } = {},
    ): Promise<{
        success: boolean;
        result?: TransactionCommitResult<TResult>;
        validationIssues?: string[];
        error?: Error;
        recommendations?: string[];
    }> {
        try {
            // 1. 사전 검증 (옵션으로 건너뛸 수 있음)
            if (!options.skipValidation) {
                const validation = await this.validateDistributedTransaction(operations);

                if (!validation.canProceed) {
                    const recommendations = this.getRecommendationsFromValidation(validation);

                    if (options.enableLogging !== false) {
                        log.Warn('Distributed transaction validation failed', {
                            issues: validation.issues,
                            databaseStates: validation.databaseStates,
                            recommendations,
                        });
                    }

                    return {
                        success: false,
                        validationIssues: validation.issues,
                        recommendations,
                    };
                }
            }

            // 2. 분산 트랜잭션 실행
            const result = await this.distributedTransaction<TResult>(operations, {
                enableLogging: true,
                ...options,
            });

            // 3. 결과 분석 및 권장사항 제공
            if (!result.success) {
                const analysis = this.analyzeTransactionFailure(result);

                if (options.enableLogging !== false) {
                    log.Error('Distributed transaction failed', {
                        globalTransactionId: result.globalTransactionId,
                        analysis,
                        participantStates: result.participants.map((p) => ({
                            database: p.database,
                            state: p.state,
                            error: p.error?.message,
                        })),
                    });
                }

                return {
                    success: false,
                    result,
                    recommendations: analysis.recommendations,
                };
            }

            // 4. 성공 시 결과 반환
            if (options.enableLogging !== false) {
                log.Debug('Distributed transaction completed successfully', {
                    globalTransactionId: result.globalTransactionId,
                    participantCount: result.participants.length,
                    totalDuration: `${result.totalDuration}ms`,
                });
            }

            return {
                success: true,
                result,
            };
        } catch (error) {
            const errorObj = error instanceof Error ? error : new Error(String(error));

            if (options.enableLogging !== false) {
                log.Error('Unexpected error in distributed transaction', {
                    error: errorObj.message,
                    operationCount: operations.length,
                    databases: operations.map((op) => op.database),
                });
            }

            return {
                success: false,
                error: errorObj,
                recommendations: [
                    'Check logs for detailed error information',
                    'Verify database connections',
                    'Review operation logic',
                ],
            };
        }
    }

    /**
     * 검증 결과에서 권장사항 추출
     */
    private getRecommendationsFromValidation(validation: {
        issues: string[];
        databaseStates: { database: string; connected: boolean; healthy: boolean }[];
    }): string[] {
        const recommendations: string[] = [];

        for (const state of validation.databaseStates) {
            if (!state.connected) {
                recommendations.push(`Reconnect to database ${state.database}`);
            }
            if (!state.healthy) {
                recommendations.push(`Check health of database ${state.database}`);
            }
        }

        // 일반적인 문제에 대한 권장사항
        if (validation.issues.some((issue) => issue.includes('not connected'))) {
            recommendations.push('Verify database connection strings and network connectivity');
        }

        if (validation.issues.some((issue) => issue.includes('not healthy'))) {
            recommendations.push('Check database server status and resource availability');
        }

        if (validation.issues.some((issue) => issue.includes('Duplicate databases'))) {
            recommendations.push(
                'Remove duplicate database operations or combine them into single operations',
            );
        }

        if (validation.issues.some((issue) => issue.includes('at least 2 participants'))) {
            recommendations.push('Add more operations or use single database transaction instead');
        }
        return [...new Set(recommendations)]; // 중복 제거
    }
}
