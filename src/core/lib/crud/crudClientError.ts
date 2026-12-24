export interface CrudErrorSource {
    pointer?: string;
    parameter?: string;
}

/**
 * CRUD 엔진(빌더 · `CrudQueryParser` · `PrismaQueryBuilder`)이 **직접 지은** 클라이언트 오류(4xx).
 *
 * ── 왜 명시적 표식인가 ──────────────────────────────────────────────────────
 *
 * 운영의 오류 본문은 내부를 싣지 않는다(`@lib/http/errors/errorHandler#publicDetail`). 그런데 CRUD 가
 * 지은 4xx 문장(페이지네이션 누락, 잘못된 필터 · include, 리소스 id 불일치, not found …)은
 * 클라이언트가 무엇을 고칠지 알려 주는 공개 문장이라 운영에서도 남아야 한다. 그 둘을 오류의
 * **모양**(순수 `Error` 인가, `statusCode` 가 있는가)으로 가르면, 사용자 훅이나 라이브러리가 던진
 * `new Error('internal host db-1:5432 unreachable')` 에 `statusCode = 400` 만 달려도 운영 본문에
 * 새어 나간다. 그래서 이 클래스의 인스턴스만 "프레임워크가 지은 문장" 으로 인정한다.
 *
 * 개발자 코드가 운영에서도 보여 줄 4xx 문장을 내려면 `HttpRejection` 을 던진다 — 이 클래스는
 * CRUD 엔진 내부용이며 `@core` 로 내보내지 않는다.
 *
 * `statusCode` · `code` 는 기존 duck-typed 계약(`sendMappedCrudError` 가 명시 상태를 존중) 그대로다.
 */
export class CrudClientError extends Error {
    /** 응답해야 하는 HTTP 상태(4xx). */
    readonly statusCode: number;
    /** 기계가 분기하는 공개 코드(`ERROR_CODES.*`). */
    readonly code?: string;
    /** JSON:API `errors[].source` — 요청의 어느 부분이 문제인지. 없으면 요청 경로를 쓴다. */
    readonly source?: CrudErrorSource;

    constructor(
        message: string,
        statusCode: number = 400,
        code?: string,
        source?: CrudErrorSource,
    ) {
        super(message);
        this.name = 'CrudClientError';
        this.statusCode = statusCode;
        if (code !== undefined) this.code = code;
        if (source !== undefined) this.source = source;
        // Error 를 extends 할 때 ES5 트랜스파일 환경에서 instanceof 가 깨지는 것을 막는다.
        Object.setPrototypeOf(this, CrudClientError.prototype);
    }
}

/** 이 오류의 문장을 CRUD 엔진이 직접 지었는가 — `CrudClientError` 인스턴스만 참이다. */
export function isCrudClientError(error: unknown): error is CrudClientError {
    return error instanceof CrudClientError;
}
