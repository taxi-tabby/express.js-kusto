import type { Request, Response, RequestHandler, NextFunction } from 'express';
import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { isDeepStrictEqual } from 'util';
import qs from 'qs';
import { log } from '@ext/winston';
import { redactUrlSecrets } from '@lib/http/errors/errorSanitizer';
import { ErrorHandler } from '@lib/http/errors/errorHandler';
import { HttpRejection } from '@lib/http/errors/httpRejection';
import { ERROR_CODES, getHttpStatusForErrorCode, getStatusText } from '@lib/http/errors/errorCodes';

export interface ProxyOptions {
    /**
     * 업스트림 오리진(스킴 · 호스트 · 포트). 필수. 예: 'http://localhost:3001', 'https://api.example.com'
     * 경로 · 쿼리 · 자격증명은 받지 않는다(등록 시 throw) — 경로는 `pathRewrite`, 인증은 `headers` 로.
     */
    target: string;
    /** Host 헤더를 target 호스트로 교체. 기본 false. */
    changeOrigin?: boolean;
    /** 포워딩 전 경로 재작성. 객체(정규식→치환) 또는 함수. */
    pathRewrite?: Record<string, string> | ((path: string, req: Request) => string);
    /** 아웃바운드 요청에 set/override 할 헤더. */
    headers?: Record<string, string>;
    /** https 타깃 TLS 인증서 검증 여부. 기본 true. */
    secure?: boolean;
    /** 업스트림 소켓 타임아웃(ms). 기본은 제한 없음 — 멈춘 업스트림을 504 로 끊으려면 지정한다. */
    timeout?: number;
    onProxyReq?: (proxyReq: http.ClientRequest, req: Request, res: Response) => void;
    onProxyRes?: (proxyRes: http.IncomingMessage, req: Request, res: Response) => void;
    onError?: (err: Error, req: Request, res: Response) => void;
}

// RFC 2616 13.5.1 hop-by-hop 헤더 (end-to-end 가 아닌, 단일 transport-level 헤더)
const HOP_BY_HOP = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
]);

/** 등록된 프록시가 하나라도 있는가. 없으면 파싱한 본문의 원본 바이트를 붙들어 둘 이유가 없다. */
let proxyRegistered = false;
const rawBodies = new WeakMap<http.IncomingMessage, { bytes: Buffer; encoding: string }>();

/**
 * body-parser 의 `verify` 훅. 프록시가 본문을 받은 그대로 전달할 수 있게 (압축을 푼) 원본 바이트를
 * 기억한다 — 다시 직렬화하면 큰 정수 · 공백이 바뀌어 서명 검증이 깨진다.
 */
export function keepRawBodyForProxy(
    req: http.IncomingMessage,
    _res: http.ServerResponse,
    bytes: Buffer,
    encoding: string,
): void {
    if (proxyRegistered) rawBodies.set(req, { bytes, encoding });
}

/** 경로를 몇 번까지 풀어 보는가. 정상 경로는 한두 번이면 더 풀 것이 없다. */
const MAX_PATH_DECODES = 5;

/**
 * ASCII 퍼센트 인코딩을 더 풀 것이 없을 때까지 푼다. 검사용이며 전달하는 경로는 바꾸지 않는다.
 * 한도를 넘게 겹쳐 있으면 undefined.
 */
function decodeFully(path: string): string | undefined {
    let current = path;
    for (let round = 0; round < MAX_PATH_DECODES; round += 1) {
        const next = current
            .replace(/%(?:25)+/g, '%')
            .replace(/%([0-7][0-9a-f])/gi, (_match, hex) => String.fromCharCode(parseInt(hex, 16)));
        if (next === current) return current;
        current = next;
    }
    return undefined;
}

/**
 * 클라이언트가 보낸 요청 대상에서 업스트림에 넘길 경로+쿼리만 뽑는다. absolute-form
 * (`GET http://other/x`)의 오리진은 버리고, 상위 폴더로 벗어나는 점 세그먼트(`..`, `%2e%2e`)는 거절한다 —
 * 업스트림이 이를 풀면 마운트 경로 밖의 자원에 닿는다. 업스트림마다 해석이 다르므로 가장 넓게 읽는다:
 * 여러 번 인코딩한 것(`%252e`, `%25%32%65`), 경로 파라미터(`..;x`, 서블릿 컨테이너), `#` 뒤(요청 대상에는 없어야 한다)도 본다.
 */
