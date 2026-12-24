/**
 * 통합 에러 처리 시스템
 * 모든 에러 관련 로직을 중앙화하여 일관성과 유지보수성을 확보
 */

import { JsonApiErrorResponse, ErrorSecurityOptions } from '@lib/crud/crudHelpers';
import {
    ERROR_CODES,
    PRISMA_ERROR_CODES,
    HTTP_ERROR_CODES,
    PRISMA_CANONICAL_ERROR_MAP,
    getStatusText,
} from '@lib/http/errors/errorCodes';
import { JSON_API_VERSION } from '@lib/crud/jsonApiConstants';
import { removeSensitiveInformation, sanitizePrismaMessage } from '@lib/http/errors/errorSanitizer';
import { getImplementationString } from '@lib/config/packageInfo';

/** 운영의 5xx 가 싣는 유일한 문장. */
export const GENERIC_SERVER_ERROR = 'Internal server error';

/**
 * 운영에서 이 처리기를 지나는 오류의 공개 문장 — 상태마다 고정이다.
 *
 * 이 처리기에는 두 부류가 온다. ① 라이브러리 · 버그의 예외(body-parser 의 JSON 파싱 오류,
 * Express 의 param 해석 오류, Prisma 예외, 임의의 `.status` 를 단 예외) — 4xx 라도 그 문장이
 * 내부 구조를 알려 주므로 이 고정 문장으로 바꾼다. ② 프레임워크가 **직접 지은** 4xx 문장(CRUD 의
 * 페이지네이션 · 필터 · ID 불일치 · not found 등) — 호출자가 `context.authoredDetail` 로 표시하면
 * 4xx 에 한해 (`applySecurity` 를 거친) 원문을 유지한다(`resolveDetail`). 5xx 는 표시와 무관하게
 * 항상 이 문장이다. 라우트가 지은 거절(`HttpRejection`)은 이 처리기를 지나지 않는다.
 */
export function publicDetail(status: number): string {
    return status >= 500 ? GENERIC_SERVER_ERROR : getStatusText(status) || 'Bad Request';
}

// JSON:API meta.implementation 문자열 — 단일 출처(@lib/config/packageInfo)에서 파생.
const IMPLEMENTATION = getImplementationString();

/**
 * 던져진 값의 `message` 를 문자열로. 검증 라이브러리 등은 배열이나 객체를 싣기도 하는데, 그대로 두면
 * 아래의 마스킹(`.replace`)이 던져 에러 처리기 자신이 죽고 Express 의 HTML 페이지가 나간다.
 */
function toMessage(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value === undefined || value === null) return '';
    if (Array.isArray(value)) return value.map(toMessage).filter(Boolean).join(', ');
    try {
        return JSON.stringify(value) ?? '';
    } catch {
        return '';
    }
}

/**
 * 정규화된 에러 인터페이스
 */
export interface NormalizedError {
    message: string;
    name?: string | undefined;
    code?: string | undefined;
    stack?: string | string[] | undefined;
    meta?: any;
    parameter?: string | undefined;
    header?: string | undefined;
    method?: string | undefined;
    originalError?: any;
}

/**
 * 에러 응답 형식 열거형
 */
export enum ErrorResponseFormat {
    CRUD = 'crud',
    JSON_API = 'jsonapi',
}

/**
 * 통합 에러 처리 클래스
 */
