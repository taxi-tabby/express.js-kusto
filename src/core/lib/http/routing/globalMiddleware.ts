import { AsyncResource } from 'node:async_hooks';
import express, { Request, Response, NextFunction, RequestHandler } from 'express';
import helmet from 'helmet';
import { log } from '@ext/winston';
import { cookieParser } from '@lib/http/routing/cookieMiddleware';
import { cors, type CorsOptions } from '@lib/http/routing/corsMiddleware';
import { keepRawBodyForProxy } from '@lib/http/routing/proxyMiddleware';
import { redactUrlSecrets } from '@lib/http/errors/errorSanitizer';
import { JSON_API_CONTENT_TYPE } from '@lib/crud/jsonApiConstants';

/**
 * 기본 글로벌 미들웨어 "정책" 스택(Core 제공, 교체 가능).
 *
 * helmet(보안 헤더) / CORS / cookie / body 파서 / 요청 로깅 — 합리적 기본값을 env 로 구동한다.
 * 사용자는 `app/routes/middleware.ts` 에서 `...defaultGlobalMiddleware()` 를 spread 한 뒤 자신의
 * 미들웨어를 추가하거나, 옵션으로 정책을 조정한다. middleware.ts 가 없으면 로더가 이 기본을 적용한다.
 *
 * (필수 미들웨어 — req.kusto 주입 / clientIp / 전역 에러 — 는 Core 가 별도로 소유한다. 여기엔 없다.)
 */

/**
 * JSON·폼 본문의 기본 한도. 본문은 인증 미들웨어보다 먼저 통째로 메모리에 읽히므로 작게 둔다.
 * 파일은 `*_FILE` 라우트로 받고, 큰 JSON 을 받는 앱만 `bodyLimit` 을 올린다.
 */
export const DEFAULT_BODY_LIMIT = '1mb';

export interface GlobalMiddlewareOptions {
    /** CORS 허용 오리진. 미지정 시 env `CORS_WHITELIST`(JSON 배열 또는 콤마 구분)에서 읽음. */
    corsWhitelist?: string[];
    /** body 파서 크기 한도(기본 {@link DEFAULT_BODY_LIMIT}). */
    bodyLimit?: string;
    /**
     * 서명 쿠키(`req.signedCookies`, `res.cookie(..., { signed: true })`)의 비밀값. 배열이면 첫 값으로
     * 서명하고 모두 받아들인다. 이 스택 뒤에 `cookieParser(secret)` 를 붙이면 쿠키가 이미 읽힌 뒤라 듣지 않는다.
     */
    cookieSecret?: string | string[];
    /** helmet 옵션 override(미지정 시 기본 CSP). */
    helmet?: Parameters<typeof helmet>[0];
    /** 요청 로깅(Footwalk) 비활성화. */
    disableRequestLog?: boolean;
}

/** CORS 화이트리스트 — env `CORS_WHITELIST`(JSON 배열 또는 콤마 구분). */
export function resolveCorsWhitelist(explicit?: string[]): string[] {
    if (Array.isArray(explicit)) return explicit;
    // 문자열을 그대로 쓰면 `includes` 가 앞부분만 같은 origin 도 통과시킨다. env 처럼 목록으로 읽는다.
    const env: string | undefined = explicit ?? process.env.CORS_WHITELIST;
    if (!env) return [];
    try {
        return env.trim().startsWith('[')
            ? JSON.parse(env)
            : env
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean);
    } catch {
        log.Warn('Failed to parse CORS_WHITELIST');
        return [];
    }
}

function buildCorsOptions(whitelist: string[]): CorsOptions {
    return {
        optionsSuccessStatus: 204,
        methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'],
        origin: (origin, callback) => {
            if (!origin || whitelist.includes(origin)) {
                callback(null, true);
            } else {
                // 요청자가 정하는 값이다. 터미널 제어 문자(C1)는 헤더에 올 수 있다.
                const shown = origin.slice(0, 200).replace(/[^\x20-\x7e]/g, '?');
                log.Warn(`CORS blocked: ${shown}`);
                callback(null, false);
            }
        },
        credentials: true,
    };
}

