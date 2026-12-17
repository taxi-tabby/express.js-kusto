/**
 * 애플리케이션 전역 에러 코드 상수 정의
 * 모든 에러 코드를 중앙에서 관리하여 일관성과 유지보수성을 확보
 */

/**
 * JSON:API 에러 코드
 */
export const JSON_API_ERROR_CODES = {
    // 페이지네이션 관련
    PAGINATION_REQUIRED: 'PAGINATION_REQUIRED',
    INVALID_PAGINATION_PARAMS: 'INVALID_PAGINATION_PARAMS',
    INVALID_PAGE_SIZE: 'INVALID_PAGE_SIZE',

    // 요청 검증 관련
    VALIDATION_ERROR: 'VALIDATION_ERROR',
    INVALID_REQUEST: 'INVALID_REQUEST',
    INVALID_REQUEST_FORMAT: 'INVALID_REQUEST_FORMAT',
    INVALID_UUID: 'INVALID_UUID',
    MISSING_REQUIRED_FIELD: 'MISSING_REQUIRED_FIELD',
    INVALID_FIELD_TYPE: 'INVALID_FIELD_TYPE',

    // include 정책 위반 (CRUD)
    INCLUDE_LIMIT_EXCEEDED: 'INCLUDE_LIMIT_EXCEEDED',
    INCLUDE_DEPTH_EXCEEDED: 'INCLUDE_DEPTH_EXCEEDED',
    INCLUDE_NOT_ALLOWED: 'INCLUDE_NOT_ALLOWED',

    // 리소스 상태
    RESOURCE_DELETED: 'RESOURCE_DELETED',

    // 리소스 관련
    RESOURCE_NOT_FOUND: 'RESOURCE_NOT_FOUND',
    RESOURCE_ALREADY_EXISTS: 'RESOURCE_ALREADY_EXISTS',
    INVALID_RESOURCE_TYPE: 'INVALID_RESOURCE_TYPE',
    INVALID_RESOURCE_ID: 'INVALID_RESOURCE_ID',

    // 관계 관련
    RELATIONSHIP_NOT_FOUND: 'RELATIONSHIP_NOT_FOUND',
    INVALID_RELATIONSHIP: 'INVALID_RELATIONSHIP',
    RELATIONSHIP_VIOLATION: 'RELATIONSHIP_VIOLATION',

    // 인증/권한 관련
    UNAUTHORIZED: 'UNAUTHORIZED',
    FORBIDDEN: 'FORBIDDEN',
    INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
    TOKEN_EXPIRED: 'TOKEN_EXPIRED',

    // Content-Type 관련
    UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
    INVALID_CONTENT_TYPE: 'INVALID_CONTENT_TYPE',

    // 서버 에러
    INTERNAL_ERROR: 'INTERNAL_ERROR',
    UNKNOWN_ERROR: 'UNKNOWN_ERROR',
    DATABASE_ERROR: 'DATABASE_ERROR',
    OPERATION_FAILED: 'OPERATION_FAILED',
} as const;

/**
 * CRUD 연산 에러 코드
 */
export const CRUD_ERROR_CODES = {
    // 생성 관련
    CREATE_FAILED: 'CREATE_FAILED',
    DUPLICATE_ENTRY: 'DUPLICATE_ENTRY',
    INVALID_CREATE_DATA: 'INVALID_CREATE_DATA',

    // 조회 관련
    READ_FAILED: 'READ_FAILED',
    INVALID_QUERY_PARAMS: 'INVALID_QUERY_PARAMS',
    INVALID_FILTER: 'INVALID_FILTER',
    INVALID_SORT: 'INVALID_SORT',

    // 수정 관련
    UPDATE_FAILED: 'UPDATE_FAILED',
    INVALID_UPDATE_DATA: 'INVALID_UPDATE_DATA',
    RECORD_NOT_FOUND: 'RECORD_NOT_FOUND',
    OPTIMISTIC_LOCK_FAILED: 'OPTIMISTIC_LOCK_FAILED',

    // 삭제 관련
    DELETE_FAILED: 'DELETE_FAILED',
    SOFT_DELETE_FAILED: 'SOFT_DELETE_FAILED',
    HARD_DELETE_FAILED: 'HARD_DELETE_FAILED',
    DELETE_CONSTRAINT_VIOLATION: 'DELETE_CONSTRAINT_VIOLATION',

    // 복구 관련
    RECOVER_FAILED: 'RECOVER_FAILED',
    RECORD_NOT_DELETED: 'RECORD_NOT_DELETED',
    ALREADY_RECOVERED: 'ALREADY_RECOVERED',
} as const;

