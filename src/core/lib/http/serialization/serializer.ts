/**
 * 직렬화 유틸리티
 * BigInt와 기타 직렬화 불가능한 타입들을 처리합니다.
 */

import { log } from '@ext/winston';
import type { Request, Response } from 'express';

/** `Buffer` 를 포함한 바이트 배열인가. (`instanceof` 는 다른 실행 영역의 배열을 놓친다) */
function isBytes(value: object): value is Uint8Array {
    return Object.prototype.toString.call(value) === '[object Uint8Array]';
}

/**
 * BigInt를 문자열로 변환하는 직렬화 함수
 * 중첩된 객체와 배열도 재귀적으로 처리합니다.
 */
export function serializeBigInt(obj: any): any {
    if (obj === null || obj === undefined) {
        return obj;
    }

    if (typeof obj === 'bigint') {
        return obj.toString();
    }

    if (Array.isArray(obj)) {
        return obj.map(serializeBigInt);
    }

    if (typeof obj === 'object') {
        const serialized: any = {};
        for (const [key, value] of Object.entries(obj)) {
            serialized[key] = serializeBigInt(value);
        }
        return serialized;
    }

    return obj;
}

/**
 * Date 객체를 ISO 문자열로 변환하는 직렬화 함수
 */
export function serializeDate(obj: any): any {
    if (obj === null || obj === undefined) {
        return obj;
    }

    if (obj instanceof Date) {
        return obj.toISOString();
    }

    if (Array.isArray(obj)) {
        return obj.map(serializeDate);
    }

    if (typeof obj === 'object') {
        const serialized: any = {};
        for (const [key, value] of Object.entries(obj)) {
            serialized[key] = serializeDate(value);
        }
        return serialized;
    }

    return obj;
}

/**
 * 모든 직렬화를 한번에 처리하는 통합 함수
 * BigInt -> string, Date -> ISO string, Prisma Date objects -> date string, 바이트 -> base64.
 * `toJSON()` 이 있는 값(Prisma Decimal, 숨길 필드를 거르는 클래스 등)은 JSON.stringify 처럼 그 결과를 쓴다.
 */
export function serialize(obj: any): any {
    if (obj === null || obj === undefined) {
        return obj;
    }

    if (typeof obj === 'bigint') {
        return obj.toString();
    }

    if (typeof obj === 'object') {
        if (isBytes(obj)) {
            return Buffer.from(obj.buffer, obj.byteOffset, obj.byteLength).toString('base64');
        }
        if (typeof (obj as any).toJSON === 'function') {
            const json = (obj as any).toJSON();
            // 자기 자신을 돌려주는 toJSON 은 아래에서 일반 객체로 처리한다.
            if (json !== obj) return serialize(json);
        }
    }

    // Prisma의 @db.Date 타입 처리 - 빈 객체이지만 내부적으로 날짜 데이터를 가지고 있음
    if (typeof obj === 'object' && obj.constructor === Object) {
        // 빈 객체이지만 Date 프로토타입 메서드가 있는 경우 (Prisma Date)
        if (Object.keys(obj).length === 0 && typeof obj.valueOf === 'function') {
            try {
                const dateValue = obj.valueOf();
                if (typeof dateValue === 'number' || dateValue instanceof Date) {
                    const date = new Date(dateValue);
                    if (!isNaN(date.getTime())) {
                        // DATE 타입은 시간 정보 없이 날짜만 반환 (YYYY-MM-DD 형식)
                        return date.toISOString().split('T')[0];
                    }
                }
            } catch (e: any) {
                // valueOf() 실패 시 원본 반환. 빈 객체가 응답에 포함될 수 있으니 디버그용 흔적은 남긴다.
                log.Debug(
                    'serialize: valueOf() failed on Date-candidate object, returning original',
                    { message: e?.message },
                );
            }
        }
    }

    if (Array.isArray(obj)) {
        return obj.map(serialize);
    }

    if (typeof obj === 'object') {
        const serialized: any = {};
        for (const [key, value] of Object.entries(obj)) {
            serialized[key] = serialize(value);
        }
        return serialized;
    }

    return obj;
}

/**
 * Prisma Date 객체를 감지하고 처리하는 전용 함수
 */
export function serializePrismaDate(obj: any): any {
    if (obj === null || obj === undefined) {
        return obj;
    }

    // Prisma Date 객체 감지 및 처리
    if (typeof obj === 'object' && obj.constructor === Object && Object.keys(obj).length === 0) {
        try {
            // 객체의 프로토타입에서 날짜 정보 추출 시도
            const objStr = obj.toString();
            if (objStr && objStr !== '[object Object]') {
                const date = new Date(objStr);
                if (!isNaN(date.getTime())) {
                    return date.toISOString().split('T')[0]; // YYYY-MM-DD 형식
                }
            }

            // valueOf 메서드 시도
            if (typeof obj.valueOf === 'function') {
                const dateValue = obj.valueOf();
                if (typeof dateValue === 'number' || dateValue instanceof Date) {
                    const date = new Date(dateValue);
                    if (!isNaN(date.getTime())) {
                        return date.toISOString().split('T')[0];
                    }
                }
            }
        } catch (e: any) {
            // 변환 실패 시 원본 반환. 빈 객체가 응답에 포함될 수 있으니 디버그용 흔적은 남긴다.
            log.Debug(
                'serializePrismaDate: failed to convert Prisma Date-candidate object, returning original',
                { message: e?.message },
            );
        }
    }

    if (obj instanceof Date) {
        return obj.toISOString().split('T')[0]; // DATE 타입은 날짜만
    }

    if (Array.isArray(obj)) {
        return obj.map(serializePrismaDate);
    }

    if (typeof obj === 'object') {
        const serialized: any = {};
        for (const [key, value] of Object.entries(obj)) {
            serialized[key] = serializePrismaDate(value);
        }
        return serialized;
    }

    return obj;
}

