/**
 * Prisma 에러 → JSON:API 코드/HTTP 상태 매핑.
 *
 * 과거에는 응답 포맷팅(formatError/formatSuccess)·페이지네이션 메타·상태 매핑
 * 같은 책임이 함께 있었으나, 현재 호출되는 표면은 `mapPrismaError` 하나뿐이다
 * (응답 포맷은 ErrorHandler.formatJsonApiError, 페이지네이션 메타는
 * CrudResponseFormatter 가 담당). 미사용 메서드는 제거되었다.
 */

import { ERROR_CODES, PRISMA_CANONICAL_ERROR_MAP } from '@lib/http/errors/errorCodes';

export class ErrorFormatter {
    /**
     * Prisma 에러를 JSON:API 응답에 사용할 { code, status } 로 매핑한다.
     * 알려지지 않은 에러는 INTERNAL_ERROR / 500 으로 fallback.
     */
    static mapPrismaError(error: Error): { code: string; status: number } {
        const errorName = error.constructor.name;
        const message = error.message;

        if (errorName === 'PrismaClientValidationError') {
            return { code: ERROR_CODES.VALIDATION_ERROR, status: 400 };
        }

        if (errorName === 'PrismaClientKnownRequestError') {
            const prismaCode = (error as any).code;

            switch (prismaCode) {
                case 'P2001':
                case 'P2015':
                case 'P2018':
                case 'P2025':
                    return { code: ERROR_CODES.NOT_FOUND, status: 404 };
                case 'P2002':
                    return { code: ERROR_CODES.DUPLICATE_ENTRY, status: 409 };
                case 'P2003':
                case 'P2004':
                    return { code: ERROR_CODES.VALIDATION_ERROR, status: 400 };
                // 필수 관계를 비우거나 이어지지 않은 행을 뗌 · 컬럼이 담을 수 없는 수: 요청 탓이다.
                case 'P2014':
                case 'P2017':
                case 'P2020':
                case 'P2033': {
                    const known = PRISMA_CANONICAL_ERROR_MAP[prismaCode];
                    if (known) return { code: known.errorCode, status: known.httpStatus };
                    return { code: ERROR_CODES.DATABASE_ERROR, status: 500 };
                }
                default:
                    return { code: ERROR_CODES.DATABASE_ERROR, status: 500 };
            }
        }

        if (message.includes('Invalid UUID')) {
            return { code: ERROR_CODES.INVALID_UUID, status: 400 };
        }

        return { code: ERROR_CODES.INTERNAL_ERROR, status: 500 };
    }

    /**
     * CRUD 가 아닌 라우트(동사 · `*_VALIDATED`)에서 새어 나온 Prisma 오류 중 요청 탓인 것(4xx)만 고른다.
     * 그 밖은 undefined — 500 으로 답하고 원인을 로그에 남겨야 하는 서버 쪽 실패다.
     * `PrismaClientValidationError` 는 쿼리를 잘못 짠 코드의 버그이기 쉬워 여기서 4xx 로 바꾸지 않는다.
     */
    static prismaClientError(error: unknown): { code: string; status: number } | undefined {
        if (!(error instanceof Error)) return undefined;
        if (error.constructor.name !== 'PrismaClientKnownRequestError') return undefined;
        const mapped = this.mapPrismaError(error);
        return mapped.status < 500 ? mapped : undefined;
    }
}