/**
 * Prisma 에러 코드 매핑
 */
export const PRISMA_ERROR_CODES = {
    // 제약 조건 위반
    UNIQUE_CONSTRAINT_VIOLATION: 'UNIQUE_CONSTRAINT_VIOLATION',
    FOREIGN_KEY_CONSTRAINT_VIOLATION: 'FOREIGN_KEY_CONSTRAINT_VIOLATION',
    NULL_CONSTRAINT_VIOLATION: 'NULL_CONSTRAINT_VIOLATION',
    CONSTRAINT_VIOLATION: 'CONSTRAINT_VIOLATION',

    // 데이터 검증
    INVALID_VALUE: 'INVALID_VALUE',
    DATA_VALIDATION_ERROR: 'DATA_VALIDATION_ERROR',
    VALUE_OUT_OF_RANGE: 'VALUE_OUT_OF_RANGE',
    VALUE_TOO_LONG: 'VALUE_TOO_LONG',

    // 쿼리 관련
    QUERY_PARSING_ERROR: 'QUERY_PARSING_ERROR',
    QUERY_VALIDATION_ERROR: 'QUERY_VALIDATION_ERROR',
    QUERY_INTERPRETATION_ERROR: 'QUERY_INTERPRETATION_ERROR',
    RAW_QUERY_ERROR: 'RAW_QUERY_ERROR',

    // 연결 관련
    CONNECTION_ERROR: 'CONNECTION_ERROR',
    CONNECTION_TIMEOUT: 'CONNECTION_TIMEOUT',

    // 스키마 관련
    TABLE_NOT_FOUND: 'TABLE_NOT_FOUND',
    COLUMN_NOT_FOUND: 'COLUMN_NOT_FOUND',
    INCONSISTENT_COLUMN_DATA: 'INCONSISTENT_COLUMN_DATA',

    // 트랜잭션 관련
    TRANSACTION_CONFLICT: 'TRANSACTION_CONFLICT',
    TRANSACTION_API_ERROR: 'TRANSACTION_API_ERROR',

    // 레코드 관련
    RECORD_NOT_FOUND: 'RECORD_NOT_FOUND',

    // 관계 관련
    RELATIONSHIP_VIOLATION: 'RELATIONSHIP_VIOLATION',
} as const;

/**
 * HTTP 상태 코드 관련
 */
export const HTTP_ERROR_CODES = {
    BAD_REQUEST: 'BAD_REQUEST',
    UNAUTHORIZED: 'UNAUTHORIZED',
    FORBIDDEN: 'FORBIDDEN',
    NOT_FOUND: 'NOT_FOUND',
    METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
    CONFLICT: 'CONFLICT',
    UNPROCESSABLE_ENTITY: 'UNPROCESSABLE_ENTITY',
    TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',
    INTERNAL_SERVER_ERROR: 'INTERNAL_SERVER_ERROR',
    BAD_GATEWAY: 'BAD_GATEWAY',
    SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
    GATEWAY_TIMEOUT: 'GATEWAY_TIMEOUT',
} as const;

/**
 * 미들웨어 에러 코드
 */
