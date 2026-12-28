import { Request, Response, NextFunction, RequestHandler as ExpressRequestHandler } from 'express';
import { Validator, Schema, FieldSchema, ValidatorType } from '@lib/http/validation/validator';
import { log } from '@ext/winston';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';
import type { Injectable } from '@core/register';
import { prismaManager } from '@lib/data/database/prismaManager';
import { repositoryManager } from '@lib/data/database/repositoryManager';
import {
    ResponseSerializer,
    applyResponseSerializer,
    serialize,
    serializeDirectJson,
} from '@lib/http/serialization/serializer';
import { HttpRejection, rejectionToBody } from '@lib/http/errors/httpRejection';
import { ERROR_CODES, isHttpErrorStatus } from '@lib/http/errors/errorCodes';
import { ErrorHandler, GENERIC_SERVER_ERROR } from '@lib/http/errors/errorHandler';
import { ErrorFormatter } from '@lib/http/errors/errorFormatter';
import { redactUrlSecrets } from '@lib/http/errors/errorSanitizer';

/** 본문이 없는 상태 코드. 핸들러가 값을 돌려주지 않아도 이 상태를 정했으면 응답이 끝난 것이다. */
const BODILESS_STATUSES = new Set([204, 205, 304]);

export interface RequestConfig {
    body?: Schema;
    query?: Schema;
    params?: Schema;
}

export interface ResponseConfig {
    [statusCode: number]: Schema;

    /**
     * 정적 구현 검증(`validateHandlerImplementation`)에서 건너뛸 상태 코드들.
     *
     * ── 왜 항목 안이 아니라 여기인가 ────────────────────────────────────────
     *
     * 원래 이 마커는 각 항목 안의 `__skipImplementationCheck: true` 였고 런타임은
     * 지금도 그것을 읽는다(아래 `ResponseConfigEntryMeta`). 그런데 항목의 타입은
     * `Schema`(`{ [key: string]: FieldSchema }`)라 `boolean` 필드를 받지 못한다 —
     * 즉 **프레임워크가 문서화한 opt-out 을 타입이 금지하고 있었다.** `as const
     * satisfies ResponseConfig` 를 쓰는 라우트는 이 기능을 아예 쓸 수 없었다.
     *
     * 인덱스 시그니처가 `[statusCode: number]` 라서 문자열 이름의 프로퍼티는
     * 제약하지 않는다 — 그래서 설정 수준에 목록으로 두면 타입이 깨끗하게 성립하고,
     * 기존 항목 단위 마커도 그대로 동작한다(둘 중 하나만 있으면 건너뛴다).
     *
     * ── 무엇을 잃는지 ───────────────────────────────────────────────────────
     *
     * 여기 적힌 코드는 "선언했지만 구현하지 않았다" 검사를 받지 않는다. 라우트가
     * 그 코드를 더 이상 내지 않게 되어도 부팅은 조용히 성공한다. 그러므로 이것은
     * **핸들러 소스에 리터럴이 나타날 수 없는 경우**에만 쓴다 — 대표적으로 상태가
     * 피호출자(모듈)의 예외 타입 안에 있어 소스 스캔이 원리적으로 볼 수 없을 때다.
     */
    __skipImplementationCheck?: readonly number[];
}

/**
 * 응답 설정 항목에 부가될 수 있는 정적 분석 opt-out 마커.
 * 실제 스키마 필드가 아니라, 핸들러 구현 검증(휴리스틱)에서 알려진 오탐을
 * 개별 상태 코드 단위로 건너뛰기 위한 플래그다.
 */
interface ResponseConfigEntryMeta {
    __skipImplementationCheck?: boolean;
}

export interface HandlerConfig {
    request?: RequestConfig | undefined;
    response?: ResponseConfig | undefined;
    serialize?: ResponseSerializer<any> | undefined;
    sourceInfo?: {
        filePath: string;
        lineNumber?: number | undefined;
    };
}

export interface ValidatedRequest<TConfig extends RequestConfig = RequestConfig> extends Request {
    validatedData: {
        body: TConfig['body'] extends Schema ? ValidatedData<TConfig['body']> : any;
        query: TConfig['query'] extends Schema ? ValidatedData<TConfig['query']> : any;
        params: TConfig['params'] extends Schema ? ValidatedData<TConfig['params']> : any;
    };
}

/**
 * 요청 스키마로 검증한 데이터의 타입. 핸들러 밖(서비스, 테스트)에서 쓸 때 스키마를
 * `const createUser = { ... } satisfies Schema` 로 따로 적고 `ValidatedData<typeof createUser>` 로 꺼낸다.
 */