export class ErrorHandler {
    /**
     * 메인 에러 처리 메서드 - 모든 에러 처리의 진입점
     */
    static handleError(
        error: Error | unknown,
        options: {
            format: ErrorResponseFormat;
            context?: {
                operation?: string | undefined;
                path?: string | undefined;
                code?: string | undefined;
                status?: number | undefined;
                title?: string | undefined;
                /**
                 * 이 오류의 문장을 프레임워크가 직접 지었는가(라이브러리/Prisma 문장이 아닌가).
                 * 참이면 운영에서도 4xx 에 한해 문장을 유지한다. 5xx 에서는 무시된다.
                 */
                authoredDetail?: boolean | undefined;
                method?: string | undefined;
                source?:
                    | {
                          pointer?: string | undefined;
                          parameter?: string | undefined;
                          header?: string | undefined;
                      }
                    | undefined;
            };
            security?: ErrorSecurityOptions | undefined;
        },
    ): any {
        // 1. 에러 정규화
        const normalizedError = this.normalizeError(error);

        // 2. 보안 처리 적용
        const sanitizedError = this.applySecurity(normalizedError, options.security);
        const sanitized = this.isSanitizing(options.security);

        // 3. 형식에 따른 응답 생성
        switch (options.format) {
            case ErrorResponseFormat.CRUD:
                return this.formatCrudError(sanitizedError, options.context, sanitized);

            case ErrorResponseFormat.JSON_API:
                return this.formatJsonApiError(sanitizedError, options.context, sanitized);
        }
    }

    /**
     * 에러 객체 정규화 (모든 에러 타입을 일관된 형태로 변환)
     */
    static normalizeError(error: Error | unknown): NormalizedError {
        // Error 객체인지 확인
        if (this.isErrorLike(error)) {
            return {
                message: toMessage(error.message) || 'An error occurred',
                name: error.name,
                code: (error as any).code,
                stack: error.stack,
                meta: (error as any).meta,
                parameter: (error as any).parameter,
                header: (error as any).header,
                method: (error as any).method,
                originalError: error,
            };
        }

        // 문자열인 경우
        if (typeof error === 'string') {
            return {
                message: error,
                name: 'StringError',
                originalError: error,
            };
        }

        // 객체이지만 Error가 아닌 경우
        if (typeof error === 'object' && error !== null) {
            const errorObj = error as Record<string, any>;
            return {
                message:
                    toMessage(errorObj.message) || toMessage(errorObj.msg) || 'An error occurred',
                name: errorObj.name || 'UnknownError',
                code: errorObj.code,
                stack: errorObj.stack,
                meta: errorObj.meta,
                parameter: errorObj.parameter,
                header: errorObj.header,
                method: errorObj.method,
                originalError: error,
            };
        }

        // 기타 모든 경우
        return {
            message: String(error) || 'An unknown error occurred',
            name: 'UnknownError',
            originalError: error,
        };
    }

    /**
     * Error 객체 또는 Error-like 객체인지 확인하는 type guard
     */
    private static isErrorLike(error: unknown): error is Error {
        return (
            error instanceof Error ||
            (typeof error === 'object' &&
                error !== null &&
                'message' in error &&
                typeof (error as any).message === 'string')
        );
    }

    /**
     * 응답에 실을 공개 문장. 걸러 내지 않으면 원문, 걸러 내면 `publicDetail(status)` — 단
     * 프레임워크가 직접 지은 4xx(`authoredDetail`)는 `applySecurity` 를 거친 원문을 유지한다.
     */
    private static resolveDetail(
        normalizedError: NormalizedError,
        status: number,
        sanitized: boolean,
        context?: { authoredDetail?: boolean },
    ): string {
        if (!sanitized) return normalizedError.message;
        if (status < 500 && context?.authoredDetail === true) return normalizedError.message;
        return publicDetail(status);
    }

    /** 운영(또는 sanitizeDetails 명시)에서 응답을 걸러 내는가 — `applySecurity` 와 같은 판단. */
    static isSanitizing(securityOptions?: ErrorSecurityOptions): boolean {
        const isDevelopment =
            securityOptions?.isDevelopment ?? process.env.NODE_ENV === 'development';
        return securityOptions?.sanitizeDetails ?? !isDevelopment;
    }