/**
 * Express 미들웨어용 JSON replacer 함수
 * JSON.stringify의 두 번째 인자로 사용
 */
export function jsonReplacer(key: string, value: any): any {
    if (typeof value === 'bigint') {
        return value.toString();
    }
    return value;
}

/**
 * Express 응답 데이터를 안전하게 직렬화하는 헬퍼
 */
export function safeJsonResponse(data: any): string {
    return JSON.stringify(data, jsonReplacer);
}

/** 배열이면 원소 타입, 아니면 그대로 (pick/omit 키를 원소 키로 좁히기 위함) */
type ArrEl<T> = T extends readonly (infer E)[] ? E : T;

/**
 * 라우터 응답 serializer 형태. 함수(임의 재구성/리네임) 또는 선언형 pick/omit.
 * pick/omit 키는 (배열이면) 원소 타입의 키로 제한된다.
 */
export type ResponseSerializer<T> =
    | ((data: T, req: Request) => unknown | Promise<unknown>)
    | { pick: readonly (keyof ArrEl<T>)[] }
    | { omit: readonly (keyof ArrEl<T>)[] };

/** 정제 후 응답 본문(data) 타입 계산 — IDE 추론/문서용 */
export type SerializedResult<T, Sz> = Sz extends (d: T, req: Request) => infer R
    ? Awaited<R>
    : Sz extends { pick: readonly (infer K extends keyof ArrEl<T>)[] }
      ? T extends readonly any[]
          ? Pick<ArrEl<T>, K>[]
          : Pick<ArrEl<T>, K>
      : Sz extends { omit: readonly (infer K extends keyof ArrEl<T>)[] }
        ? T extends readonly any[]
            ? Omit<ArrEl<T>, K>[]
            : Omit<ArrEl<T>, K>
        : never;

function pickKeys<T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Pick<T, K> {
    const out = {} as Pick<T, K>;
    for (const k of keys) if (k in obj) out[k] = obj[k];
    return out;
}

function omitKeys<T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Omit<T, K> {
    const drop = new Set<PropertyKey>(keys as readonly PropertyKey[]);
    const out: any = {};
    for (const k of Object.keys(obj)) if (!drop.has(k)) out[k] = (obj as any)[k];
    return out as Omit<T, K>;
}

/** serializer 를 한 번 실행한다. 비동기 함수형만 promise 를 돌려준다. */
function runResponseSerializer(data: unknown, sz: ResponseSerializer<any>, req: Request): unknown {
    if (typeof sz === 'function') {
        return sz(data as any, req);
    }
    if (data === null || data === undefined || typeof data !== 'object') {
        return data;
    }
    const apply = (item: any) =>
        item && typeof item === 'object'
            ? 'pick' in sz
                ? pickKeys(item, sz.pick as any)
                : omitKeys(item, sz.omit as any)
            : item;
    return Array.isArray(data) ? data.map(apply) : apply(data);
}

/**
 * 응답 데이터에 serializer 를 적용한다.
 * - 함수형: 값 전체를 받아 그대로 변형(배열 매핑은 사용자 책임). async 허용.
 * - pick/omit: 배열이면 원소별, 단일 객체면 그대로 적용. null/undefined/원시값은 통과.
 */
export async function applyResponseSerializer(
    data: unknown,
    sz: ResponseSerializer<any>,
    req: Request,
): Promise<unknown> {
    return await runResponseSerializer(data, sz, req);
}

/**
 * 핸들러가 값을 돌려주지 않고 `res.json(data)` 를 직접 불러도 serializer 가 적용되게 한다.
 * 숨기도록 설정한 필드가 응답 방식에 따라 새지 않게 하는 장치다.
 *
 * 상태가 400 이상인 응답(오류 본문)은 자원이 아니므로 건드리지 않는다. 비동기 serializer 면 결과를
 * 기다렸다가 보낸다.
 *
 * @param onError 비동기 serializer 의 실패를 넘길 곳
 * @returns `pending()` 은 비동기 전송이 진행 중이면 그 promise. `restore()` 는 원래 `res.json` 으로
 *          되돌린다 — 핸들러의 반환값을 호출자가 직접 보내기 직전에만 부른다(핸들러가 콜백에서 늦게
 *          `res.json` 을 부를 수도 있으므로 그 전에는 되돌리지 않는다).
 */
export function serializeDirectJson(
    req: Request,
    res: Response,
    sz: ResponseSerializer<any>,
    onError: (error: unknown) => void,
): { restore: () => void; pending: () => Promise<void> | undefined } {
    const originalJson = res.json;
    let sending: Promise<void> | undefined;
    const restore = (): void => {
        res.json = originalJson;
    };
    res.json = function (body?: any) {
        restore();
        if (res.statusCode >= 400) return originalJson.call(res, body);
        const shaped = runResponseSerializer(body, sz, req);
        if (typeof (shaped as PromiseLike<unknown> | undefined)?.then === 'function') {
            sending = Promise.resolve(shaped).then((value) => {
                originalJson.call(res, serialize(value));
            });
            sending = sending.catch(onError);
            return res;
        }
        return originalJson.call(res, serialize(shaped));
    } as Response['json'];
    return { restore, pending: () => sending };
}