// 앞쪽에 모든 키를 두어야 스키마가 타입 매개변수인 도우미 함수에서도 필드를 읽을 수 있다.
export type ValidatedData<T extends Schema> = {
    -readonly [K in keyof T]?: FilledType<T[K]> | NullIfCleared<T[K]> | undefined;
} & {
    -readonly [K in keyof T as IsFilled<T[K]> extends true ? K : never]:
        FilledType<T[K]> | NullIfCleared<T[K]>;
};

type Flatten<T> = { [K in keyof T]: T[K] };

/** 보내지 않아도 결과에 값이 있는 필드. */
type IsFilled<F extends FieldSchema> = F extends { required: true } | { default: unknown }
    ? true
    : false;

/**
 * 기본값은 검사하지 않고 넣으므로, 필드의 타입에 맞지 않으면 그 타입도 더한다. 배열과 객체 안의 문자열은
 * TypeScript 가 `string` 으로 넓혀 기억하므로 목록과 비교하지 않는다.
 */
type FilledType<F extends FieldSchema> = F extends { default: infer D }
    ? [D] extends [D extends object ? Widened<ExtractFieldType<F>> : ExtractFieldType<F>]
        ? ExtractFieldType<F>
        : ExtractFieldType<F> | D
    : ExtractFieldType<F>;

type Widened<T> = T extends string
    ? string
    : T extends number
      ? number
      : T extends boolean
        ? boolean
        : T extends readonly (infer E)[]
          ? readonly Widened<E>[]
          : T extends object
            ? { readonly [K in keyof T]: Widened<T[K]> }
            : T;

/**
 * 선택 필드는 `null` 도 통과하지만, 맨 바깥에서는 하위 필드를 적은 객체에만 적는다.
 * 다른 타입에도 적으면 `string | undefined` 로 쓰던 기존 코드가 모두 오류가 된다.
 */
type NullIfCleared<F extends FieldSchema> = F extends { required: true }
    ? never
    : F extends { type: 'object'; properties: Schema }
      ? null
      : never;

/** `enum` 에 적은 값 가운데 `Base` 인 것. 목록이 없거나 값을 알 수 없으면 `Base` 그대로. */
type EnumOf<T extends FieldSchema, Base> = T extends { enum: readonly (infer E)[] }
    ? 0 extends 1 & E
        ? Base
        : [Extract<E, Base>] extends [never]
          ? Base
          : Extract<E, Base>
    : Base;

// Helper type to extract field types based on FieldSchema
export type ExtractFieldType<T extends FieldSchema> = T['type'] extends 'string'
    ? EnumOf<T, string>
    : T['type'] extends 'number'
      ? EnumOf<T, number>
      : T['type'] extends 'boolean'
        ? EnumOf<T, boolean>
        : T['type'] extends 'array'
          ? T extends { items: infer I extends FieldSchema }
              ? ItemType<I>[]
              : ArrayElement<T>[]
          : T['type'] extends 'object'
            ? T extends { properties: infer P extends Schema }
                ? NestedFields<P>
                : any
            : T['type'] extends 'email'
              ? EnumOf<T, string>
              : T['type'] extends 'url' | 'uuid'
                ? EnumOf<T, string>
                : T['type'] extends 'file'
                  ? any
                  : T['type'] extends 'binary'
                    ? any
                    : T['type'] extends 'buffer'
                      ? Buffer
                      : any;

/** `items` 없이 `enum` 만 적은 배열은 원소마다 그 목록과 비교한다. */
type ArrayElement<T extends FieldSchema> = T extends { enum: readonly (infer E)[] } ? E : any;

type ItemType<T extends FieldSchema> = T extends { required: false }
    ? ExtractFieldType<T> | null
    : ExtractFieldType<T>;

/** 객체의 하위 필드. 선택 필드는 `null` 도 통과하므로 타입에 적는다. */
type NestedFields<P extends Schema> = Flatten<
    {
        -readonly [K in keyof P as IsFilled<P[K]> extends true ? K : never]:
            FilledType<P[K]> | (P[K] extends { required: true } ? never : null);
    } & {
        -readonly [K in keyof P as IsFilled<P[K]> extends true ? never : K]?:
            ExtractFieldType<P[K]> | null | undefined;
    }
>;

/** 검증 전에 문자열로 바뀌는 값: BigInt, Date, Decimal, 바이트. */
type Stringable = string | bigint | Uint8Array | { toJSON(): string };

/** 하위 필드를 적지 않은 `object`. 배열과, Date 처럼 문자열이 되는 값은 실행할 때 거절된다. */
type PlainObject = object & {
    readonly [Symbol.iterator]?: never;
    readonly toJSON?: () => object;
};