    /**
     * 보안 처리 적용
     */
    static applySecurity(
        normalizedError: NormalizedError,
        securityOptions?: ErrorSecurityOptions,
    ): NormalizedError {
        const isDevelopment =
            securityOptions?.isDevelopment ?? process.env.NODE_ENV === 'development';
        const shouldSanitize = securityOptions?.sanitizeDetails ?? !isDevelopment;
        const maxLength = securityOptions?.maxDetailLength ?? 500;

        if (!shouldSanitize) {
            // 개발 모드에서도 민감한 정보만 제거
            return {
                ...normalizedError,
                message: this.sanitizeSensitiveInfoOnly(normalizedError.message),
                stack:
                    typeof normalizedError.stack === 'string'
                        ? this.sanitizeStackTrace(normalizedError.stack, isDevelopment)
                        : normalizedError.stack,
            };
        }

        // 프로덕션 모드 또는 완전 보안 모드
        return {
            ...normalizedError,
            message: this.truncateMessage(this.sanitizeMessage(normalizedError.message), maxLength),
            stack: undefined, // 프로덕션에서는 스택 트레이스 완전 제거
            meta: this.sanitizeDetails(normalizedError.meta),
            code: normalizedError.code ? this.mapErrorCode(normalizedError.code) : undefined,
        };
    }

    /**
     * 메시지 보안 처리 (구조적 접근법)
     */
    private static sanitizeMessage(message: string): string {
        // 1. 라이브러리별 에러 처리기 적용
        let sanitized = this.applyLibrarySpecificSanitizers(message);

        // 2. 일반적인 민감한 정보 제거
        sanitized = this.removeSensitiveInformation(sanitized);

        return sanitized;
    }

    /**
     * 라이브러리별 에러 처리기 적용
     */
    private static applyLibrarySpecificSanitizers(message: string): string {
        // Prisma만 사용하므로 Prisma 에러 처리만 적용
        return this.sanitizePrismaErrors(message);
    }

    /**
     * Prisma 에러 처리
     */
    private static sanitizePrismaErrors(message: string): string {
        // 단일 출처(@lib/http/errors/errorSanitizer)로 위임 — crudHelpers 와 동일 규칙 공유.
        return sanitizePrismaMessage(message);
    }

    /**
     * 민감한 정보 제거 (연결 문자열, 자격 증명, 파일 경로, 스택 트레이스, 네트워크 정보 마스킹)
     */
    private static removeSensitiveInformation(message: string): string {
        // 단일 출처(@lib/http/errors/errorSanitizer)로 위임 — crudHelpers 와 동일 규칙 공유.
        return removeSensitiveInformation(message);
    }

    /**
     * 개발 모드용 민감한 정보만 제거
     */
    private static sanitizeSensitiveInfoOnly(message: string): string {
        const sensitivePatterns = [
            /password=[^\s&]+/gi,
            /token=[^\s&]+/gi,
            /api[_-]?key=[^\s&]+/gi,
            /secret=[^\s&]+/gi,
            /bearer\s+[^\s]+/gi,
            /authorization:\s*[^\s]+/gi,
        ];

        let sanitized = message;
        for (const pattern of sensitivePatterns) {
            sanitized = sanitized.replace(pattern, '[DEV_REDACTED]');
        }

        return sanitized;
    }

    /**
     * 스택 트레이스 보안 처리
     */
    private static sanitizeStackTrace(stack: string, isDevelopment: boolean = false): string[] {
        if (!stack) return [];

        const lines = stack
            .split('\n')
            .slice(0, isDevelopment ? 10 : 5)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);

        if (!isDevelopment) {
            // 프로덕션에서는 파일 경로 정보 제거
            return lines.map((line) => {
                return line
                    .replace(/\/Users\/[^/]+/g, '/Users/[USER]')
                    .replace(/C:\\Users\\[^\\]+/g, 'C:\\Users\\[USER]')
                    .replace(/\/home\/[^/]+/g, '/home/[USER]')
                    .replace(/at\s+.*\(/g, 'at [FUNCTION](')
                    .replace(/:\d+:\d+/g, ':[LINE]:[COL]');
            });
        }

        // 개발 모드에서는 사용자 경로만 마스킹
        return lines.map((line) => {
            return line
                .replace(/\/Users\/[^/]+/g, '/Users/[USER]')
                .replace(/C:\\Users\\[^\\]+/g, 'C:\\Users\\[USER]')
                .replace(/\/home\/[^/]+/g, '/home/[USER]');
        });
    }

