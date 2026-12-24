import type { Request, Response } from 'express';
import { ErrorFormatter } from '@lib/http/errors/errorFormatter';
import { ErrorHandler, ErrorResponseFormat } from '@lib/http/errors/errorHandler';
import { ERROR_CODES, isHttpErrorStatus } from '@lib/http/errors/errorCodes';
import { HttpRejection } from '@lib/http/errors/httpRejection';
import { isDevelopmentEnvironment } from '@lib/config/environmentLoader';
import type { ValidationError } from '@lib/http/validation/validator';
import {
    CrudClientError,
    isCrudClientError,
    type CrudErrorSource,
} from '@lib/crud/crudClientError';
import type { JsonApiErrorResponse } from '@lib/crud/crudHelpers';
import { JSON_API_CONTENT_TYPE } from '@lib/crud/jsonApiConstants';

/** `options.validation` 을 통과하지 못한 요청. 필드마다 JSON:API 오류 하나로 답한다(422). */
export class CrudValidationError extends Error {
    readonly statusCode = 422;
    constructor(readonly failures: { error: ValidationError; source: CrudErrorSource }[]) {
        super('Validation failed');
        this.name = 'CrudValidationError';
        Object.setPrototypeOf(this, CrudValidationError.prototype);
    }
}

/**
 * CRUD 오류를 JSON:API `errors` 문서로 만든다.
 *
 * CRUD 엔진이 직접 지은 4xx(`CrudClientError`)와 사용자 훅의 `HttpRejection` 만 운영에서도 문장을
 * 유지한다. 모양(순수 `Error`, duck-typed `statusCode`)으로는 판별하지 않는다 — 훅 · 라이브러리 ·
 * Prisma 예외의 문장은 운영에서 가려지고, 5xx 는 언제나 가려진다(`@lib/crud/crudClientError`).
 */
export function formatCrudError(
    error: unknown,
    code: string,
    status: number,
    path: string,
    method: string = 'UNKNOWN',
    source: CrudErrorSource = { pointer: path },
): JsonApiErrorResponse {
    const isDevelopment = isDevelopmentEnvironment();
    return ErrorHandler.handleError(error, {
        format: ErrorResponseFormat.JSON_API,
        context: {
            code,
            status,
            path,
            method,
            source,
            authoredDetail:
                status < 500 && (isCrudClientError(error) || error instanceof HttpRejection),
        },
        security: { isDevelopment, sanitizeDetails: !isDevelopment, maxDetailLength: 500 },
    });
}

/** 오류에 맞는 상태와 코드를 정한다: HttpRejection → 명시된 statusCode → Prisma 매핑. */
function classify(error: any): { status: number; code: string } {
    if (error instanceof HttpRejection && isHttpErrorStatus(error.status)) {
        return { status: error.status, code: error.code };
    }
    if (isHttpErrorStatus(error?.statusCode)) {
        return { status: error.statusCode, code: error.code || ERROR_CODES.VALIDATION_ERROR };
    }
    return ErrorFormatter.mapPrismaError(error);
}

/** 폼 본문이면 415. 폼은 다른 사이트가 사전 확인(preflight) 없이 쿠키와 함께 보낼 수 있다. */
export function rejectFormBody(req: Request): void {
    const type = req.get('Content-Type') ?? '';
    if (!/^(application\/x-www-form-urlencoded|multipart\/|text\/)/i.test(type)) return;
    throw new CrudClientError(
        `Content-Type must be ${JSON_API_CONTENT_TYPE}`,
        415,
        'INVALID_CONTENT_TYPE',
    );
}

/** CRUD 라우트의 모든 오류가 나가는 한 곳. 응답이 이미 시작됐으면 아무것도 하지 않는다. */
export function sendCrudError(
    res: Response,
    error: any,
    req: Request,
    source?: CrudErrorSource,
): void {
    if (res.headersSent) return;
    if (typeof res.setHeader === 'function') res.setHeader('Content-Type', JSON_API_CONTENT_TYPE);

    if (error instanceof CrudValidationError) {
        const documents = error.failures.map((failure) => {
            const document = formatCrudError(
                error,
                ERROR_CODES.VALIDATION_ERROR,
                error.statusCode,
                req.path,
                req.method,
                {
                    ...failure.source,
                    ...(source?.pointer &&
                        failure.source.pointer && {
                            pointer: source.pointer + failure.source.pointer,
                        }),
                },
            );
            // 검증 문장은 개발자가 적은 스키마에서 나온다 — 무엇을 고칠지 알려 주는 공개 문장이다.
            document.errors.forEach((item) => (item.detail = failure.error.message));
            return document;
        });
        const [first] = documents;
        res.status(error.statusCode).json({
            ...first,
            errors: documents.flatMap((document) => document.errors),
        });
        return;
    }

    const { status, code } = classify(error);
    const place = source ?? (isCrudClientError(error) ? error.source : undefined);
    res.status(status).json(formatCrudError(error, code, status, req.path, req.method, place));
}