export const MIDDLEWARE_ERROR_CODES = {
    RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
    MIDDLEWARE_FAILED: 'MIDDLEWARE_FAILED',
    AUTHENTICATION_FAILED: 'AUTHENTICATION_FAILED',
    AUTHORIZATION_FAILED: 'AUTHORIZATION_FAILED',
    CORS_ERROR: 'CORS_ERROR',
    FILE_UPLOAD_ERROR: 'FILE_UPLOAD_ERROR',
    FILE_SIZE_EXCEEDED: 'FILE_SIZE_EXCEEDED',
    INVALID_FILE_TYPE: 'INVALID_FILE_TYPE',
} as const;

/**
 * 비즈니스 로직 에러 코드
 */
export const BUSINESS_ERROR_CODES = {
    BUSINESS_RULE_VIOLATION: 'BUSINESS_RULE_VIOLATION',
    WORKFLOW_ERROR: 'WORKFLOW_ERROR',
    STATE_TRANSITION_ERROR: 'STATE_TRANSITION_ERROR',
    OPERATION_NOT_ALLOWED: 'OPERATION_NOT_ALLOWED',
    INSUFFICIENT_PRIVILEGES: 'INSUFFICIENT_PRIVILEGES',
    QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
    FEATURE_DISABLED: 'FEATURE_DISABLED',
} as const;

/**
 * 통합 에러 코드 (모든 카테고리 포함)
 */
export const ERROR_CODES = {
    ...JSON_API_ERROR_CODES,
    ...CRUD_ERROR_CODES,
    ...PRISMA_ERROR_CODES,
    ...HTTP_ERROR_CODES,
    ...MIDDLEWARE_ERROR_CODES,
    ...BUSINESS_ERROR_CODES,
} as const;

/**
 * 에러 코드 타입 정의
 */
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
export type JsonApiErrorCode = (typeof JSON_API_ERROR_CODES)[keyof typeof JSON_API_ERROR_CODES];
export type CrudErrorCode = (typeof CRUD_ERROR_CODES)[keyof typeof CRUD_ERROR_CODES];
export type PrismaErrorCode = (typeof PRISMA_ERROR_CODES)[keyof typeof PRISMA_ERROR_CODES];
export type HttpErrorCode = (typeof HTTP_ERROR_CODES)[keyof typeof HTTP_ERROR_CODES];
export type MiddlewareErrorCode =
    (typeof MIDDLEWARE_ERROR_CODES)[keyof typeof MIDDLEWARE_ERROR_CODES];
export type BusinessErrorCode = (typeof BUSINESS_ERROR_CODES)[keyof typeof BUSINESS_ERROR_CODES];

/**
 * 에러 코드별 기본 HTTP 상태 코드 매핑
 */