    /**
     * 에러 코드 매핑
     */
    private static mapErrorCode(code: string): string {
        // Prisma만 사용하므로 Prisma 에러 코드 매핑만 적용
        const mapped = this.mapPrismaErrorCodes(code);
        if (mapped !== code) {
            return mapped;
        }

        const generic = this.mapGenericErrorCodes(code);
        if (generic !== code) {
            return generic;
        }

        return ERROR_CODES.INTERNAL_ERROR;
    }

    /**
     * Prisma 에러 코드 매핑
     *
     * 정규 맵(PRISMA_CANONICAL_ERROR_MAP, errorCodes.ts)을 단일 진실 공급원으로 사용한다.
     * 단, 정규 맵에서 의도적으로 제외된 P2030/P2031 은 이 소비자만의 고유 결과
     * (OPERATION_NOT_ALLOWED / CONNECTION_ERROR)를 보존하기 위해 override 로 처리한다.
     */
    private static mapPrismaErrorCodes(code: string): string {
        // per-consumer override: 정규 맵과 결과가 갈리는 코드 (behavior-preserving)
        if (code === 'P2030') return ERROR_CODES.OPERATION_NOT_ALLOWED;
        if (code === 'P2031') return PRISMA_ERROR_CODES.CONNECTION_ERROR;

        return PRISMA_CANONICAL_ERROR_MAP[code]?.errorCode ?? code;
    }

    /**
     * 일반적인 에러 코드 매핑
     */
    private static mapGenericErrorCodes(code: string): string {
        const genericCodeMap = new Map([
            ['400', HTTP_ERROR_CODES.BAD_REQUEST],
            ['401', HTTP_ERROR_CODES.UNAUTHORIZED],
            ['403', HTTP_ERROR_CODES.FORBIDDEN],
            ['404', HTTP_ERROR_CODES.NOT_FOUND],
            ['409', HTTP_ERROR_CODES.CONFLICT],
            ['422', HTTP_ERROR_CODES.UNPROCESSABLE_ENTITY],
            ['500', HTTP_ERROR_CODES.INTERNAL_SERVER_ERROR],
            ['502', HTTP_ERROR_CODES.BAD_GATEWAY],
            ['503', HTTP_ERROR_CODES.SERVICE_UNAVAILABLE],
            ['504', HTTP_ERROR_CODES.GATEWAY_TIMEOUT],
        ]);

        return genericCodeMap.get(code) || code;
    }

    /**
     * 에러 상세 정보 보안 처리
     */
    private static sanitizeDetails(details: any): any {
        if (!details || typeof details !== 'object') {
            return null;
        }

        const allowedFields = [
            'type',
            'field',
            'constraint',
            'table',
            'model',
            'operation',
            'count',
            'affected',
            'target',
        ];

        const sanitized: any = {};
        for (const field of allowedFields) {
            if (details[field] !== undefined) {
                sanitized[field] = details[field];
            }
        }

        return Object.keys(sanitized).length > 0 ? sanitized : null;
    }

    /**
     * 메시지 길이 제한
     */
    private static truncateMessage(message: string, maxLength: number): string {
        if (message.length <= maxLength) {
            return message;
        }
        return message.substring(0, maxLength - 3) + '...';
    }