// 첫 줄: `const total: FieldSchema = ...` 처럼 넓게 적은 필드는 타입을 알 수 없으므로 막지 않는다.
type ResponseValue<T extends FieldSchema> = ValidatorType extends T['type']
    ? any
    : T['type'] extends 'number'
      ? EnumOf<T, number>
      : T['type'] extends 'boolean'
        ? EnumOf<T, boolean>
        : T['type'] extends 'array'
          ? T extends { items: infer I extends FieldSchema }
              ? readonly (I extends { required: false }
                    ? ResponseValue<I> | null
                    : ResponseValue<I>)[]
              : readonly unknown[]
          : T['type'] extends 'object'
            ? T extends { properties: infer P extends Schema }
                ? ResponseFields<P>
                : PlainObject
            : EnumOf<T, Stringable>;

type AlwaysSent<F> = F extends { default: unknown }
    ? false
    : F extends { required: true }
      ? true
      : false;

type ResponseFields<S extends Schema> = [keyof S] extends [never]
    ? Record<string, never>
    : { [K in keyof S as AlwaysSent<S[K]> extends true ? K : never]: ResponseValue<S[K]> } & {
          [K in keyof S as AlwaysSent<S[K]> extends true ? never : K]?:
              ResponseValue<S[K]> | (S[K] extends { required: true } ? never : null) | undefined;
      };

/**
 * 응답 스키마에 맞는 반환값의 타입. 핸들러에서 `return { ... } satisfies ResponseBody<typeof response, 200>`
 * 로 쓰면 빠진 필드, 다른 타입, 선언하지 않은 필드와 상태 코드를 컴파일할 때 찾는다.
 *
 * 상태 코드는 응답 설정에 따옴표 없이 적어야 한다. 변수나 펼침(`...row`)에 든 선언하지 않은 필드는 TypeScript 가 알려 주지 않는다.
 */
export type ResponseBody<
    TConfig extends ResponseConfig,
    TStatus extends keyof TConfig & number,
> = TConfig[TStatus] extends Schema ? ResponseFields<TConfig[TStatus]> : never;

export interface InvalidField {
    source: 'body' | 'query' | 'params';
    /** 점과 대괄호로 적은 경로. 예: `address.zip`, `tags[1]` */
    field: string;
}

export interface ApiResponse {
    success: boolean;
    data?: any;
    error?: {
        message: string;
        /**
         * 기계가 분기하는 코드. `HttpRejection` 을 던지거나 `sendError` 를 코드와 함께
         * 직접 호출한 응답에만 실린다 — 코드 없이 호출한 기존 자리는 이 필드가 없다
         * (선택 필드라 하위호환).
         */
        code?: string;
        /** 요청 검증에 실패한 필드. 환경과 무관하게 싣고, 보낸 값은 싣지 않는다. */
        fields?: InvalidField[];
        details?: any;
    };
    timestamp: string;
}

export class RequestHandler {
    /**
     * 요청 검증 미들웨어 생성
     */
    static validateRequest(config: RequestConfig) {
        return (req: ValidatedRequest, res: Response, next: NextFunction) => {
            const errors: any[] = [];
            const validatedData: any = {};

            // Body 검증
            if (config.body) {
                // Express 5 / body-parser 2: 본문이 없거나 Content-Type 이 파서와 맞지 않으면
                // `req.body` 는 `{}` 가 아니라 undefined 다. 빈 본문으로 보고 검증해 필수 필드는
                // 422 로 거절한다(undefined 를 그대로 넘기면 필드 접근에서 TypeError → 500).
                const bodyResult = Validator.validateBody(req.body ?? {}, config.body);
                if (!bodyResult.isValid) {
                    errors.push(...bodyResult.errors.map((err) => ({ ...err, source: 'body' })));
                } else {
                    validatedData.body = bodyResult.data;
                }
            }

            // Query 검증
            if (config.query) {
                const queryResult = Validator.validateQuery(req.query, config.query);
                if (!queryResult.isValid) {
                    errors.push(...queryResult.errors.map((err) => ({ ...err, source: 'query' })));
                } else {
                    validatedData.query = queryResult.data;
                }
            }

            // Params 검증
            if (config.params) {
                const paramsResult = Validator.validateParams(req.params, config.params);
                if (!paramsResult.isValid) {
                    errors.push(
                        ...paramsResult.errors.map((err) => ({ ...err, source: 'params' })),
                    );
                } else {
                    validatedData.params = paramsResult.data;
                }
            }
            // 검증 실패 시 에러 응답
            if (errors.length > 0) {
                // 개발자를 위한 자세한 로깅
                log.Silly(
                    `Validation errors for ${req.method} ${redactUrlSecrets(req.originalUrl)}`,
                    { errors },
                );
                // 어느 필드인지는 환경과 무관하게 알린다. 보낸 값과 이유는 개발 모드의 details 에만 있다.
                return this.sendError(
                    res,
                    422,
                    'Validation failed',
                    ERROR_CODES.VALIDATION_ERROR,
                    errors,
                    errors.map(({ source, field }) => ({ source, field })),
                );
            }

            // 검증된 데이터를 request 객체에 저장
            req.validatedData = validatedData;
            next();
        };
    }