export const ERROR_STATUS_MAP: Record<string, number> = {
    // 400 Bad Request
    [ERROR_CODES.PAGINATION_REQUIRED]: 400,
    [ERROR_CODES.INVALID_PAGINATION_PARAMS]: 400,
    [ERROR_CODES.INVALID_PAGE_SIZE]: 400,
    [ERROR_CODES.VALIDATION_ERROR]: 400,
    [ERROR_CODES.INVALID_REQUEST]: 400,
    [ERROR_CODES.INVALID_REQUEST_FORMAT]: 400,
    [ERROR_CODES.INVALID_UUID]: 400,
    [ERROR_CODES.MISSING_REQUIRED_FIELD]: 400,
    [ERROR_CODES.INVALID_FIELD_TYPE]: 400,
    [ERROR_CODES.INVALID_QUERY_PARAMS]: 400,
    [ERROR_CODES.INVALID_FILTER]: 400,
    [ERROR_CODES.INVALID_SORT]: 400,
    [ERROR_CODES.INCLUDE_LIMIT_EXCEEDED]: 400,
    [ERROR_CODES.INCLUDE_DEPTH_EXCEEDED]: 400,
    [ERROR_CODES.INCLUDE_NOT_ALLOWED]: 400,
    [ERROR_CODES.BAD_REQUEST]: 400,

    // 401 Unauthorized
    [ERROR_CODES.UNAUTHORIZED]: 401,
    [ERROR_CODES.INVALID_CREDENTIALS]: 401,
    [ERROR_CODES.TOKEN_EXPIRED]: 401,
    [ERROR_CODES.AUTHENTICATION_FAILED]: 401,

    // 403 Forbidden
    [ERROR_CODES.FORBIDDEN]: 403,
    [ERROR_CODES.AUTHORIZATION_FAILED]: 403,
    [ERROR_CODES.INSUFFICIENT_PRIVILEGES]: 403,
    [ERROR_CODES.OPERATION_NOT_ALLOWED]: 403,

    // 404 Not Found
    [ERROR_CODES.NOT_FOUND]: 404,
    [ERROR_CODES.RESOURCE_NOT_FOUND]: 404,
    [ERROR_CODES.RELATIONSHIP_NOT_FOUND]: 404,
    [ERROR_CODES.RECORD_NOT_FOUND]: 404,
    [ERROR_CODES.TABLE_NOT_FOUND]: 404,
    [ERROR_CODES.COLUMN_NOT_FOUND]: 404,

    // 409 Conflict
    [ERROR_CODES.CONFLICT]: 409,
    [ERROR_CODES.RESOURCE_ALREADY_EXISTS]: 409,
    [ERROR_CODES.DUPLICATE_ENTRY]: 409,
    [ERROR_CODES.UNIQUE_CONSTRAINT_VIOLATION]: 409,
    [ERROR_CODES.OPTIMISTIC_LOCK_FAILED]: 409,

    // 415 Unsupported Media Type
    [ERROR_CODES.UNSUPPORTED_MEDIA_TYPE]: 415,
    [ERROR_CODES.INVALID_CONTENT_TYPE]: 415,

    // 422 Unprocessable Entity
    [ERROR_CODES.UNPROCESSABLE_ENTITY]: 422,
    [ERROR_CODES.BUSINESS_RULE_VIOLATION]: 422,
    [ERROR_CODES.STATE_TRANSITION_ERROR]: 422,
    [ERROR_CODES.RELATIONSHIP_VIOLATION]: 422,
    [ERROR_CODES.DATA_VALIDATION_ERROR]: 422,
    [ERROR_CODES.VALUE_OUT_OF_RANGE]: 422,

    // 429 Too Many Requests
    [ERROR_CODES.TOO_MANY_REQUESTS]: 429,
    [ERROR_CODES.RATE_LIMIT_EXCEEDED]: 429,
    [ERROR_CODES.QUOTA_EXCEEDED]: 429,

    // 410 Gone
    [ERROR_CODES.RESOURCE_DELETED]: 410,

    // 500 Internal Server Error (기본값)
    [ERROR_CODES.INTERNAL_SERVER_ERROR]: 500,
    [ERROR_CODES.INTERNAL_ERROR]: 500,
    [ERROR_CODES.UNKNOWN_ERROR]: 500,
    [ERROR_CODES.DATABASE_ERROR]: 500,
    [ERROR_CODES.OPERATION_FAILED]: 500,

    // 502 / 503 / 504 게이트웨이 (자체 프록시 미들웨어)
    [ERROR_CODES.BAD_GATEWAY]: 502,
    [ERROR_CODES.SERVICE_UNAVAILABLE]: 503,
    [ERROR_CODES.GATEWAY_TIMEOUT]: 504,
    [ERROR_CODES.CONNECTION_TIMEOUT]: 504,
};

/**
 * 에러 코드에 해당하는 HTTP 상태 코드를 반환
 * @param errorCode 에러 코드
 * @returns HTTP 상태 코드 (기본값: 500)
 */
export function getHttpStatusForErrorCode(errorCode: string): number {
    return ERROR_STATUS_MAP[errorCode] || 500;
}

/**
 * 에러 응답으로 쓸 수 있는 HTTP 상태인가 — 400–599 의 정수. (SSOT)
 *
 * Express 5 의 `res.status()` 는 100–999 정수가 아니면 던진다. 에러 객체에 실린 `status` ·
 * `statusCode`(라이브러리가 붙인 문자열, 범위 밖 값)나 `HttpRejection.status` 를 응답에 쓰기
 * 전에 이 판정을 거친다 — 통과하지 못하면 호출부는 500 으로 답한다.
 */