    /**
     * CRUD 형식 에러 응답 생성
     */
    private static formatCrudError(
        normalizedError: NormalizedError,
        context?: any,
        sanitized = false,
    ): any {
        const status = context?.status ?? 500;
        return {
            error: {
                // 운영에서는 문장을 싣지 않는다 — 걸러 낸 뒤에도 DB · ORM 문장(SQLSTATE 등)이
                // 남는다(아래 formatJsonApiError 주석).
                message: this.resolveDetail(normalizedError, status, sanitized, context),
                code: normalizedError.code || ERROR_CODES.UNKNOWN_ERROR,
                // 운영에서는 싣지 않는다 — 허용 목록(table · model · constraint · target)이 곧
                // 스키마 이름이다.
                details: sanitized ? undefined : normalizedError.meta,
            },
            metadata: {
                operation: context?.operation || 'unknown',
                timestamp: new Date().toISOString(),
                affectedCount: 0,
            },
            success: false,
        };
    }

    /**
     * JSON:API 형식 에러 응답 생성
     *
     * **운영(sanitized)에서는 내부를 하나도 싣지 않는다.** 걸러 낸 뒤에도 5xx 본문에 DB · ORM 의
     * 문장(「Raw query failed. Code: `22008` …」), `meta.errorType`(PrismaClientKnownRequestError),
     * 매핑된 `errorCode`(DATABASE_ERROR), Prisma meta(table · model · constraint), `environment` 가
     * 실릴 수 있었다. 운영에서는: `detail` 은 상태마다 고정 문장(`publicDetail` — 4xx 도 라이브러리
     * 문장을 싣지 않는다; 프레임워크가 직접 지은 4xx(`context.authoredDetail`)만 예외); `meta` 는
     * `timestamp` 하나; `jsonapi.meta.implementation`(서버 패키지
     * 이름 · 판)도 없다. 원인은 서버 로그에서 `errors[0].id` 로 찾는다
     * (`routing/frameworkMiddleware.ts#globalErrorMiddleware` 가 같은 id 로 남긴다). `code` 는
     * 클라이언트가 분기에 쓰는 공개 코드라 둔다.
     */
    private static formatJsonApiError(
        normalizedError: NormalizedError,
        context?: any,
        sanitized = false,
    ): JsonApiErrorResponse {
        const errorId = `error_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        const status = context?.status || 500;
        const code = context?.code || ERROR_CODES.INTERNAL_ERROR;
        const detail = this.resolveDetail(normalizedError, status, sanitized, context);
        const meta = sanitized
            ? { timestamp: new Date().toISOString() }
            : {
                  timestamp: new Date().toISOString(),
                  ...(normalizedError.code && { errorCode: normalizedError.code }),
                  ...(normalizedError.name && { errorType: normalizedError.name }),
                  ...(normalizedError.stack && { stack: normalizedError.stack }),
                  ...(normalizedError.meta && { originalError: normalizedError.meta }),
                  environment: process.env.NODE_ENV || 'unknown',
              };

        return {
            // 운영에서는 서버 패키지 이름 · 판(`implementation`)도 싣지 않는다.
            jsonapi: sanitized
                ? { version: JSON_API_VERSION }
                : { version: JSON_API_VERSION, meta: { implementation: IMPLEMENTATION } },
            errors: [
                {
                    id: errorId,
                    links: {
                        about: ``,
                        type: ``,
                    },
                    status: String(status),
                    code: code,
                    title: context?.title || this.getErrorTitle(status),
                    detail,
                    source: context?.source,
                    meta,
                },
            ],
            meta: {
                timestamp: new Date().toISOString(),
                errorCount: 1,
                requestInfo: {
                    path: context?.path || 'unknown',
                    method: context?.method || normalizedError.method || 'UNKNOWN',
                },
            },
            links: {
                self: context?.path || '',
            },
        };
    }

    /**
     * HTTP 상태 코드에 따른 에러 제목 생성
     */
    private static getErrorTitle(status: number): string {
        // HTTP_STATUS_TEXT 단일 출처(@lib/http/errors/errorCodes)로 위임.
        return getStatusText(status) || 'Error';
    }
}
