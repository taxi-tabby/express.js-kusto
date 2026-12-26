import type { Request, RequestHandler, Response } from 'express';

/**
 * CORS 미들웨어. npm `cors` 2.8 과 같은 옵션과 헤더를 낸다(THIRD_PARTY_NOTICES.md).
 *
 * 일부러 다르게 한 것:
 * - `g`/`y` 플래그가 붙은 RegExp 도 요청마다 처음부터 맞춰 본다(원본은 한 번 걸러 거부한다).
 * - 알 수 없는 origin 값(Promise, URL 등)은 허용하지 않는다. 원본은 참인 값이면 모두 허용한다.
 * - 옵션 함수나 origin 함수가 거부하거나 오류를 낸 응답에도 `Vary: Origin` 을 단다. 없으면 공유 캐시가 이 응답을 허용된
 *   origin 에게 준다.
 * - 옵션을 `Object.prototype` 에서 읽지 않는다.
 */

export type StaticOrigin = boolean | string | RegExp | Array<boolean | string | RegExp>;

/** 허용할 origin 을 `callback(null, origin)` 으로 정한다. 거짓 값을 주면 CORS 헤더를 보내지 않는다. */
export type CustomOrigin = (
    requestOrigin: string | undefined,
    callback: (err: Error | null, origin?: StaticOrigin) => void,
) => void;

export interface CorsOptions {
    /** 기본 `'*'`. 거짓 값이면(`undefined` 를 직접 준 것도) CORS 헤더를 보내지 않는다. */
    origin?: StaticOrigin | CustomOrigin | undefined;
    /** 기본 `'GET,HEAD,PUT,PATCH,POST,DELETE'`. */
    methods?: string | string[] | undefined;
    /** 없으면 요청의 `Access-Control-Request-Headers` 를 그대로 허용한다. */
    allowedHeaders?: string | string[] | undefined;
    /** `allowedHeaders` 의 다른 이름. */
    headers?: string | string[] | undefined;
    exposedHeaders?: string | string[] | undefined;
    credentials?: boolean | undefined;
    maxAge?: number | string | undefined;
    /** `OPTIONS` 에 답하지 않고 다음 핸들러로 넘긴다. */
    preflightContinue?: boolean | undefined;
    /** 기본 204. */
    optionsSuccessStatus?: number | undefined;
}

/** 요청마다 옵션을 정하는 함수. */
export type CorsOptionsDelegate = (
    req: Request,
    callback: (err: Error | null, options?: CorsOptions) => void,
) => void;

const DEFAULT_METHODS = 'GET,HEAD,PUT,PATCH,POST,DELETE';

const joined = (value: string | string[] | undefined): string | undefined =>
    Array.isArray(value) ? value.join(',') : value;

const isString = (value: unknown): value is string =>
    typeof value === 'string' || value instanceof String;

/** `res.vary` 는 Express 에만 있다. 원본처럼 Node 의 http 응답에서도 동작해야 한다. */
function addVary(res: Response, field: string): void {
    const current = [res.getHeader('Vary') ?? []].flat().join(', ');
    const fields = current.toLowerCase().split(/\s*,\s*/);
    if (fields.includes('*') || fields.includes(field.toLowerCase())) return;
    res.setHeader('Vary', current ? `${current}, ${field}` : field);
}

function isOriginAllowed(origin: string | undefined, allowed: StaticOrigin): boolean {
    if (Array.isArray(allowed)) return allowed.some((entry) => isOriginAllowed(origin, entry));
    if (isString(allowed)) return origin === String(allowed);
    if (allowed instanceof RegExp) {
        if (allowed.global || allowed.sticky) allowed.lastIndex = 0;
        return allowed.test(String(origin));
    }
    return allowed === true;
}

function setOrigin(res: Response, origin: StaticOrigin, requestOrigin: string | undefined): void {
    if (origin === '*') {
        res.setHeader('Access-Control-Allow-Origin', '*');
        return;
    }
    addVary(res, 'Origin');
    const value = isString(origin)
        ? String(origin)
        : isOriginAllowed(requestOrigin, origin)
          ? requestOrigin
          : undefined;
    if (value) res.setHeader('Access-Control-Allow-Origin', value);
}

function setPreflightHeaders(req: Request, res: Response, options: CorsOptions): void {
    const methods = joined(options.methods ?? DEFAULT_METHODS);
    if (methods) res.setHeader('Access-Control-Allow-Methods', methods);

    const configured = options.allowedHeaders || options.headers;
    if (!configured) addVary(res, 'Access-Control-Request-Headers');
    const allowedHeaders = joined(configured || req.headers['access-control-request-headers']);
    if (allowedHeaders) res.setHeader('Access-Control-Allow-Headers', allowedHeaders);

    const maxAge = options.maxAge;
    if (maxAge || typeof maxAge === 'number') {
        res.setHeader('Access-Control-Max-Age', String(maxAge));
    }
}

export function cors(options?: CorsOptions | CorsOptionsDelegate): RequestHandler {
    const getOptions: CorsOptionsDelegate =
        typeof options === 'function' ? options : (_req, callback) => callback(null, options);

    return function corsMiddleware(req, res, next) {
        getOptions(req, (optionsError, given) => {
            const dynamic = typeof options === 'function';
            if (optionsError) {
                addVary(res, 'Origin');
                return next(optionsError);
            }
            const current: CorsOptions = Object.assign(Object.create(null), { origin: '*' }, given);

            const respond = (origin: StaticOrigin): void => {
                const isPreflight = req.method?.toUpperCase() === 'OPTIONS';
                setOrigin(res, origin, req.headers.origin);
                if (current.credentials === true) {
                    res.setHeader('Access-Control-Allow-Credentials', 'true');
                }
                if (isPreflight) setPreflightHeaders(req, res, current);
                const exposed = joined(current.exposedHeaders);
                if (exposed) res.setHeader('Access-Control-Expose-Headers', exposed);

                if (!isPreflight || current.preflightContinue) return next();
                res.statusCode = current.optionsSuccessStatus ?? 204;
                // 204 여도 길이가 없으면 본문을 기다리는 브라우저가 있다(Safari).
                res.setHeader('Content-Length', '0');
                res.end();
            };

            const { origin } = current;
            if (!origin) {
                // 고정된 옵션이면 모든 응답이 같다. 함수가 정했으면 origin 마다 다를 수 있다.
                if (dynamic) addVary(res, 'Origin');
                return next();
            }
            if (typeof origin !== 'function') return respond(origin);
            origin(req.headers.origin, (originError, allowed) => {
                if (allowed && !originError) return respond(allowed);
                addVary(res, 'Origin');
                next(originError || undefined);
            });
        });
    };
}