export function isHttpErrorStatus(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599;
}

/**
 * HTTP 상태 코드 → 표준 reason phrase 단일 출처 (SSOT).
 * 과거 openApiBuilder(STATUS_TEXT)·errorHandler(getErrorTitle)·proxyMiddleware 가
 * 동일 문구를 각자 들고 있던 것을 한 곳으로 모은다.
 */
export const HTTP_STATUS_TEXT: Record<number, string> = {
    200: 'OK',
    201: 'Created',
    202: 'Accepted',
    204: 'No Content',
    301: 'Moved Permanently',
    302: 'Found',
    304: 'Not Modified',
    400: 'Bad Request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not Found',
    405: 'Method Not Allowed',
    406: 'Not Acceptable',
    409: 'Conflict',
    410: 'Gone',
    415: 'Unsupported Media Type',
    422: 'Unprocessable Entity',
    429: 'Too Many Requests',
    500: 'Internal Server Error',
    502: 'Bad Gateway',
    503: 'Service Unavailable',
    504: 'Gateway Timeout',
};

/** HTTP 상태 코드(숫자/문자열)의 표준 reason phrase 를 반환(없으면 undefined). */
export function getStatusText(code: number | string): string | undefined {
    return HTTP_STATUS_TEXT[Number(code)];
}

/**
 * Prisma 에러 코드 → { errorCode, httpStatus } 정규(canonical) 매핑.
 *
 * 단일 진실 공급원(single source of truth). 과거 ErrorHandler.mapPrismaErrorCodes 와
 * CrudResponseFormatter.mapPrismaSpecificCodes 에 중복으로 존재하던 두 맵을 통합한다.
 *
 * - `errorCode`: 두 소비자가 (P2030/P2031 을 제외하고) 동일하게 산출하던 내부 에러 코드.
 *   httpStatus 는 `getHttpStatusForErrorCode(errorCode)` 로 파생된 참고 값이며,
 *   현재 이 맵을 읽는 소비자(errorHandler/crudHelpers)는 errorCode 만 사용한다.
 * - P2030/P2031 은 두 소비자가 서로 다른 결과를 내던 코드라 여기에 포함하지 않고,
 *   각 소비자에서 per-consumer override 로 기존 동작을 그대로 보존한다.
 */