    /**
     * 응답 데이터 검증 및 필터링. 배열이면 스키마를 원소마다 적용한다.
     * 최상위에 스키마에 없는 필드가 있으면 던지고, 중첩 객체의 그런 필드는 빼고 경고를 남긴다.
     */
    static validateAndFilterResponse(data: any, schema: Schema): any {
        if (!schema) return data;
        if (Array.isArray(data)) {
            return data.map((item) => this.validateAndFilterResponse(item, schema));
        }

        // 정의되지 않은 필드 검사
        const undefinedFields = this.checkUndefinedFields(data, schema);
        if (undefinedFields.length > 0) {
            throw new Error(
                `Response contains undefined fields not in schema: ${undefinedFields.join(', ')}`,
            );
        }

        const result = Validator.validate(data, schema, 'response');
        if (!result.isValid) {
            throw new Error(
                `Response validation failed: ${result.errors.map((e) => e.message).join(', ')}`,
            );
        }

        return result.data;
    }

    /**
     * 스키마에 정의되지 않은 필드 확인
     */
    private static checkUndefinedFields(data: any, schema: Schema): string[] {
        if (!data || typeof data !== 'object') {
            return [];
        }

        const undefinedFields: string[] = [];
        const schemaKeys = Object.keys(schema);

        // 데이터의 모든 키를 순회하며 스키마에 정의되지 않은 필드 확인
        Object.keys(data).forEach((key) => {
            if (!schemaKeys.includes(key)) {
                undefinedFields.push(key);
            }
        });

        return undefinedFields;
    }

    /**
     * 핸들러가 돌려준 데이터를 보낸다. BigInt · Date · Decimal · 바이트는 검증 전에 JSON 값으로 바꾼다.
     * 상태 코드가 400 이상이면 같은 봉투에 `success: false` 로 싣는다.
     */
    static sendSuccess(
        res: Response,
        data?: any,
        statusCode: number = 200,
        responseSchema?: Schema,
        responseConfig?: ResponseConfig,
    ): void {
        let filteredData: unknown;

        // 응답 상태 코드가 ResponseConfig에 정의되어 있는지 확인
        if (responseConfig && !responseConfig[statusCode]) {
            log.Error(`Undefined status code ${statusCode} in response config`, {
                statusCode,
                availableCodes: Object.keys(responseConfig),
                data,
            });
            // development 가 아니면 고정 문장 — 응답 설정 · 검증 계층의 이름을 밖에 알리지 않는다. 원인은 위 로그에 있다.
            return this.sendError(
                res,
                500,
                ErrorHandler.isSanitizing()
                    ? GENERIC_SERVER_ERROR
                    : `Internal server error - status code ${statusCode} not defined in response config`,
            );
        }

        try {
            filteredData = serialize(data);
            if (responseSchema && filteredData) {
                filteredData = this.validateAndFilterResponse(filteredData, responseSchema);
            }
        } catch (error) {
            log.Error('Response validation error', {
                error: error instanceof Error ? error.message : 'Unknown error',
                stack: error instanceof Error ? error.stack : undefined,
            });
            return this.sendError(
                res,
                500,
                ErrorHandler.isSanitizing()
                    ? GENERIC_SERVER_ERROR
                    : 'Internal server error - response validation failed',
            );
        }

        const response: ApiResponse = {
            success: statusCode < 400,
            data: filteredData,
            timestamp: new Date().toISOString(),
        };

        res.status(statusCode).json(response);
    }