const DEFAULT_HELMET: Parameters<typeof helmet>[0] = {
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            scriptSrc: ["'self'"],
            imgSrc: ["'self'", 'data:', 'http://localhost:3000', 'http://localhost:3001'],
            connectSrc: ["'self'", 'http://localhost:3000', 'http://localhost:3001'],
        },
    },
};

/**
 * 요청 로깅(winston Footwalk 레벨). 클라이언트 IP 는 Core 의 clientIp 미들웨어가 채운다.
 *
 * **응답이 끝난 뒤에 한 줄을 적는다.** 요청이 들어온 순간에 적으면 로그는 "무엇을 물었는가" 만 알고
 * "무엇이라 답했는가" 는 모른다. 간헐적인 4xx 를 쫓을 때 그 침묵이 문제가 된다 — 클라이언트가 본 상태
 * 코드를 로그에서 확인할 수 없으니 앱이 낸 답인지 앞단(프록시·CDN)이 낸 답인지 가릴 수 없다.
 *
 * 줄 수를 늘리지 않고 시점만 옮긴 것은 로그 양 때문이다: 요청과 응답을 따로 적으면 요청이 많은 화면에서
 * 로그가 그대로 두 배가 된다.
 *
 * `close` 도 듣는다. 클라이언트가 중간에 끊으면 `finish` 는 오지 않고, 그때 상태 코드만 적으면 보내지
 * 않은 답을 보냈다고 말하는 것이 된다 — 그래서 그 경우는 `aborted` (헤더를 보낸 뒤면 `aborted:<상태>`)로
 * 따로 표시한다.
 */
function requestLogMiddleware(req: Request, res: Response, next: NextFunction): void {
    const method = req.method ?? '?';
    const url = redactUrlSecrets(req.originalUrl ?? '?');
    const startedAt = Date.now();
    let told = false;
    // 끊긴 연결의 `close` 는 소켓 쪽에서 불려 요청의 비동기 컨텍스트(AsyncLocalStorage)가 없다.
    const tell = AsyncResource.bind((outcome: string): void => {
        if (told) return;
        told = true;
        const ip = req.ip;
        const ips = req.ips ? req.ips.join(',') : '';
        log.Footwalk(
            `[${method}] i[${ip || ips}] ${url} ${outcome} ${Date.now() - startedAt}ms`,
            {},
        );
    });
    res.on('finish', () => tell(String(res.statusCode)));
    // 헤더를 보내기 전에 끊겼으면 상태 코드가 없다 — Express 의 초기값 200 을 답한 것처럼 적지 않는다.
    res.on('close', () => tell(res.headersSent ? `aborted:${res.statusCode}` : 'aborted'));
    next();
}

/**
 * 기본 글로벌 미들웨어 정책 스택을 반환한다(순서대로).
 * helmet → cors → cookieParser → body(json+urlencoded) → requestLog.
 */
export function defaultGlobalMiddleware(options: GlobalMiddlewareOptions = {}): RequestHandler[] {
    const limit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
    const whitelist = resolveCorsWhitelist(options.corsWhitelist);
    const stack: RequestHandler[] = [
        helmet(options.helmet ?? DEFAULT_HELMET),
        cors(buildCorsOptions(whitelist)),
        cookieParser(options.cookieSecret),
        express.json({
            type: ['application/json', JSON_API_CONTENT_TYPE],
            limit,
            verify: keepRawBodyForProxy,
        }),
        express.urlencoded({ extended: true, limit, verify: keepRawBodyForProxy }),
    ];
    if (!options.disableRequestLog) {
        stack.push(requestLogMiddleware);
    }
    return stack;
}