function toPathAndQuery(url: string): string {
    const relative = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
    const path = relative.startsWith('/') ? relative : `/${relative}`;
    const segments = decodeFully(path.split('?', 1)[0] ?? '')?.split(/[/\\#]/);
    if (!segments || segments.some((segment) => /^\.{1,2}(?:[;?]|$)/.test(segment))) {
        throw new HttpRejection(
            400,
            ERROR_CODES.BAD_REQUEST,
            'Dot segments are not allowed in a proxied path',
        );
    }
    return path;
}

function applyPathRewrite(
    path: string,
    rewrite: ProxyOptions['pathRewrite'],
    req: Request,
): string {
    if (!rewrite) return path;
    if (typeof rewrite === 'function') return rewrite(path, req);
    let result = path;
    for (const [pattern, replacement] of Object.entries(rewrite)) {
        result = result.replace(new RegExp(pattern), replacement);
    }
    return result;
}

/** `Connection` 헤더가 지목해도 지우면 안 되는 헤더. 없어지면 본문 경계나 대상이 모호해진다. */
const NOT_CONNECTION_REMOVABLE = new Set(['content-length', 'host']);

/** 클라이언트가 보낸 값 그대로인 헤더인가. 서버의 미들웨어가 넣거나 바꾼 헤더는 false. */
function isClientHeader(req: Request, name: string): boolean {
    const sent = req.rawHeaders.filter(
        (_value, index) => index % 2 === 1 && req.rawHeaders[index - 1]?.toLowerCase() === name,
    );
    const separator = name === 'cookie' ? '; ' : ', ';
    return sent.length > 0 && String(req.headers[name]) === sent.join(separator);
}

function buildOutboundHeaders(
    req: Request,
    target: URL,
    options: ProxyOptions,
): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = { ...req.headers };

    // hop-by-hop 제거. connection 헤더에 나열된 토큰도 지우되, 클라이언트가 직접 보낸 헤더만이다 —
    // 아니면 `Connection: x-user-id` 한 줄로 인증 미들웨어가 넣은 헤더를 떼어낼 수 있다.
    const connection = req.headers['connection'];
    const extraHop =
        typeof connection === 'string'
            ? connection.split(',').map((s) => s.trim().toLowerCase())
            : [];
    for (const name of Object.keys(headers)) {
        const lower = name.toLowerCase();
        if (
            HOP_BY_HOP.has(lower) ||
            (extraHop.includes(lower) &&
                !NOT_CONNECTION_REMOVABLE.has(lower) &&
                isClientHeader(req, lower))
        ) {
            delete headers[name];
        }
    }

    if (options.changeOrigin) {
        headers['host'] = target.host;
    }

    // X-Forwarded-*: 마지막 홉은 위조 불가한 실제 TCP peer(req.socket.remoteAddress)를 사용한다.
    // (req.ip 는 trust proxy/신뢰 헤더 설정에 따라 앞단 프록시가 주장한 값일 수 있다 — 이 홉이 덧붙일 값은 실제 피어다.)
    const prevXff = req.headers['x-forwarded-for'];
    const clientIp = req.socket?.remoteAddress || '';
    headers['x-forwarded-for'] = prevXff ? `${prevXff}, ${clientIp}` : clientIp;
    headers['x-forwarded-proto'] = req.protocol;
    if (req.headers['host']) headers['x-forwarded-host'] = req.headers['host'];

    if (options.headers) {
        for (const [k, v] of Object.entries(options.headers)) {
            headers[k] = v;
        }
    }

    return headers;
}

/** 업스트림 응답 헤더를 옮긴다. 옮긴 이름을 `copied` 에 적는다. */
function copyResponseHeaders(
    proxyRes: http.IncomingMessage,
    res: Response,
    copied: string[],
): void {
    for (const [name, value] of Object.entries(proxyRes.headers)) {
        if (value === undefined) continue;
        if (HOP_BY_HOP.has(name.toLowerCase())) continue;
        // CORS 가 넣은 `Vary: Origin` 을 지우면 공유 캐시가 origin 마다 다른 응답을 섞는다.
        if (name.toLowerCase() === 'vary') {
            res.append('Vary', value);
            continue;
        }
        // 다중 set-cookie 등 string[] 값을 그대로 보존한다.
        res.setHeader(name, value as string | string[]);
        copied.push(name);
    }
}

/** 응답이 더 이상 쓰기 불가한 상태(이미 시작/종료/파괴)인지. */
function isResponseUnwritable(res: Response): boolean {
    return res.headersSent || res.writableEnded || res.destroyed;
}

/**
 * 업스트림 실패를 프레임워크 컨벤션(winston 로깅 + JSON:API 502/504)으로 응답한다.
 * 응답이 이미 시작/종료된 경우엔 본문을 더 쓸 수 없으므로 소켓을 끊는다.
 */
function sendProxyError(err: NodeJS.ErrnoException, req: Request, res: Response): void {
    const isTimeout =
        (err as { __timeout?: boolean }).__timeout === true || err.code === 'ETIMEDOUT';
    const code = isTimeout ? ERROR_CODES.GATEWAY_TIMEOUT : ERROR_CODES.BAD_GATEWAY;
    const status = getHttpStatusForErrorCode(code);

    log.Error(`Proxy upstream failure: ${err.code || err.message}`, {
        code,
        status,
        path: redactUrlSecrets(req.originalUrl),
        error: err.message,
    });

    if (isResponseUnwritable(res)) {
        if (!res.destroyed) res.destroy();
        return;
    }

    res.status(status).json({
        errors: [
            {
                status: String(status),
                code,
                title: getStatusText(status) ?? 'Bad Gateway',
                detail: ErrorHandler.isSanitizing()
                    ? 'Upstream request failed'
                    : `Upstream request failed: ${err.code || err.message}`,
            },
        ],
    });
}

function countKeys(value: unknown): number {
    if (typeof value !== 'object' || value === null) return 0;
    const own = Array.isArray(value) ? 0 : Object.keys(value).length;
    return Object.values(value).reduce<number>((sum, item) => sum + countKeys(item), own);
}

/**
 * 같은 키가 두 번 든 JSON 인가. `JSON.parse` 는 마지막 값만 남기지만 첫 값을 쓰는 파서도 있어,
 * 원본을 넘기면 미들웨어가 검사한 값과 업스트림이 쓰는 값이 달라진다. 올바른 JSON 에서 콜론이
 * 뒤따르는 문자열은 키뿐이므로, 그 수가 파싱한 키의 수보다 많으면 중복이다.
 */
function hasDuplicateKeys(text: string, parsed: unknown): boolean {
    const strings = text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"\s*(:)?/g);
    let keys = 0;
    for (const [, colon] of strings) if (colon) keys += 1;
    return keys !== countKeys(parsed);
}

/**
 * 원본 바이트를 그대로 보내도 되는가: 다시 파싱한 값이 지금의 `req.body` 와 같고(미들웨어가 바꾸지
 * 않았고), 파서마다 다르게 읽을 중복 키가 없어야 한다.
 */
function canForwardRaw(raw: { bytes: Buffer; encoding: string }, req: Request): boolean {
    if (!Buffer.isEncoding(raw.encoding)) return false;
    const text = raw.bytes.toString(raw.encoding);
    const isForm = String(req.headers['content-type'] || '').includes(
        'application/x-www-form-urlencoded',
    );
    try {
        const parsed =
            text === ''
                ? {}
                : isForm
                  ? qs.parse(text, { allowPrototypes: true, arrayLimit: 1000, depth: 32 })
                  : JSON.parse(text);
        if (!isForm && text !== '' && hasDuplicateKeys(text, parsed)) return false;
        return isDeepStrictEqual(parsed, req.body);
    } catch {
        return false;
    }
}

/** 파서가 이미 읽은 본문을 업스트림에 보낼 바이트로. */
function consumedBodyBytes(req: Request): Buffer {
    const raw = rawBodies.get(req);
    if (raw && canForwardRaw(raw, req)) return raw.bytes;

    const body = req.body;
    if (Buffer.isBuffer(body)) return body;
    if (typeof body === 'string') return Buffer.from(body, 'utf-8');
    if (
        body &&
        String(req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')
    ) {
        // body-parser 의 extended(qs) 파싱과 대칭이 되도록 qs 로 직렬화(중첩 객체/배열 보존).
        return Buffer.from(qs.stringify(body), 'utf-8');
    }
    // application/json 및 application/vnd.api+json 등 ({} -> '{}', [] -> '[]')
    return Buffer.from(JSON.stringify(body ?? {}), 'utf-8');
}

/**
 * 요청 본문을 업스트림으로 전달한다.
 * - 전역 body-parser 가 스트림을 소비한 경우: 받은 바이트 그대로 보낸다. 원본이 없거나, 미들웨어가
 *   `req.body` 를 바꿨거나, JSON 에 중복 키가 있으면 content-type 에 맞춰 다시 직렬화한다. 파서가 압축을 풀었으므로
 *   Content-Encoding 은 지우고 Content-Length 를 다시 계산한다.
 * - 파싱되지 않은 raw 요청: 스트림을 그대로 파이프한다. Content-Length 가 없으면 chunked 를 명시한다 —
 *   Node 는 GET/DELETE 등에 이를 붙이지 않아, 경계 없는 본문이 keep-alive 소켓에서 다음 요청으로
 *   읽힌다(request smuggling).
 *
 * "소비됨" 판정: body-parser 1.x 는 `req._body = true` 를 남겼지만 2.x(Express 5)는 남기지 않는다.
 * 그래서 스트림이 이미 끝까지 읽혔는지(`readableEnded`)와 파싱 결과(`req.body`)가 있는지로 본다.
 * 이미 읽힌 스트림을 파이프하면 업스트림은 빈 본문을 받고 Content-Length 가 어긋나 hang 한다.
 */
function forwardRequestBody(req: Request, proxyReq: http.ClientRequest): void {
    const consumed =
        (req as { _body?: boolean })._body === true ||
        (req.readableEnded && req.body !== undefined);
    if (!consumed) {
        const hasBody =
            req.headers['transfer-encoding'] !== undefined ||
            req.headers['content-length'] !== undefined;
        if (hasBody && !proxyReq.hasHeader('content-length')) {
            proxyReq.setHeader('transfer-encoding', 'chunked');
        }
        req.pipe(proxyReq);
        return;
    }

    const bytes = consumedBodyBytes(req);
    proxyReq.removeHeader('content-encoding');
    proxyReq.setHeader('content-length', bytes.length);
    if (bytes.length) proxyReq.write(bytes);
    proxyReq.end();
}

/** 잘못된 target 은 라우트 등록(부트스트랩) 시점에 명확한 메시지로 fail-fast 한다. */
function parseTarget(value: string): URL {
    let target: URL;
    try {
        target = new URL(value);
    } catch {
        throw new Error(`[proxyMiddleware] Invalid target URL: ${JSON.stringify(value)}`);
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw new Error(`[proxyMiddleware] target must be http or https: ${target.protocol}`);
    }
    // 값은 메시지에 싣지 않는다 — 자격증명이 부팅 로그에 남는다.
    if (target.username || target.password) {
        throw new Error(
            `[proxyMiddleware] target for ${target.host} must not contain credentials; use headers.authorization`,
        );
    }
    if (target.pathname !== '/' || target.search || target.hash) {
        throw new Error(
            `[proxyMiddleware] target must be an origin without a path: ${target.origin}. Add the path with pathRewrite`,
        );
    }
    return target;
}

export function createProxyMiddleware(options: ProxyOptions): RequestHandler {
    const target = parseTarget(options.target);
    proxyRegistered = true;
    const isHttps = target.protocol === 'https:';
    const defaultPort = isHttps ? 443 : 80;

    return function proxyMiddleware(req: Request, res: Response, next: NextFunction): void {
        let inboundPath: string;
        try {
            inboundPath = toPathAndQuery(req.url);
        } catch (rejection) {
            next(rejection);
            return;
        }

        // 업스트림 응답에서 옮겨 적은 헤더. 실패 응답으로 바꿀 때 되돌린다.
        const copiedHeaders: string[] = [];
        let settled = false;
        let proxyReq: http.ClientRequest | undefined;

        // 업스트림 실패/타임아웃/셋업 throw 를 단일 경로로 처리한다(한 번만 settle).
        const fail = (err: NodeJS.ErrnoException): void => {
            if (settled) return;
            settled = true;
            if (err instanceof HttpRejection) {
                next(err); // 업스트림 실패가 아니라 요청 거절
                return;
            }
            if (proxyReq && !proxyReq.destroyed) proxyReq.destroy();
            if (!isResponseUnwritable(res)) {
                for (const name of copiedHeaders) res.removeHeader(name);
            }
            if (options.onError) {
                // 응답이 이미 시작된 뒤면 onError 가 res 에 쓰면 ERR_HTTP_HEADERS_SENT 가 나므로 소켓만 정리.
                if (isResponseUnwritable(res)) {
                    if (!res.destroyed) res.destroy();
                    return;
                }
                options.onError(err, req, res);
                return;
            }
            sendProxyError(err, req, res);
        };

        // 클라이언트가 (요청 업로드 중이든 응답 스트리밍 중이든) 연결을 끊으면 업스트림을 정리한다.
        // 'aborted' 는 Node 16+ deprecated 이며 응답 스트리밍 중 disconnect 를 놓치므로 'close' 를 사용.
        res.on('close', () => {
            if (res.writableEnded) return; // 정상 완료
            settled = true; // 이후 업스트림 에러로 인한 오해성 502 로그/응답 방지
            if (proxyReq && !proxyReq.destroyed) proxyReq.destroy();
        });

        try {
            // 바꾼 뒤에도 다시 본다: `^/v1` → `/public/` 는 `/v1../x` 를 `/public/../x` 로 만든다.
            const outboundPath = toPathAndQuery(
                applyPathRewrite(inboundPath, options.pathRewrite, req),
            );

            const requestOptions: https.RequestOptions = {
                protocol: target.protocol,
                hostname: target.hostname,
                port: target.port || defaultPort,
                method: req.method,
                path: outboundPath,
                headers: buildOutboundHeaders(req, target, options),
                timeout: options.timeout,
            };
            if (isHttps) {
                requestOptions.rejectUnauthorized = options.secure !== false;
            }

            const onResponse = (proxyRes: http.IncomingMessage): void => {
                // 스트리밍 중 업스트림 응답이 끊기면 로깅 후, 헤더 전이면 502, 시작됐으면 소켓 정리.
                proxyRes.on('error', (e: NodeJS.ErrnoException) => {
                    if (settled) return;
                    log.Error(`Proxy upstream response stream error: ${e.code || e.message}`, {
                        path: redactUrlSecrets(req.originalUrl),
                        error: e.message,
                    });
                    fail(e);
                });
                // 이 콜백은 바깥 try 가 끝난 뒤에 돈다 — 여기서 던지면 프로세스가 죽는다.
                try {
                    if (options.onProxyRes) options.onProxyRes(proxyRes, req, res);
                    copyResponseHeaders(proxyRes, res, copiedHeaders);
                    res.statusCode = proxyRes.statusCode || 502;
                    proxyRes.pipe(res);
                } catch (err) {
                    fail(err as NodeJS.ErrnoException);
                }
            };

            proxyReq = isHttps
                ? https.request(requestOptions, onResponse)
                : http.request(requestOptions, onResponse);

            proxyReq.on('error', fail);
            proxyReq.on('timeout', () => {
                const err: NodeJS.ErrnoException = new Error('Proxy request timed out');
                err.code = 'ETIMEDOUT';
                (err as { __timeout?: boolean }).__timeout = true;
                fail(err);
            });

            // onProxyReq 는 본문 전송 이전에 호출해야 헤더 변경이 반영된다.
            if (options.onProxyReq) options.onProxyReq(proxyReq, req, res);

            forwardRequestBody(req, proxyReq);
        } catch (err) {
            // 셋업 단계(경로/헤더 검증, request 생성)의 동기 throw 도 일관된 에러 경로로 위임한다.
            fail(err as NodeJS.ErrnoException);
        }
    };
}
