import { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { HttpRejection, rejectionToBody } from '@lib/http/errors/httpRejection';
import { isHttpErrorStatus, multerErrorStatus } from '@lib/http/errors/errorCodes';
import '@lib/types/express-extensions';
import { kustoManager } from '@lib/data/di/kustoManager';
import { ErrorHandler, ErrorResponseFormat } from '@lib/http/errors/errorHandler';
import { ErrorFormatter } from '@lib/http/errors/errorFormatter';
import { redactUrlSecrets } from '@lib/http/errors/errorSanitizer';
import { log } from '@ext/winston';

/**
 * 프레임워크 필수 미들웨어(Core 소유).
 *
 * 이전에는 `src/app/routes/middleware.ts` 에 인라인으로 있어 사용자 워크스페이스에 새어
 * 있었고(수정 대상이 아닌데도), updater 가 src/app 을 제외하므로 프레임워크가 고쳐도
 * 소비자에게 전달되지 못했다. 이제 Core 가 직접 등록한다(요청마다 항상 실행).
 */

/** `req.kusto`(통합 리소스 접근 facade)를 주입한다. 모든 핸들러보다 먼저 실행. */
export function kustoInitMiddleware(req: Request, _res: Response, next: NextFunction): void {
    if (!req.kusto) {
        req.kusto = kustoManager;
    }
    next();
}

/**
 * 에러가 명시한 HTTP 상태를 고른다: 유효한(`isHttpErrorStatus`) `statusCode` → 유효한 `status` → 500.
 *
 * Express 5 의 `res.status()` 는 100–999 정수가 아니면 던진다. 라이브러리가 문자열이나 범위 밖
 * 값을 붙인 에러가 오면, 에러 핸들러 자신이 던져 JSON:API 본문 대신 Express 기본 HTML 핸들러로
 * 새어 나간다. `statusCode` 가 무효여도 `status` 가 유효하면 그것을 쓴다.
 */
function errorStatusOf(err: unknown): number {
    const e = err as { statusCode?: unknown; status?: unknown } | undefined;
    if (isHttpErrorStatus(e?.statusCode)) return e.statusCode;
    if (isHttpErrorStatus(e?.status)) return e.status;
    return 500;
}

/**
 * 전역 에러 핸들러(4-arg). 라우트 등록 이후 맨 뒤에 마운트된다(Core 가 처리).
 *
 * 에러가 명시한 HTTP 상태를 존중하고, ErrorHandler 를 경유해 NODE_ENV 기준으로 민감정보를
 * redaction 한 뒤 JSON:API 형태로 응답한다.
 */
export function globalErrorMiddleware(
    err: Error,
    req: Request,
    res: Response,
    next: NextFunction,
): void {
    if (res.headersSent) {
        next(err);
        return;
    }

    // **의도된 거절은 인프라 실패가 아니다.** `*_VALIDATED` 라우트는 `createHandler` 의
    // catch 가 이것을 알아보지만, 동사 메서드(`wrapHandler`)로 등록된 라우트는 예외를
    // `next(error)` 로 여기 흘린다. 두 자리가 갈리면 같은 `throw new HttpRejection(...)` 이
    // 등록 방식에 따라 다른 본문으로 답하게 되고, 화면은 라우트마다 다른 파싱을 해야
    // 한다. 봉투 모양 자체는 `rejectionToBody` 한 곳에만 있다.
    //
    // 아래 일반 경로를 타면 `ErrorHandler` 의 redaction 을 거쳐 메시지가 사라진다 —
    // 거절 메시지는 라우트가 사용자에게 보여주려고 지은 문장이라 그 처리가 틀렸다.
    if (err instanceof HttpRejection) {
        // 생성자가 상태를 검증하지만, 생성 뒤 망가진 값으로 res.status() 가 던지지 않게 한 번 더.
        res.status(isHttpErrorStatus(err.status) ? err.status : 500).json(rejectionToBody(err));
        return;
    }
    // `*_FILE` 의 multer 오류(크기·개수·필드 한도 초과 등)는 클라이언트의 요청 문제다. 판별은 오직
    // `instanceof multer.MulterError` — `name`/`code` 모양만 맞춘 임의의 오류는 일반 경로(마스킹)를
    // 탄다. 상태와 문장은 고정 표(`MULTER_ERROR_TABLE`)에서만 가져오고 `err.message` 는 쓰지 않는다.
    // 표 문장은 프레임워크 소유라 CRUD 와 같은 `authoredDetail` 경로로 운영에서도 4xx 에 한해 유지된다.
    const multerInfo = err instanceof multer.MulterError ? multerErrorStatus(err.code) : undefined;
    // 라우트가 잡지 않은 Prisma 오류 중 요청 탓인 것(없는 행 · 중복 등)은 CRUD 와 같은 상태로 답한다.
    const prismaInfo = multerInfo ? undefined : ErrorFormatter.prismaClientError(err);
    const status = multerInfo?.status ?? prismaInfo?.status ?? errorStatusOf(err);
    const body = ErrorHandler.handleError(multerInfo ? new Error(multerInfo.detail) : err, {
        format: ErrorResponseFormat.JSON_API,
        context: {
            path: req.originalUrl,
            method: req.method,
            status,
            ...(prismaInfo && { code: prismaInfo.code }),
            ...(multerInfo && { code: (err as multer.MulterError).code, authoredDetail: true }),
        },
        // security 생략 → applySecurity 가 NODE_ENV 기준으로 stack/connection-string 등 redaction
    });
    // 운영의 5xx 본문은 고정 문장과 id 뿐이다(`errorHandler.ts#formatJsonApiError`) — 원인은
    // 여기서 같은 id 로 남긴다. 이 로그가 없으면 동사 메서드 라우트의 5xx 원인은 어디에도 남지 않는다.
    if (status >= 500) {
        log.Error('Unhandled route error', {
            errorId: body?.errors?.[0]?.id,
            path: redactUrlSecrets(req.originalUrl ?? ''),
            method: req.method,
            status,
            name: err instanceof Error ? err.name : undefined,
            error: ErrorHandler.normalizeError(err).message,
            stack: err instanceof Error ? err.stack : undefined,
        });
    }
    res.status(status).json(body);
}