    /**
     * 에러 응답 전송
     *
     * `code` 는 선택이다(4번째 인자) — 기존 3-arg `(res, status, message)` 호출은 그대로
     * 컴파일·동작한다(응답에서 `error.code` 필드만 빠진다). 기계가 읽는 코드를 실어야 하는
     * 호출부는 그것을 `message` 자리에 욱여넣지 않고 이 자리로 넘긴다. `details` 는 5번째로
     * 밀렸다(개발 모드 전용 진단).
     *
     * 0.2.8 호환 shim: 예전 시그니처는 `(res, status, message, details?)` 였다. 그 식으로
     * `sendError(res, 500, 'x', err)` 를 부르면 에러 객체(Prisma 라면 code/meta/clientVersion)가
     * `error.code` 로 모든 환경에 실린다. 그래서 문자열이 아닌 4번째 인자는 예전처럼 개발 전용
     * `details` 로 취급하고 `code` 는 비운다.
     *
     * `details` 는 `NODE_ENV === 'development'` 일 때만 싣는다(`ErrorHandler.isSanitizing` 과 같은
     * 실패 시 닫힘 규칙 — staging/test/미설정은 가린다).
     */
    static sendError(
        res: Response,
        statusCode: number = 500,
        message: string = 'Internal server error',
        code?: string,
        details?: any,
        fields?: InvalidField[],
    ): void {
        let publicCode: string | undefined = code;
        let diagnostic: unknown = details;
        if (code !== undefined && typeof code !== 'string') {
            publicCode = undefined;
            diagnostic = details ?? code;
        }
        const exposeDetails = !ErrorHandler.isSanitizing();

        const response: ApiResponse = {
            success: false,
            error: {
                message,
                ...(publicCode ? { code: publicCode } : {}),
                ...(fields ? { fields } : {}),
                // 개발 모드에서만 상세 정보 제공
                ...(exposeDetails && diagnostic ? { details: diagnostic } : {}),
            },
            timestamp: new Date().toISOString(),
        };

        res.status(statusCode).json(response);
    }

    /**
     * `HttpRejection` 하나를 응답으로 옮긴다.
     *
     * `sendError` 와 갈라 둔 이유는 `details` 의 성격이 다르기 때문이다 — `sendError` 의
     * `details` 는 개발 모드 전용 진단이고, `HttpRejection.details` 는 환경과 무관하게
     * 나가는 제품 계약이다(그 필드의 주석 참조). 한 함수에 두 의미를 태우면 어느 쪽이
     * 프로덕션에서 사라지는지 호출부가 알 수 없게 된다.
     */
    static sendRejection(res: Response, rejection: HttpRejection): void {
        // 봉투 모양은 `rejectionToBody` 한 곳에만 있다 — `globalErrorMiddleware` 도 같은
        // 함수를 쓰므로, 같은 거절이 라우트 등록 방식에 따라 다르게 보일 수 없다.
        // 생성자가 상태를 검증하지만, 생성 뒤 망가진 값으로 Express 5 의 res.status() 가 던지지 않게.
        const status = isHttpErrorStatus(rejection.status) ? rejection.status : 500;
        res.status(status).json(rejectionToBody(rejection) as unknown as ApiResponse);
    }

