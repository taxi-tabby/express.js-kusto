import crypto from 'node:crypto';
import type { RequestHandler } from 'express';

/**
 * 쿠키 파서. npm `cookie-parser` 1.4 와 같은 형식을 읽는다(THIRD_PARTY_NOTICES.md). Express 의
 * `res.cookie(name, value, { signed: true })` 가 만든 서명 쿠키도 그대로 읽는다.
 *
 * 일부러 다르게 한 것: 비밀값 목록에 빈 문자열이나 문자열이 아닌 값이 있으면 던진다. 빈 비밀값으로
 * 만든 서명은 누구나 만들 수 있다.
 */

declare global {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace Express {
        interface Request {
            /** 쿠키 파서에 준 첫 비밀값. `res.cookie(..., { signed: true })` 가 쓴다. */
            secret?: string | undefined;
            /**
             * 서명이 맞는 쿠키. 서명이 틀린 쿠키는 `false` 다.
             */

            signedCookies: Record<string, any>;
        }
    }
}

export interface CookieParseOptions {
    /** 값을 푸는 함수(기본 `decodeURIComponent`). 던지면 원래 값을 쓴다. */
    decode?: (value: string) => string;
}

type Secret = string | string[] | undefined;

const SIGNED_PREFIX = 's:';
const JSON_PREFIX = 'j:';
/** SHA-256 을 `=` 없는 base64 로 적은 길이. */
const SIGNATURE_LENGTH = 43;
const hasOwn = Object.prototype.hasOwnProperty;

function toSecrets(secret: Secret): string[] {
    if (!secret) return [];
    const secrets = Array.isArray(secret) ? secret : [secret];
    if (secrets.some((entry) => typeof entry !== 'string' || entry === '')) {
        throw new TypeError('Cookie secrets must be non-empty strings.');
    }
    return secrets;
}

const isBlank = (char: string | undefined): boolean => char === ' ' || char === '\t';

/** 앞뒤의 공백과 탭만 뗀다. 정규식은 긴 공백에서 길이의 제곱만큼 걸린다. */
function trimBlanks(text: string): string {
    let start = 0;
    let end = text.length;
    while (start < end && isBlank(text[start])) start++;
    while (end > start && isBlank(text[end - 1])) end--;
    return text.slice(start, end);
}

/** `Cookie` 헤더를 읽는다. 같은 이름은 첫 값만 쓴다. */
export function parseCookies(header: string, options?: CookieParseOptions): Record<string, string> {
    const cookies: Record<string, string> = {};
    // 이름과 `=` 를 합쳐 두 글자는 돼야 쿠키다(RFC 6265).
    if (header.length < 2) return cookies;
    const decode = options?.decode ?? decodeURIComponent;

    for (const pair of header.split(';')) {
        const equals = pair.indexOf('=');
        if (equals === -1) continue;
        const name = trimBlanks(pair.slice(0, equals));
        if (name === '__proto__' || hasOwn.call(cookies, name)) continue;

        let value = trimBlanks(pair.slice(equals + 1));
        if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
        try {
            cookies[name] = decode(value);
        } catch {
            cookies[name] = value;
        }
    }
    return cookies;
}

/** `j:` 로 시작하는 값을 JSON 으로 읽는다. 아니거나 깨졌으면 `undefined`. */
export function JSONCookie(value: string): unknown {
    if (typeof value !== 'string' || !value.startsWith(JSON_PREFIX)) return undefined;
    try {
        return JSON.parse(value.slice(JSON_PREFIX.length));
    } catch {
        return undefined;
    }
}

/** 객체 안의 JSON 쿠키를 그 자리에서 바꾼다. */
export function JSONCookies<T extends Record<string, unknown>>(cookies: T): T {
    for (const name of Object.keys(cookies)) {
        const value = JSONCookie(cookies[name] as string);
        if (value) (cookies as Record<string, unknown>)[name] = value;
    }
    return cookies;
}

function unsign(signed: string, secret: string): string | false {
    const dot = signed.lastIndexOf('.');
    // 길이가 틀린 서명이 수천 개 와도 HMAC 을 계산하지 않는다.
    if (dot === -1 || signed.length - dot - 1 !== SIGNATURE_LENGTH) return false;
    const value = signed.slice(0, dot);
    const expected = crypto
        .createHmac('sha256', secret)
        .update(value)
        .digest('base64')
        .replace(/=+$/, '');
    const actual = Buffer.from(signed.slice(dot + 1));
    const wanted = Buffer.from(expected);
    return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted)
        ? value
        : false;
}

/** 서명 쿠키의 값. 서명이 틀리면 `false`, 서명 쿠키(`s:`)가 아니면 받은 값 그대로다. */
export function signedCookie(value: string, secret: Secret): string | false | undefined {
    if (typeof value !== 'string') return undefined;
    if (!value.startsWith(SIGNED_PREFIX)) return value;
    const signed = value.slice(SIGNED_PREFIX.length);
    for (const candidate of toSecrets(secret)) {
        const result = unsign(signed, candidate);
        if (result !== false) return result;
    }
    return false;
}

/** 서명 쿠키를 골라 새 객체로 주고, 받은 객체에서는 지운다. */
export function signedCookies(
    cookies: Record<string, unknown>,
    secret: Secret,
): Record<string, string | false | undefined> {
    const result = Object.create(null) as Record<string, string | false | undefined>;
    for (const name of Object.keys(cookies)) {
        const value = cookies[name];
        const unsigned = signedCookie(value as string, secret);
        if (value === unsigned) continue;
        result[name] = unsigned;
        delete cookies[name];
    }
    return result;
}

/** `req.cookies` 와 `req.signedCookies` 를 채운다. `secret` 은 교체 중인 비밀값의 목록일 수 있다. */
export function cookieParser(
    secret?: string | string[],
    options?: CookieParseOptions,
): RequestHandler {
    const secrets = toSecrets(secret);

    return function cookieMiddleware(req, _res, next) {
        // 앞의 미들웨어가 이미 읽었다.
        if (req.cookies) return next();

        req.secret = secrets[0];
        req.cookies = Object.create(null);
        req.signedCookies = Object.create(null);

        const header = req.headers.cookie;
        if (!header) return next();

        const cookies = parseCookies(header, options);
        if (secrets.length > 0) {
            req.signedCookies = JSONCookies(signedCookies(cookies, secrets));
        }
        req.cookies = JSONCookies(cookies);
        next();
    };
}