export const PRISMA_CANONICAL_ERROR_MAP: Record<string, { errorCode: string; httpStatus: number }> =
    (() => {
        const codeToErrorCode: Record<string, string> = {
            // 데이터 관련 에러
            P2001: PRISMA_ERROR_CODES.RECORD_NOT_FOUND,
            P2002: PRISMA_ERROR_CODES.UNIQUE_CONSTRAINT_VIOLATION,
            P2003: PRISMA_ERROR_CODES.FOREIGN_KEY_CONSTRAINT_VIOLATION,
            P2004: PRISMA_ERROR_CODES.CONSTRAINT_VIOLATION,
            P2005: PRISMA_ERROR_CODES.INVALID_VALUE,
            P2006: PRISMA_ERROR_CODES.INVALID_VALUE,
            P2007: PRISMA_ERROR_CODES.DATA_VALIDATION_ERROR,
            // 쿼리 관련 에러
            P2008: PRISMA_ERROR_CODES.QUERY_PARSING_ERROR,
            P2009: PRISMA_ERROR_CODES.QUERY_VALIDATION_ERROR,
            P2010: PRISMA_ERROR_CODES.RAW_QUERY_ERROR,
            P2016: PRISMA_ERROR_CODES.QUERY_INTERPRETATION_ERROR,
            // 제약 조건 에러
            P2011: PRISMA_ERROR_CODES.NULL_CONSTRAINT_VIOLATION,
            P2012: JSON_API_ERROR_CODES.MISSING_REQUIRED_FIELD,
            P2013: JSON_API_ERROR_CODES.MISSING_REQUIRED_FIELD,
            P2014: PRISMA_ERROR_CODES.RELATIONSHIP_VIOLATION,
            P2015: JSON_API_ERROR_CODES.RELATIONSHIP_NOT_FOUND,
            P2017: PRISMA_ERROR_CODES.RELATIONSHIP_VIOLATION,
            P2018: JSON_API_ERROR_CODES.RELATIONSHIP_NOT_FOUND,
            // 입력 관련 에러
            P2019: JSON_API_ERROR_CODES.VALIDATION_ERROR,
            P2020: PRISMA_ERROR_CODES.VALUE_OUT_OF_RANGE,
            P2033: PRISMA_ERROR_CODES.VALUE_OUT_OF_RANGE,
            // 스키마 관련 에러
            P2021: PRISMA_ERROR_CODES.TABLE_NOT_FOUND,
            P2022: PRISMA_ERROR_CODES.COLUMN_NOT_FOUND,
            P2023: PRISMA_ERROR_CODES.INCONSISTENT_COLUMN_DATA,
            // 연결 및 성능/트랜잭션 에러
            P2024: PRISMA_ERROR_CODES.CONNECTION_TIMEOUT,
            P2025: JSON_API_ERROR_CODES.OPERATION_FAILED,
            P2026: BUSINESS_ERROR_CODES.OPERATION_NOT_ALLOWED,
            P2027: JSON_API_ERROR_CODES.OPERATION_FAILED,
            P2028: PRISMA_ERROR_CODES.TRANSACTION_API_ERROR,
            P2034: PRISMA_ERROR_CODES.TRANSACTION_CONFLICT,
        };

        const map: Record<string, { errorCode: string; httpStatus: number }> = {};
        for (const [prismaCode, errorCode] of Object.entries(codeToErrorCode)) {
            map[prismaCode] = { errorCode, httpStatus: getHttpStatusForErrorCode(errorCode) };
        }
        return map;
    })();

/**
 * Multer(`*_FILE` 업로드) 오류 코드 → { HTTP 상태, 공개 문장 } (SSOT).
 * 크기 초과만 413, 나머지는 클라이언트의 잘못된 요청이므로 400. `detail` 은 프레임워크가 소유한
 * 고정 문장이다 — 운영 응답에 실리는 문장은 오류 객체의 `message` 가 아니라 항상 이 표에서 온다.
 * 오류가 multer 의 것인지는 호출부가 `instanceof MulterError` 로 판별한다(이 모듈은 leaf 라 multer 를 import 하지 않는다).
 */
export const MULTER_ERROR_TABLE: Record<string, { status: number; detail: string }> = {
    LIMIT_FILE_SIZE: { status: 413, detail: 'File too large' },
    LIMIT_PART_COUNT: { status: 400, detail: 'Too many parts' },
    LIMIT_FILE_COUNT: { status: 400, detail: 'Too many files' },
    LIMIT_FIELD_KEY: { status: 400, detail: 'Field name too long' },
    LIMIT_FIELD_VALUE: { status: 400, detail: 'Field value too long' },
    LIMIT_FIELD_COUNT: { status: 400, detail: 'Too many fields' },
    LIMIT_FIELD_NESTING: { status: 400, detail: 'Field name nesting too deep' },
    LIMIT_UNEXPECTED_FILE: { status: 400, detail: 'Unexpected field' },
    MISSING_FIELD_NAME: { status: 400, detail: 'Field name missing' },
};

/** multer 코드의 상태·고정 문장. 표에 없는 코드는 400 / 'Invalid file upload'. */
export function multerErrorStatus(code: unknown): { status: number; detail: string } {
    if (
        typeof code === 'string' &&
        Object.prototype.hasOwnProperty.call(MULTER_ERROR_TABLE, code)
    ) {
        // own 키면 값은 항상 객체 — undefined 검사는 타입 좁히기용.
        const entry = MULTER_ERROR_TABLE[code];
        if (entry !== undefined) return entry;
    }
    return { status: 400, detail: 'Invalid file upload' };
}