    /**
     * 라우트 핸들러 코드를 정적 분석하여 정의된 응답 상태 코드가 적절하게 구현되어 있는지 검증
     */
    static validateHandlerImplementation(
        responseConfig: ResponseConfig | undefined,
        handlerSource: string,
        sourceInfo?: { filePath: string; lineNumber?: number | undefined },
    ): string[] {
        if (!responseConfig) return [];

        // 개발 환경에서만 실행
        if (process.env.NODE_ENV === 'production') return [];

        // **숫자 키만 상태 코드다.** `__skipImplementationCheck` 같은 설정 수준 메타
        // 프로퍼티가 상태 코드로 오인되면 "구현 누락" 오판이 되어 라우트 전체가 부팅
        // 시점에 500 미들웨어로 바뀐다.
        const statusCodes = Object.keys(responseConfig).filter((k) => /^\d+$/.test(k));
        if (statusCodes.length <= 1) return []; // 기본 응답 코드만 있으면 검증 불필요

        // 기본 200 상태 코드를 제외한 다른 상태 코드들
        const nonDefaultStatusCodes = statusCodes.filter((code) => code !== '200');
        const missingImplementations: string[] = [];
        for (const code of nonDefaultStatusCodes) {
            // P2-13: 정규식 정적 분석은 휴리스틱이라 false positive 가 발생할 수 있다.
            //        알려진 오탐은 해당 응답 설정에 `__skipImplementationCheck: true` 로
            //        명시적으로 opt-out 하여, STRICT 모드 전체를 끄지 않고 개별 코드만 건너뛴다.
            const entryMeta = responseConfig[code as unknown as number] as
                (Schema & ResponseConfigEntryMeta) | undefined;
            // 설정 수준 목록(`ResponseConfig.__skipImplementationCheck`)도 같은 효과다.
            const skipList = responseConfig.__skipImplementationCheck;
            if (
                entryMeta?.__skipImplementationCheck === true ||
                skipList?.includes(Number(code)) === true
            ) {
                continue;
            }

            // 상태 코드 설정 코드가 핸들러에 있는지 확인

            // 주석 처리된 행 제거 (/* */, //, JSDoc 등 처리)
            const handlerWithoutComments = handlerSource
                .replace(/\/\*[\s\S]*?\*\//g, '') // 여러 줄 주석 제거
                .replace(/\/\/.*$/gm, '') // 한 줄 주석 제거
                .replace(/^\s*\*.*$/gm, ''); // JSDoc 라인 제거

            // 조건식의 결과인 리터럴: `status(ok ? 200 : 409)`. 비교하거나 계산하는 수는 세지 않는다.
            const result = `(?:[?:]|\\|\\||&&)\\s*${code}(?=\\s*(?:[:),;\\n]|$))`;
            const insideCall = `(?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*?${result}`;
            const conditionalPattern = new RegExp(
                `(?:^|[.\\s])(?:status|sendStatus)\\s*\\(${insideCall}|` +
                    // 대입문은 연산자에서 줄이 바뀔 때만 다음 줄까지 본다. 두 갈래가 같은 줄바꿈에 맞으면
                    // 역추적이 지수로 늘어나므로 겹치지 않게 적는다.
                    `\\bstatus(?:Code)?\\s*=(?![=>])(?:[^;\\n]|(?<=[?:=]\\s*)\\n|(?<![?:=]\\s*)\\n(?=\\s*[?:]))*?${result}|` +
                    `throw\\s+new\\s+[\\w$]+\\s*\\((?:[^(),]|\\([^()]*\\))*?${result}`,
            );

            // 상태 코드 설정을 감지하는 정규식 (변수 사용 패턴도 포함)
            const statusSetPattern = new RegExp(
                `(?<!['"\`])(?:\\.|\\s|^)status\\s*\\(\\s*(?:${code}|[a-zA-Z_$][a-zA-Z0-9_$]*\\s*(?:===?|==|===)\\s*${code})\\s*\\)|` + // .status(code) 또는 .status(변수) 패턴
                    `sendStatus\\s*\\(\\s*(?:${code}|[a-zA-Z_$][a-zA-Z0-9_$]*\\s*(?:===?|==|===)\\s*${code})\\s*\\)|` + // sendStatus(code) 패턴
                    `statusCode\\s*[\\s:=]*\\s*(?:${code}|[a-zA-Z_$][a-zA-Z0-9_$]*\\s*(?:===?|==|===)\\s*${code})|` + // statusCode = code 패턴
                    `['"]?status(?:Code)?['"]?\\s*[:=]\\s*(?:${code}|[a-zA-Z_$][a-zA-Z0-9_$]*\\s*(?:===?|==|===)\\s*${code})|` + // status: code 패턴
                    `['"]?${code}['"]?\\s*[:=]|` + // "400": {...} 패턴
                    `[a-zA-Z_$][a-zA-Z0-9_$]*\\s*=\\s*${code}\\b`, // 변수 = 400 패턴
                'i',
            );

            // 에러 핸들링을 감지하는 정규식
            const errorHandlerPattern = new RegExp(
                `sendError.*?(?:${code}|[a-zA-Z_$][a-zA-Z0-9_$]*\\s*(?:===?|==|===)\\s*${code})|` + // sendError 함수 호출 패턴
                    `throw\\s+.*(${code}|(?:new\\s+)?Error|[a-zA-Z_$][a-zA-Z0-9_$]*Error)|` + // throw 문 패턴
                    // throw new HttpRejection(400, ...) 패턴 — `.status(400)` 리터럴이 아니라
                    // `throw new HttpRejection(status, code, message)` 로 거절을 내는 핸들러는
                    // 위 패턴에 걸리지 않을 수 있다(`.` 는 개행을 넘지 못해 같은 줄에 코드
                    // 숫자나 `...Error` 식별자가 있을 때만 매치한다). `\\s*` 는 개행도
                    // 포함하므로 Prettier 가 인자를 여러 줄로 접어도(흔한 포맷) 그대로 매치한다.
                    `throw\\s+new\\s+[A-Za-z_$][A-Za-z0-9_$]*\\s*\\(\\s*(?:${code}|[a-zA-Z_$][a-zA-Z0-9_$]*\\s*(?:===?|==|===)\\s*${code})|` +
                    `return\\s+.*(?:${code}|error|[a-zA-Z_$][a-zA-Z0-9_$]*\\s*(?:===?|==|===)\\s*${code})|` + // return 문 패턴
                    `response.*?${code}|` + // response 관련 패턴
                    `code\\s*[\\s:=]*\\s*(?:${code}|[a-zA-Z_$][a-zA-Z0-9_$]*\\s*(?:===?|==|===)\\s*${code})`, // code = 400 패턴
                'i',
            );

            if (
                !conditionalPattern.test(handlerWithoutComments) &&
                !statusSetPattern.test(handlerWithoutComments) &&
                !errorHandlerPattern.test(handlerWithoutComments)
            ) {
                const fileInfo = sourceInfo
                    ? `${sourceInfo.filePath}${sourceInfo.lineNumber ? ` (line: ${sourceInfo.lineNumber})` : ''}`
                    : 'Unknown location';

                const message = `Response status code ${code} is defined but not implemented in handler`;
                log.Warn(message, {
                    code,
                    location: fileInfo,
                    handlerSource: handlerSource.substring(0, 200) + '...', // 더 짧게 줄임
                });
                missingImplementations.push(`${code} (${message} in ${fileInfo})`);
            }
        }

        return missingImplementations;
    }

    /**
     * 핸들러 래퍼 - 검증과 응답을 자동으로 처리 (Dependency Injection 지원)
     */
    static createHandler(
        config: HandlerConfig,
        handler: (
            req: ValidatedRequest,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => Promise<any> | any,
    ) {
        // 표준 Express 미들웨어 배열. Express 라우터에 그대로 spread 된다.
        const middlewares: ExpressRequestHandler[] = [];

        // 핸들러의 소스 코드를 얻어서 정적 분석 수행
        if (config.response && process.env.NODE_ENV !== 'production') {
            try {
                const handlerSource = handler.toString();

                const missingImplementations = this.validateHandlerImplementation(
                    config.response,
                    handlerSource,
                    config.sourceInfo,
                );

                // STRICT_STATUS_CODE_CHECK=true 환경변수가 설정되어 있으면 누락된 구현이 있을 경우 오류를 발생시킵니다.
                if (
                    missingImplementations.length > 0 &&
                    process.env.STRICT_STATUS_CODE_CHECK === 'true'
                ) {
                    const errorMessage = `The following status codes are defined but not implemented: ${missingImplementations.join(', ')}`;
                    log.Error(errorMessage);

                    // 자동 테스트 위해 첫 번째 미들웨어로 오류를 반환하는 함수 추가
                    middlewares.push((req: Request, res: Response) => {
                        // 메시지에 소스 파일 경로가 들어 있다.
                        this.sendError(
                            res,
                            500,
                            ErrorHandler.isSanitizing()
                                ? GENERIC_SERVER_ERROR
                                : `API Implementation Error: ${errorMessage}`,
                        );
                    });
                    return middlewares;
                }
            } catch (error) {
                log.Error('Failed to analyze handler implementation', { error });
            }
        }

        // 요청 검증 미들웨어 추가
        // (ValidatedRequest 는 Request 를 확장하지만 strictFunctionTypes 하에서는
        //  더 좁은 req 파라미터가 RequestHandler 에 직접 대입되지 않으므로, 런타임
        //  동작은 그대로 둔 채 Express 미들웨어 타입으로만 명시적으로 맞춘다.)
        if (config.request) {
            middlewares.push(this.validateRequest(config.request) as ExpressRequestHandler);
        } // Dependency injection을 지원하는 실제 핸들러
        // req 파라미터는 Express RequestHandler 와 정확히 일치하도록 Request 로 받고,
        // validatedData 가 보장되는 핸들러 컨텍스트에서만 ValidatedRequest 로 좁힌다.
        middlewares.push(async (req: Request, res: Response, _next: NextFunction) => {
            const vreq = req as ValidatedRequest;
            const direct = config.serialize
                ? serializeDirectJson(req, res, config.serialize, (error) =>
                      this.sendHandlerFailure(req, res, error),
                  )
                : undefined;
            try {
                // Dependency injector에서 모든 injectable 모듈 가져오기
                const injected = DependencyInjector.getInstance().getInjectedModules();

                const result = await handler(vreq, res, injected, repositoryManager, prismaManager);

                // 핸들러가 res.json() 으로 직접 답했고 비동기 serializer 가 아직 도는 중이면 그것을 기다린다.
                const sending = direct?.pending();
                if (sending) {
                    await sending;
                    return;
                }

                // 이미 응답이 전송되었으면 리턴
                if (res.headersSent) {
                    return;
                }

                // 결과가 있으면 성공 응답 전송
                if (result !== undefined) {
                    const statusCode = res.statusCode || 200;
                    const responseSchema = config.response?.[statusCode];
                    // serialize 는 responseConfig 검증/필터(sendSuccess)보다 먼저 변형한다.
                    const out = config.serialize
                        ? await applyResponseSerializer(result, config.serialize, vreq)
                        : result;
                    direct?.restore();
                    this.sendSuccess(res, out, statusCode, responseSchema, config.response);
                } else if (BODILESS_STATUSES.has(res.statusCode)) {
                    // 그 밖의 상태에서 undefined 는 "아직 답하는 중"(res.sendFile, stream.pipe(res), 콜백)일
                    // 수 있어 여기서 끝내지 않는다.
                    res.end();
                }
            } catch (error) {
                this.sendHandlerFailure(req, res, error);
            }
        });

        return middlewares;
    }

    /** 핸들러가 던진 오류를 기록하고 응답으로 옮긴다. */
    private static sendHandlerFailure(req: Request, res: Response, error: unknown): void {
        const prismaInfo = ErrorFormatter.prismaClientError(error);

        // 로그는 분기 *안에서* 찍는다 — 분기보다 먼저 무조건 log.Error 를 부르면
        // `HttpRejection`(400/404/409 같은 의도된 거절)까지 스택 트레이스와 함께
        // "핸들러 실패"로 기록된다. 비즈니스 거절은 인프라 실패가 아니고, 거절을
        // `throw` 로 내는 라우트가 늘수록 그 소음이 에러율의 신호를 덮는다.
        // `sendError` 자신은 로그를 찍지 않으므로 거절이 두 번 기록될 걱정은 없다.
        if (error instanceof HttpRejection) {
            // 이미 상태 코드로 응답에 남고 요청 로그가 잡아준다 — Debug 로 낮춘다.
            log.Debug('Handler rejected', {
                path: redactUrlSecrets(req.originalUrl ?? ''),
                method: req.method,
                status: error.status,
                code: error.code,
                message: error.message,
            });
        } else if (prismaInfo) {
            log.Warn('Handler failed on a client-side database error', {
                path: redactUrlSecrets(req.originalUrl ?? ''),
                method: req.method,
                status: prismaInfo.status,
                code: prismaInfo.code,
            });
        } else {
            // 일반 예외: 버그·인프라 실패다. 스택과 함께 Error 레벨로 남긴다.
            log.Error('Handler error', {
                path: redactUrlSecrets(req.originalUrl ?? ''),
                method: req.method,
                error: error instanceof Error ? error.message : 'Unknown error',
                stack: error instanceof Error ? error.stack : undefined,
            });
        }

        if (!res.headersSent) {
            // HttpRejection 은 라우트가 사용자에게 보여주려고 지은, 이미 안전한
            // 메시지다 — 아래 프로덕션 새니타이즈를 거치지 않고 그대로 내보낸다.
            if (error instanceof HttpRejection) {
                this.sendRejection(res, error);
                return;
            }

            // 일반 예외: development 가 아니면 메시지를 감춘다(내부 문구/스택 유출 방지).
            // 실패 시 닫힘 — staging/미설정 NODE_ENV 도 가린다(ErrorHandler.isSanitizing).
            const message =
                !ErrorHandler.isSanitizing() && error instanceof Error
                    ? error.message
                    : 'Internal server error';
            if (prismaInfo) {
                this.sendError(
                    res,
                    prismaInfo.status,
                    ErrorHandler.isSanitizing() ? prismaInfo.code : message,
                    prismaInfo.code,
                );
                return;
            }
            this.sendError(res, 500, message);
        }
    }

    /**
     * 간단한 핸들러 생성 (요청 검증만)
     */
    static withValidation(
        requestConfig: RequestConfig,
        handler: (
            req: ValidatedRequest,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => void,
    ) {
        return this.createHandler({ request: requestConfig }, handler);
    }

    /**
     * 완전한 핸들러 생성 (요청 검증 + 응답 필터링)
     */
    static withFullValidation(
        requestConfig: RequestConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => Promise<any> | any,
    ) {
        return this.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
            },
            handler,
        );
    }
}

/**
 * 편의 함수들 (클래스에 바인딩하여 this 컨텍스트 유지)
 */
export const createValidatedHandler = RequestHandler.createHandler.bind(RequestHandler);
export const withValidation = RequestHandler.withValidation.bind(RequestHandler);
export const withFullValidation = RequestHandler.withFullValidation.bind(RequestHandler);
export const sendSuccess = RequestHandler.sendSuccess.bind(RequestHandler);
export const sendError = RequestHandler.sendError.bind(RequestHandler);
