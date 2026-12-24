import { Request } from 'express';

import { log } from '@ext/winston';
import { ERROR_CODES } from '@lib/http/errors/errorCodes';
import { JSON_API_VERSION } from '@lib/crud/jsonApiConstants';
import { isUuid, parseBigInt } from '@lib/crud/primaryKeyParsers';
import { CrudClientError } from '@lib/crud/crudClientError';
import { DEFAULT_PRIMARY_KEY, DEFAULT_PAGE_SIZE } from '@lib/crud/crudConstants';
import { getImplementationString } from '@lib/config/packageInfo';
import type { FieldTypeInfo } from '@lib/data/database/fieldTypeMap';
import type { CrudModelGraph } from '@lib/crud/crudModelGraph';

/**
 * CRUD 쿼리 파싱 및 필터링을 위한 헬퍼 유틸리티
 */

// JSON:API meta.implementation 문자열 — 단일 출처(@lib/config/packageInfo)에서 파생.
const IMPLEMENTATION = getImplementationString();

export interface CrudQueryParams {
    include?: string[] | undefined;
    select?: string[] | undefined; // 필드 선택 파라미터 추가
    fields?: Record<string, string[]> | undefined; // JSON:API Sparse Fieldsets
    sort?: SortParam[] | undefined;
    page?: PageParam | undefined;
    filter?: Record<string, any> | undefined;
}

/**
 * JSON:API Atomic Operations 인터페이스
 */
export interface JsonApiAtomicOperation {
    op: 'add' | 'update' | 'remove';
    data?: JsonApiResource;
    ref?: {
        type: string;
        id: string;
        relationship?: string;
    };
}

export interface JsonApiAtomicOperationsDocument {
    'atomic:operations': JsonApiAtomicOperation[];
    jsonapi?: JsonApiObject;
}

export interface JsonApiAtomicResultsDocument {
    'atomic:results': { data?: JsonApiResource }[];
    jsonapi?: JsonApiObject;
    meta?: Record<string, any>;
}

/**
 * JSON:API 객체 (확장)
 */
export interface JsonApiObject {
    version?: string;
    ext?: string[]; // Applied extensions URIs
    profile?: string[]; // Applied profiles URIs
    meta?: {
        implementedFeatures?: string[];
        supportedExtensions?: string[];
        supportedProfiles?: string[];
        implementation?: string;
        [key: string]: any;
    };
}

/**
 * JSON:API 관계 데이터 - 리소스 식별자 또는 완전한 리소스 객체
 * 새로운 리소스 생성 시에는 attributes를 포함한 완전한 리소스 객체 사용
 */
export type JsonApiRelationshipData = JsonApiResourceIdentifier | JsonApiResource;

/**
 * JSON:API 관계 객체 인터페이스
 */
export interface JsonApiRelationship {
    data?: JsonApiRelationshipData | JsonApiRelationshipData[] | null;
    links?: JsonApiRelationshipLinks;
    meta?: Record<string, any>;
}

/**
 * JSON:API 리소스 객체
 */
export interface JsonApiResource {
    type: string;
    id?: string;
    lid?: string; // Local ID for client-generated resources
    attributes?: Record<string, any>;
    relationships?: Record<string, JsonApiRelationship>;
    links?: JsonApiLinks;
    meta?: Record<string, any>;
}

/**
 * JSON:API 리소스 식별자 객체 (확장)
 */
export interface JsonApiResourceIdentifier {
    type: string;
    id?: string;
    lid?: string; // Local ID for client-generated resources
    meta?: Record<string, any>; // Non-standard meta-information
}

/**
 * JSON:API 링크 객체 인터페이스
 */
export interface JsonApiLinks {
    self?: string;
    related?: string;
    first?: string;
    last?: string;
    prev?: string;
    next?: string;
}

/**
 * JSON:API 관계 링크 객체 인터페이스
 */
export interface JsonApiRelationshipLinks {
    self?: string;
    related?: string;
}

/**
 * JSON:API 응답 인터페이스
 */
export interface JsonApiResponse {
    data: JsonApiResource | JsonApiResource[] | null;
    included?: JsonApiResource[];
    links?: JsonApiLinks;
    meta?: Record<string, any>;
    jsonapi?: JsonApiObject;
}

/**
 * JSON:API 에러 객체 인터페이스
 */
export interface JsonApiError {
    id?: string;
    links?: {
        about?: string;
        type?: string;
    };
    status?: string;
    code?: string;
    title?: string;
    detail?: string;
    source?: {
        pointer?: string;
        parameter?: string;
        header?: string;
    };
    meta?: Record<string, any>;
}

/**
 * 에러 정보 보안 처리 옵션
 */
export interface ErrorSecurityOptions {
    isDevelopment?: boolean;
    sanitizeDetails?: boolean;
    includeStackTrace?: boolean;
    maxDetailLength?: number;
}

/**
 * JSON:API 에러 응답 인터페이스
 */
export interface JsonApiErrorResponse {
    errors: JsonApiError[];
    jsonapi?: JsonApiObject;
    meta?: Record<string, any>;
    links?: JsonApiLinks;
}

export interface SortParam {
    field: string;
    direction: 'asc' | 'desc';
}

export interface PageParam {
    number?: number;
    size?: number;
    offset?: number;
    limit?: number;
    cursor?: string;
}

export interface FilterCondition {
    field: string;
    operator: FilterOperator;
    value: any;
}

export type FilterOperator =
    | 'eq'
    | 'ne'
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'between'
    | 'like'
    | 'ilike'
    | 'start'
    | 'end'
    | 'contains'
    | 'in'
    | 'not_in'
    | 'null'
    | 'not_null'
    | 'present'
    | 'blank'
    | 'regex'
    | 'exists'
    | 'size'
    | 'all'
    | 'elemMatch';

/** 점 경로가 가리키는 필드의 타입. 스키마에 없으면 undefined. */
export type FieldResolver = (path: string) => FieldTypeInfo | undefined;

/** 관계를 따라 닿는 모델의 행에 언제나 붙일 조건 (소프트 삭제 · scope). 없으면 undefined. */
export type RelationGuard = (modelName: string, isList: boolean) => Record<string, any> | undefined;

/** 배열을 값으로 받는 필터 연산자. 나머지 연산자에 배열이 오면 거부한다. */
const LIST_VALUE_OPERATORS: ReadonlySet<string> = new Set([
    'in',
    'not_in',
    'between',
    'all',
    'elemMatch',
]);

const TRUE_WORDS: ReadonlySet<string> = new Set(['true', '1']);
const FALSE_WORDS: ReadonlySet<string> = new Set(['false', '0']);

function isPlainValue(value: unknown): boolean {
    return ['string', 'number', 'boolean', 'bigint'].includes(typeof value);
}

/**
 * 쿼리 파라미터를 파싱하여 CRUD 파라미터로 변환
 */
export class CrudQueryParser {
    /**
     * Express 요청 객체에서 CRUD 쿼리 파라미터를 파싱.
     * 값이 필드 타입에 맞지 않거나 모양이 잘못되면 400 으로 거부한다.
     *
     * @param resolveField 스키마의 필드 타입. 주어지면 필터 값을 이 타입으로만 변환하고,
     *                     연산자 접미사와 이름이 겹치는 필드(`checked_in`)도 구별한다.
     */
    static parseQuery(
        req: Request,
        modelName?: string,
        schemaAnalyzer?: any,
        resolveField?: FieldResolver,
    ): CrudQueryParams {
        const query = req.query;

        return {
            include: this.parseInclude(this.textParam(query, 'include')),
            select: this.parseSelect(this.textParam(query, 'select')),
            fields: this.parseFields(query),
            sort: this.parseSort(this.textParam(query, 'sort')),
            page: this.parsePage(query),
            filter: this.parseFilter(query, modelName, schemaAnalyzer, resolveField),
        };
    }

    /** 쉼표 목록 파라미터. 반복해서 보내면(`?include=a&include=b`) 이어 붙인다. */
    private static textParam(query: any, name: string): string | undefined {
        const value = query[name];
        if (value === undefined || typeof value === 'string') return value;
        if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
            return value.join(',');
        }
        throw this.invalidParamError(name);
    }

    private static invalidParamError(
        name: string,
        code: string = ERROR_CODES.INVALID_QUERY_PARAMS,
    ) {
        return new CrudClientError(`Invalid value for query parameter "${name}"`, 400, code, {
            parameter: name,
        });
    }

    /**
     * include 파라미터 파싱
     * ?include=author,comments.author
     */
    private static parseInclude(include?: string): string[] | undefined {
        if (!include) return undefined;
        return include
            .split(',')
            .map((item) => item.trim())
            .filter((item) => item.length > 0); // 빈 문자열 제거
    }

    /**
     * include 정책 검증 (개수/깊이/화이트리스트)
     *
     * 정책 위반 시 code/statusCode 가 부착된 Error 를 throw 한다.
     * 핸들러 측 try/catch 에서 parseError 와 동일한 흐름으로 처리할 수 있다.
     */
    static validateIncludes(
        includes: string[] | undefined,
        policy?: { maxDepth?: number; maxCount?: number; allowed?: string[] },
    ): void {
        if (!includes || includes.length === 0 || !policy) return;

        const { maxDepth, maxCount, allowed } = policy;

        if (maxCount !== undefined && includes.length > maxCount) {
            throw new CrudClientError(
                `Too many include parameters: ${includes.length} (maximum: ${maxCount})`,
                400,
                ERROR_CODES.INCLUDE_LIMIT_EXCEEDED,
            );
        }

        for (const path of includes) {
            if (maxDepth !== undefined) {
                const depth = path.split('.').length;
                if (depth > maxDepth) {
                    throw new CrudClientError(
                        `Include depth exceeded for "${path}": ${depth} (maximum: ${maxDepth})`,
                        400,
                        ERROR_CODES.INCLUDE_DEPTH_EXCEEDED,
                    );
                }
            }

            if (allowed !== undefined && !this.isIncludePathAllowed(path, allowed)) {
                throw new CrudClientError(
                    `Include path not allowed: "${path}"`,
                    400,
                    ERROR_CODES.INCLUDE_NOT_ALLOWED,
                );
            }
        }
    }

    /**
     * 화이트리스트 매칭: 정확 일치 또는 더 깊은 허용 경로의 prefix 인 경우 허용.
     * 예: allowed = ['comments.author'] 이면 'comments' 도 허용된다 (얕은 부분 경로).
     */
    static isIncludePathAllowed(path: string, allowed: string[]): boolean {
        return allowed.some(
            (allowedPath) => allowedPath === path || allowedPath.startsWith(path + '.'),
        );
    }

    /**
     * 클라이언트 include 와 서버 강제 defaultIncludes 를 병합 (중복 제거).
     * defaultIncludes 는 신뢰된 서버 설정이라 정책 검증을 거치지 않는다.
     */
    static mergeDefaultIncludes(
        clientIncludes: string[] | undefined,
        defaults: string[] | undefined,
    ): string[] | undefined {
        if (!defaults || defaults.length === 0) return clientIncludes;
        if (!clientIncludes || clientIncludes.length === 0) return [...defaults];
        return Array.from(new Set([...clientIncludes, ...defaults]));
    }

    /**
     * select 파라미터 파싱
     * ?select=id,name,author.name,author.email
     */
    private static parseSelect(select?: string): string[] | undefined {
        if (!select) return undefined;
        return select
            .split(',')
            .map((item) => item.trim())
            .filter((item) => item.length > 0); // 빈 문자열 제거
    }

    /**
     * JSON:API Sparse Fieldsets 파라미터 파싱
     * ?fields[users]=name,email&fields[posts]=title,content
     */
    private static parseFields(query: any): Record<string, string[]> | undefined {
        const fields: Record<string, string[]> = {};
        const add = (type: string, value: unknown) => {
            const items = Array.isArray(value) ? value : [value];
            if (!items.every((item) => typeof item === 'string')) {
                throw this.invalidParamError(`fields[${type}]`);
            }
            // 빈 값(`fields[posts]=`)은 "필드 없음" 이다 (JSON:API Sparse Fieldsets).
            fields[type] = items
                .join(',')
                .split(',')
                .map((field) => field.trim())
                .filter((field) => field.length > 0);
        };

        if (query.fields !== undefined) {
            if (typeof query.fields !== 'object' || Array.isArray(query.fields)) {
                throw this.invalidParamError('fields');
            }
            Object.entries(query.fields).forEach(([type, value]) => add(type, value));
        }
        Object.keys(query).forEach((key) => {
            const type = key.match(/^fields\[([^\]]+)\]$/)?.[1];
            if (type !== undefined) add(type, query[key]);
        });

        return Object.keys(fields).length > 0 ? fields : undefined;
    }

    /**
     * sort 파라미터 파싱
     * ?sort=age,-created_at
     */
    private static parseSort(sort?: string): SortParam[] | undefined {
        if (!sort) return undefined;

        return sort
            .split(',')
            .map((item) => item.trim())
            .filter((item) => item.length > 0) // 빈 문자열 제거
            .map((item) => {
                if (item.startsWith('-')) {
                    return { field: item.slice(1), direction: 'desc' as const };
                }
                return { field: item, direction: 'asc' as const };
            });
    }

    /**
     * page 파라미터 파싱
     * ?page[number]=3&page[size]=10
     * ?page[offset]=20&page[limit]=10
     * 또는 중첩 객체 형태: { page: { offset: "0", limit: "10" } }
     */
    private static parsePage(query: any): PageParam | undefined {
        const page: any = {};
        const assign = (key: string, value: unknown) => {
            const name = `page[${key}]`;
            if (typeof value !== 'string' && typeof value !== 'number') {
                throw this.invalidParamError(name, ERROR_CODES.INVALID_PAGINATION_PARAMS);
            }
            if (key === 'cursor') {
                page.cursor = String(value);
                return;
            }
            // parseInt 는 '1abc' 를 1 로 읽는다 — 전체가 정수일 때만 받는다.
            if (!/^-?\d+$/.test(String(value))) {
                throw this.invalidParamError(name, ERROR_CODES.INVALID_PAGINATION_PARAMS);
            }
            page[key] = Number(value);
        };

        // `page[key]=v` 는 쿼리 파서에 따라 중첩 객체나 평면 키로 들어온다.
        if (query.page !== undefined) {
            if (typeof query.page !== 'object' || Array.isArray(query.page)) {
                throw this.invalidParamError('page', ERROR_CODES.INVALID_PAGINATION_PARAMS);
            }
            Object.entries(query.page).forEach(([key, value]) => assign(key, value));
        }
        Object.keys(query).forEach((key) => {
            const pageKey = key.match(/^page\[([^\]]+)\]$/)?.[1];
            if (pageKey !== undefined) assign(pageKey, query[key]);
        });

        // 페이지네이션 파라미터가 명시적으로 제공되었는지 확인
        const hasPageParams = Object.keys(page).length > 0;

        // 페이지네이션 파라미터가 하나도 제공되지 않은 경우 undefined 반환
        if (!hasPageParams) {
            return undefined;
        }

        // 방식을 섞은 요청은 여기서 고르지 않고 그대로 넘긴다 (assertPagination 이 400 으로 거부).

        // number 방식: number만 있고 size가 없는 경우에만 기본 size 설정
        if (page.number !== undefined && page.size === undefined) {
            page.size = DEFAULT_PAGE_SIZE;
        }

        // offset 방식: offset만 있고 limit이 없는 경우에만 기본 limit 설정
        if (page.offset !== undefined && page.limit === undefined) {
            page.limit = DEFAULT_PAGE_SIZE;
        }

        return page;
    }

    /**
     * filter 파라미터 파싱
     * ?filter[name_eq]=John&filter[age_gt]=18
     * 또는 중첩 객체 형태: { filter: { name_eq: "John", age_gt: 18 } }
     * OR 조건 지원: ?filter[or][0][name_eq]=John&filter[or][0][age_gt]=18&filter[or][1][name_eq]=Jane
     * UUID 검증 실패 시 호출부(parseFilterExpression)가 400 으로 거부함
     */
    private static parseFilter(
        query: any,
        modelName?: string,
        schemaAnalyzer?: any,
        resolveField?: FieldResolver,
    ): Record<string, any> | undefined {
        const filters: Record<string, any> = {};
        // 인덱스는 묶음을 구별하는 이름일 뿐이다. 배열 위치로 쓰면 `filter[or][999999999]` 하나로
        // 길이 10억의 배열을 훑게 된다.
        const orGroups = new Map<string, Record<string, any>>();

        const add = (target: Record<string, any>, expression: string, value: unknown) => {
            const parsed = this.parseFilterExpression(
                expression,
                value,
                modelName,
                schemaAnalyzer,
                resolveField,
            );
            target[parsed.field] = { ...target[parsed.field], [parsed.operator]: parsed.value };
        };
        const addOr = (index: string, expression: string, value: unknown) => {
            const group = orGroups.get(index) ?? {};
            orGroups.set(index, group);
            add(group, expression, value);
        };

        // 1. 중첩 객체 형태: { filter: { name_eq: "John", or: { 0: { ... } } } }
        if (query.filter !== undefined) {
            if (typeof query.filter !== 'object' || Array.isArray(query.filter)) {
                throw this.invalidParamError('filter', ERROR_CODES.INVALID_FILTER);
            }
            Object.entries(query.filter).forEach(([expression, value]) => {
                if (expression.toLowerCase() !== 'or' || typeof value !== 'object' || !value) {
                    add(filters, expression, value);
                    return;
                }
                Object.entries(value).forEach(([index, group]) => {
                    if (typeof group !== 'object' || group === null || Array.isArray(group)) {
                        throw this.invalidParamError('filter[or]', ERROR_CODES.INVALID_FILTER);
                    }
                    Object.entries(group).forEach(([key, item]) => addOr(index, key, item));
                });
            });
        }

        // 2. 평면 키 형태: "filter[name_eq]", "filter[or][0][name_eq]"
        Object.keys(query).forEach((key) => {
            const or = key.match(/^filter\[or\]\[(\d+)\]\[(.+)\]$/i);
            if (or && or[1] !== undefined && or[2] !== undefined) {
                addOr(or[1], or[2], query[key]);
                return;
            }
            const expression = key.match(/^filter\[(.+)\]$/)?.[1];
            if (expression !== undefined) add(filters, expression, query[key]);
        });

        if (orGroups.size > 0) filters._or = [...orGroups.values()];

        return Object.keys(filters).length > 0 ? filters : undefined;
    }

    /**
     * 필터 값 검증 실패 시 던지는 구조화된 400 에러를 생성한다.
     *
     * NOTE(P0-2): 과거에는 검증 실패(잘못된 UUID / 빈 in 목록 / between 값 개수 오류)를
     * null 로 반환하여 해당 필터를 "조용히 무시" 했고, 그 결과 잘못된 필터 요청이
     * 200 + (필터가 빠진) 더 넓은 데이터로 응답되어 authz 인접 필터에서 데이터가
     * 노출될 수 있었다. 이제는 400 으로 명확히 거부한다.
     * (index 핸들러의 parseQuery try/catch 가 statusCode 를 그대로 사용한다.)
     */
    private static invalidFilterError(field: string, operator: string): Error {
        return new CrudClientError(
            `Invalid filter value for field "${field}" (operator "${operator}"): value failed validation`,
            400,
            ERROR_CODES.INVALID_FILTER,
        );
    }

    /**
     * 필터 표현식 파싱 (field_operator 형태)
     * 관계 필터링도 지원: author.name_like, tags.name_in 등
     * 값 검증 실패 시 400 에러를 던진다 (P0-2 — 조용한 드롭 금지).
     */
    private static parseFilterExpression(
        expression: string,
        value: any,
        modelName?: string,
        schemaAnalyzer?: any,
        resolveField?: FieldResolver,
    ) {
        const operators = [
            'not_null',
            'not_in',
            'between',
            'present',
            'blank',
            'elemMatch',
            'ilike',
            'like',
            'start',
            'end',
            'contains',
            'regex',
            'exists',
            'size',
            'all',
            'gte',
            'lte',
            'gt',
            'lt',
            'ne',
            'eq',
            'in',
            'null',
        ];

        // 스키마를 알면 필드 이름을 먼저 본다: `checked_in` 은 `checked` 의 in 이 아닐 수 있다.
        const matches = operators.filter((op) => expression.endsWith('_' + op));
        const fieldOf = (op: string) => expression.slice(0, -(op.length + 1));
        const explicit = resolveField?.(expression)
            ? undefined
            : (matches.find((op) => resolveField?.(fieldOf(op))) ?? matches[0]);

        const field = explicit === undefined ? expression : fieldOf(explicit);
        const operator = (explicit ?? this.autoDetectOperator(value)) as FilterOperator;

        // 값은 값이어야 한다. 객체를 그대로 넘기면 Prisma 연산자로 해석된다.
        const wellFormed = Array.isArray(value)
            ? LIST_VALUE_OPERATORS.has(operator) && value.every(isPlainValue)
            : isPlainValue(value);
        if (!wellFormed) throw this.invalidFilterError(field, operator);

        const parsedValue = this.parseFilterValue(
            operator,
            value,
            field,
            modelName,
            schemaAnalyzer,
            explicit !== undefined, // 명시적 연산자 (예: _like) — % 규칙을 적용한다
            resolveField,
        );

        // 값 검증 실패(빈 배열 / 타입 불일치 / between 개수 오류 / 미이스케이프 %)는 400 으로 거부
        if (parsedValue === null) throw this.invalidFilterError(field, operator);

        return { field, operator, value: parsedValue };
    }

    /**
     * 값의 패턴을 보고 연산자를 자동 감지
     */
    private static autoDetectOperator(value: any): FilterOperator {
        if (typeof value === 'string') {
            // %로 시작하고 끝나는 경우: LIKE 패턴
            if (value.startsWith('%') && value.endsWith('%')) {
                return 'like';
            }
            // %로 시작하는 경우: ENDS WITH 패턴
            if (value.startsWith('%')) {
                return 'end';
            }
            // %로 끝나는 경우: STARTS WITH 패턴
            if (value.endsWith('%')) {
                return 'start';
            }
            // 쉼표로 구분된 값들: IN 패턴
            if (value.includes(',')) {
                return 'in';
            }
        }

        // 기본값: 정확한 일치
        return 'eq';
    }

    /**
     * 필터 값을 올바른 타입으로 변환
     * null 반환은 호출부에서 400(INVALID_FILTER) throw 로 변환됨
     */
    private static parseFilterValue(
        operator: FilterOperator,
        value: any,
        fieldName?: string,
        modelName?: string,
        schemaAnalyzer?: any,
        isExplicit: boolean = false,
        resolveField?: FieldResolver,
    ): any {
        const convert = (item: any) => {
            const field = fieldName === undefined ? undefined : resolveField?.(fieldName);
            if (resolveField) return field ? this.convertByField(item, field) : item;
            return this.smartTypeConversion(item, fieldName, modelName, schemaAnalyzer);
        };
        // 하나라도 변환할 수 없으면 전체를 거부한다 — 조용히 빼면 다른 질문의 답을 주게 된다.
        const convertList = (): any[] | null => {
            const items = Array.isArray(value) ? value : String(value).split(',');
            const converted = items
                .map((item) => (typeof item === 'string' ? item.trim() : item))
                .filter((item) => item !== '')
                .map(convert);
            return converted.length > 0 && !converted.includes(null) ? converted : null;
        };

        switch (operator) {
            case 'in':
            case 'not_in':
                return convertList();

            case 'between': {
                const range = convertList();
                return range?.length === 2 ? range : null;
            }

            case 'null':
            case 'not_null':
            case 'present':
            case 'blank':
            case 'exists': {
                // exists 는 present 의 별칭. 참/거짓이 아닌 값은 거부한다(과거에는 거짓으로 읽었다).
                const word = String(value).toLowerCase();
                if (TRUE_WORDS.has(word)) return true;
                return FALSE_WORDS.has(word) ? false : null;
            }

            case 'like':
            case 'ilike':
                // like/ilike 는 SQL LIKE 가 아니라 리터럴 substring(Prisma contains) 매칭이다.
                // % 처리를 여기(parse 레이어)에서 끝낸다 (빌드 레이어는 더 이상 % 를 만지지 않음).
                return this.normalizeLikeValue(value, isExplicit);

            case 'start':
            case 'end':
            case 'contains':
                return String(value);

            case 'all':
            case 'elemMatch': {
                const items = convertList();
                // elemMatch: 단일 토큰이면 스칼라(has), 여러 개면 배열(hasSome). all: 항상 배열(hasEvery).
                return operator === 'elemMatch' && items?.length === 1 ? items[0] : items;
            }

            case 'size': {
                // size 는 0(빈 배열, isEmpty)만 지원한다.
                // N>0 / 비정수는 Prisma where 로 표현할 수 없으므로 400 으로 거부한다.
                const n = Number(value);
                return Number.isInteger(n) && n === 0 ? 0 : null;
            }

            case 'regex':
                // Prisma SQL 커넥터에는 regex where 연산자가 없다 → 400 으로 거부한다.
                return null;

            default:
                return convert(value);
        }
    }

    /**
     * 스키마의 필드 타입으로 값을 변환한다. 맞지 않으면 null (호출부에서 400).
     * 개발과 운영이 같은 규칙을 쓰도록, 값의 모양으로는 추측하지 않는다.
     */
    private static convertByField(value: any, field: FieldTypeInfo): any {
        const text = String(value);
        if (field.nativeType === 'Uuid') return isUuid(text) ? text : null;
        if (field.kind === 'enum') return text;
        switch (field.type) {
            case 'Int':
                return /^-?\d+$/.test(text) && Number.isSafeInteger(Number(text))
                    ? Number(text)
                    : null;
            case 'BigInt':
                try {
                    return parseBigInt(text);
                } catch {
                    return null;
                }
            case 'Float':
                return text.trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : null;
            case 'Decimal':
                // number 로 바꾸면 자릿수를 잃는다. Prisma 는 십진 문자열을 받는다.
                return /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) ? text : null;
            case 'Boolean': {
                const word = text.toLowerCase();
                return word === 'true' ? true : word === 'false' ? false : null;
            }
            case 'DateTime': {
                const date: unknown = this.convertToDate(text);
                return date instanceof Date && !isNaN(date.getTime()) ? date : null;
            }
            case 'Json':
                try {
                    return JSON.parse(text);
                } catch {
                    return text;
                }
            case 'Bytes':
                return null;
            default:
                return text;
        }
    }

    /**
     * like/ilike 값의 % 처리.
     * - 명시적 _like/_ilike(isExplicit): 이스케이프되지 않은 % 는 거부(null → 400),
     *   \% 는 리터럴 % 로 복원한다. Prisma 에는 raw LIKE 가 없고 contains 는 이미
     *   substring 매칭이므로 와일드카드 % 를 조용히 무시하지 않는다.
     * - 자동감지 like 단축형(%foo%): % 는 연산자 선택 신호이므로 제거해 'foo' 로 만든다
     *   (기존 동작 유지, 하위 호환).
     * @returns 정규화된 문자열, 또는 거부 시 null(호출부에서 400 으로 변환)
     */
    private static normalizeLikeValue(value: any, isExplicit: boolean): string | null {
        const str = String(value);
        if (!isExplicit) {
            return str.replace(/%/g, '');
        }
        // \% 를 제거한 뒤에도 % 가 남으면 이스케이프되지 않은 % 가 있는 것 → 거부
        if (str.replace(/\\%/g, '').includes('%')) {
            return null;
        }
        // \% → 리터럴 %
        return str.replace(/\\%/g, '%');
    }

    /**
     * 스마트 타입 변환: 스키마 정보를 기반으로 적절한 타입으로 변환
     */
    private static smartTypeConversion(
        value: any,
        fieldName?: string,
        modelName?: string,
        schemaAnalyzer?: any,
    ): any {
        if (value === null || value === undefined) return value;
        if (typeof value !== 'string') return value;

        // 스키마 정보가 있는 경우 정확한 타입 변환
        if (fieldName && modelName && schemaAnalyzer) {
            const fieldTypeInfo = this.getFieldTypeFromSchema(fieldName, modelName, schemaAnalyzer);
            if (fieldTypeInfo) {
                return this.convertValueByType(value, fieldTypeInfo);
            }
        }

        // 스키마 정보가 없는 경우 기존 휴리스틱 방법 사용
        return this.fallbackTypeConversion(value);
    }

    /**
     * 스키마에서 필드 타입 정보 가져오기
     * @returns { type: 'String', nativeType: 'Uuid' } 형태로 반환
     */
    private static getFieldTypeFromSchema(
        fieldName: string,
        modelName: string,
        schemaAnalyzer: any,
    ): { type: string; nativeType?: string | undefined } | null {
        try {
            const model = schemaAnalyzer.getModel(modelName);
            if (!model) return null;

            // 중첩된 필드 처리 (author.name 등)
            if (fieldName.includes('.')) {
                // 관계 필드는 현재 구현에서는 문자열로 처리
                return { type: 'String' };
            }

            const field = model.fields.find((f: any) => f.name === fieldName);
            if (!field) return null;

            // nativeType이 객체인 경우 name 속성 추출
            let nativeTypeName: string | undefined;
            if (field.nativeType) {
                if (typeof field.nativeType === 'string') {
                    nativeTypeName = field.nativeType;
                } else if (field.nativeType.name) {
                    nativeTypeName = field.nativeType.name;
                } else if (Array.isArray(field.nativeType) && field.nativeType.length > 0) {
                    nativeTypeName = field.nativeType[0];
                }
            }

            return {
                type: field.type,
                nativeType: nativeTypeName,
            };
        } catch (_error) {
            // 스키마 분석 실패 시 null 반환
            return null;
        }
    }

    /**
     * UUID 유효성 검증
     */
    private static isValidUUID(value: string): boolean {
        // UUID_REGEX 단일 출처(@lib/crud/primaryKeyParsers)로 위임 (lenient 규칙 공유).
        return isUuid(value);
    }

    /**
     * 필드 타입에 따른 값 변환
     * @returns 변환된 값 또는 null (UUID 검증 실패 시 null → 호출부에서 400 으로 거부)
     */
    private static convertValueByType(
        value: string,
        fieldTypeInfo: { type: string; nativeType?: string | undefined },
    ): any {
        const { type: fieldType, nativeType } = fieldTypeInfo;

        // UUID 타입인 경우 유효성 검증
        if (nativeType === 'Uuid' || fieldType === 'Uuid') {
            // UUID가 아닌 값이 들어온 경우 null 반환 (호출부에서 400 으로 거부됨)
            if (!this.isValidUUID(value)) {
                return null;
            }
            return value; // 유효한 UUID는 그대로 반환
        }

        switch (fieldType) {
            case 'String':
                return value; // 문자열은 그대로 유지

            case 'Int':
            case 'BigInt': {
                const intValue = parseInt(value, 10);
                return isNaN(intValue) ? value : intValue;
            }

            case 'Float':
            case 'Decimal': {
                const floatValue = parseFloat(value);
                return isNaN(floatValue) ? value : floatValue;
            }

            case 'Boolean':
                if (value.toLowerCase() === 'true') return true;
                if (value.toLowerCase() === 'false') return false;
                return value;

            case 'DateTime':
                return this.convertToDate(value);

            case 'Json':
                try {
                    return JSON.parse(value);
                } catch {
                    return value;
                }

            default:
                // 알 수 없는 타입이거나 enum 등은 문자열로 유지
                return value;
        }
    }

    /**
     * 스키마 정보가 없을 때 사용하는 fallback 타입 변환
     */
    private static fallbackTypeConversion(value: string): any {
        // 날짜 패턴 감지 및 변환
        if (this.isDatePattern(value)) {
            return this.convertToDate(value);
        }

        // boolean 패턴
        if (value.toLowerCase() === 'true') return true;
        if (value.toLowerCase() === 'false') return false;

        // 숫자 패턴 감지 (순수 숫자만)
        if (this.isPureNumber(value)) {
            return Number(value);
        }

        // 기본값: 문자열 그대로 반환
        return value;
    }

    /**
     * 날짜 패턴인지 확인
     */
    private static isDatePattern(value: string): boolean {
        // YYYYMMDD 형식 (8자리 숫자)
        if (/^\d{8}$/.test(value)) return true;

        // YYYY-MM-DD 형식
        if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return true;

        // ISO 8601 형식
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) return true;

        // MM/DD/YYYY 또는 DD/MM/YYYY 형식
        if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(value)) return true;

        return false;
    }

    /**
     * 문자열을 Date 객체로 변환
     */
    private static convertToDate(value: string): Date {
        // YYYYMMDD 형식 처리
        if (/^\d{8}$/.test(value)) {
            const year = parseInt(value.substring(0, 4), 10);
            const month = parseInt(value.substring(4, 6), 10) - 1; // JavaScript Date는 0-based month
            const day = parseInt(value.substring(6, 8), 10);
            return new Date(year, month, day);
        }

        // 다른 형식들은 Date 생성자가 처리
        const date = new Date(value);

        // 유효하지 않은 날짜인 경우 원본 문자열 반환
        if (isNaN(date.getTime())) {
            return value as any;
        }

        return date;
    }

    /**
     * 순수 숫자인지 확인 (ID나 코드가 아닌)
     */
    private static isPureNumber(value: string): boolean {
        // 빈 문자열이면 false
        if (!value.trim()) return false;

        // 숫자로 변환 가능하지만 특정 패턴은 제외
        if (!isNaN(Number(value))) {
            // 전화번호 패턴 (010으로 시작하는 11자리)
            if (/^010\d{8}$/.test(value)) return false;

            // 주민등록번호 앞자리 (6자리 숫자)
            if (/^\d{6}$/.test(value)) return false;

            // 8자리 날짜 형식 (YYYYMMDD)
            if (/^\d{8}$/.test(value)) return false;

            // 매우 긴 숫자 (ID로 추정)
            if (value.length > 10) return false;

            return true;
        }

        return false;
    }
}

/**
 * Prisma 쿼리 빌더
 */
export class PrismaQueryBuilder {
    /**
     * CRUD 파라미터를 Prisma findMany 옵션으로 변환
     */
    static buildFindManyOptions(
        params: CrudQueryParams,
        fieldTypeMap?: Map<string, { isList: boolean; kind: string; type: string }> | null,
        schema?: { graph: CrudModelGraph; modelName: string; guard?: RelationGuard },
    ) {
        const options: any = {};

        // Select 처리 (include보다 우선 처리)
        if (params.select) {
            options.select = this.buildSelectOptions(params.select);
        } else if (params.include) {
            // Select가 없을 때만 include 처리
            options.include = this.buildIncludeOptions(params.include);
        }

        // Sort 처리
        if (params.sort) {
            options.orderBy = this.buildOrderByOptions(params.sort);
        }

        // Pagination 처리
        if (params.page) {
            const pagination = this.buildPaginationOptions(params.page);
            Object.assign(options, pagination);
        }

        // Filter 처리
        if (params.filter) {
            options.where = schema?.graph.fields(schema.modelName)
                ? this.buildSchemaWhere(params.filter, schema.graph, schema.modelName, schema.guard)
                : this.buildWhereOptions(params.filter, fieldTypeMap);
        }

        return options;
    }

    /**
     * Include 옵션 빌드
     */
    static buildIncludeOptions(includes: string[]) {
        const includeObj: any = {};

        includes.forEach((path) => {
            const parts = path.split('.');
            let current = includeObj;

            parts.forEach((part, index) => {
                const isLeaf = index === parts.length - 1;
                if (!current[part]) {
                    current[part] = isLeaf ? true : { include: {} };
                } else if (!isLeaf && current[part] === true) {
                    // `comments,comments.author` — 앞에서 통째로 고른 관계를 더 깊게 연다.
                    current[part] = { include: {} };
                }
                if (!isLeaf) {
                    current = current[part].include;
                }
            });
        });

        return includeObj;
    }

    /**
     * Select 옵션 빌드 (관계 필드 지원)
     */
    static buildSelectOptions(selects: string[]): any {
        const selectObj: any = {};
        const relationFields: Record<string, string[]> = {};

        // 필드들을 일반 필드와 관계 필드로 분류
        selects.forEach((field) => {
            if (field.includes('.')) {
                // 관계 필드 (author.name, category.title)
                // split 은 항상 요소 하나 이상 — 기본값 '' 은 적용되지 않는 타입 좁히기용.
                const [relationField = '', ...nestedPath] = field.split('.');
                if (!relationFields[relationField]) {
                    relationFields[relationField] = [];
                }
                relationFields[relationField].push(nestedPath.join('.'));
            } else {
                // 일반 필드
                selectObj[field] = true;
            }
        });

        // 관계 필드 select 처리
        Object.entries(relationFields).forEach(([relationField, nestedFields]) => {
            selectObj[relationField] = {
                select: this.buildSelectOptions(nestedFields),
            };
        });

        return selectObj;
    }

    /**
     * OrderBy 옵션 빌드 (관계 필드 정렬 지원)
     */
    private static buildOrderByOptions(sorts: SortParam[]) {
        return sorts.map((sort) => {
            // JSON:API relationships 접두사 제거
            let cleanFieldPath = sort.field;
            if (cleanFieldPath.startsWith('relationships.')) {
                cleanFieldPath = cleanFieldPath.replace('relationships.', '');
            }

            // 관계 필드 정렬 처리 (author.name, category.title 등)
            if (cleanFieldPath.includes('.')) {
                return this.buildNestedOrderBy(cleanFieldPath, sort.direction);
            } else {
                // 일반 필드 정렬
                return { [cleanFieldPath]: sort.direction };
            }
        });
    }

    /**
     * 중첩된 관계 정렬 조건 빌드
     * author.name => { author: { name: 'asc' } }
     */
    private static buildNestedOrderBy(fieldPath: string, direction: 'asc' | 'desc') {
        const parts = fieldPath.split('.');
        const orderBy: any = {};
        let current = orderBy;

        parts.forEach((part, index) => {
            if (index === parts.length - 1) {
                // 마지막 필드에 정렬 방향 설정
                current[part] = direction;
            } else {
                // 중간 관계 필드
                current[part] = {};
                current = current[part];
            }
        });

        return orderBy;
    }

    /**
     * Pagination 옵션 빌드
     */
    private static buildPaginationOptions(page: PageParam) {
        const options: any = {};

        if (page.cursor !== undefined && page.number === undefined) {
            // 커서가 가리키는 행은 이미 받은 마지막 행이므로 건너뛴다.
            options.cursor = { [DEFAULT_PRIMARY_KEY]: page.cursor };
            options.skip = 1;
            if (page.size !== undefined) options.take = page.size;
            return options;
        }

        if (page.number !== undefined && page.size !== undefined) {
            // Page-based pagination
            options.skip = (page.number - 1) * page.size;
            options.take = page.size;
        } else if (page.offset !== undefined && page.limit !== undefined) {
            // Offset-based pagination
            options.skip = page.offset;
            options.take = page.limit;
        } else if (page.limit !== undefined) {
            // Limit only
            options.take = page.limit;
        }

        return options;
    }

    /**
     * 스키마를 따라 where 를 조립한다.
     * 목록 관계는 `some`, 단일 관계는 직접 중첩한다. 같은 목록 관계에 건 조건들은 한 자식이
     * 모두 만족해야 한다. 같은 필드의 겹치는 조건은 `AND` 로 나눠 하나도 잃지 않는다.
     */
    private static buildSchemaWhere(
        filters: Record<string, any>,
        graph: CrudModelGraph,
        modelName: string,
        guard?: RelationGuard,
    ): any {
        const fields = graph.fields(modelName) as Map<string, FieldTypeInfo> | undefined;
        const parts: Record<string, any>[] = [];
        const nested = new Map<string, Record<string, any>>();

        Object.entries(filters).forEach(([path, conditions]) => {
            if (path === '_or') {
                const groups = (conditions as Record<string, any>[]).map((group) =>
                    this.buildSchemaWhere(group, graph, modelName, guard),
                );
                // 빈 묶음은 언제나 참인 조건이다 — 하나라도 참이면 OR 전체가 참이다.
                if (groups.every((group) => Object.keys(group).length > 0)) {
                    parts.push({ OR: groups });
                }
                return;
            }
            const dot = path.indexOf('.');
            if (dot === -1) {
                const { constants, rest } = this.splitNullChecks(conditions, fields?.get(path));
                parts.push(...constants);
                this.splitConditions(rest, path, fields).forEach((condition) =>
                    parts.push({ [path]: condition }),
                );
                return;
            }
            const relation = path.slice(0, dot);
            nested.set(relation, {
                ...nested.get(relation),
                [path.slice(dot + 1)]: conditions,
            });
        });

        nested.forEach((children, name) => {
            const relation = graph.relation(modelName, name);
            if (!relation) return; // 필드 정책이 앞에서 거부한다.
            const matched = this.buildSchemaWhere(children, graph, relation.type, guard);
            const guarded = guard?.(relation.type, relation.isList);
            const inner = guarded ? { AND: [matched, guarded] } : matched;
            if (relation.isList) {
                parts.push({ [name]: { some: inner } });
            } else if (Object.keys(inner).length > 0) {
                parts.push({ [name]: inner });
            } else if (relation.isNullable) {
                // 필드 조건은 언제나 참이어도, 이어진 행은 있어야 한다.
                parts.push({ [name]: { isNot: null } });
            }
        });

        const where: Record<string, any> = {};
        const rest: Record<string, any>[] = [];
        parts.forEach((part) => {
            const [key] = Object.keys(part);
            if (key !== undefined && !(key in where)) Object.assign(where, part);
            else rest.push(part);
        });
        if (rest.length > 0) where.AND = rest;
        return where;
    }

    /**
     * 필수 필드의 null 검사는 답이 정해져 있고, Prisma 는 그런 조건을 거부한다.
     * 참이면 조건을 빼고, 거짓이면 아무 행과도 맞지 않는 빈 `OR` 을 적는다.
     */
    private static splitNullChecks(
        conditions: Record<string, any>,
        field: FieldTypeInfo | undefined,
    ): { constants: Record<string, any>[]; rest: Record<string, any> } {
        if (!field || field.isNullable || field.isList) return { constants: [], rest: conditions };
        const constants: Record<string, any>[] = [];
        const rest: Record<string, any> = {};
        Object.entries(conditions).forEach(([operator, value]) => {
            const asksNull = operator === 'null' || operator === 'blank';
            if (!asksNull && !['not_null', 'present', 'exists'].includes(operator)) {
                rest[operator] = value;
                return;
            }
            if (asksNull === value) constants.push({ OR: [] });
        });
        return { constants, rest };
    }

    /** 한 필드의 조건들을, 서로 덮어쓰지 않는 Prisma 조건 묶음으로 나눈다. */
    private static splitConditions(
        conditions: Record<string, any>,
        fieldName: string,
        fieldTypeMap?: Map<string, FieldTypeInfo>,
    ): any[] {
        const isJson = fieldTypeMap?.get(fieldName)?.type === 'Json';
        const groups: any[] = [];
        let open: Record<string, any> | undefined;
        Object.entries(conditions).forEach(([operator, value]) => {
            if (operator === 'eq' && isJson) {
                // Json 값을 그대로 두면 `{"path": …}` 같은 값이 Prisma 연산자로 해석된다.
                groups.push({ equals: value });
                return;
            }
            const built = this.buildFieldConditions({ [operator]: value }, fieldName, fieldTypeMap);
            if (built === undefined) return;
            const mergeable =
                typeof built === 'object' &&
                built !== null &&
                !(built instanceof Date) &&
                !('mode' in built);
            if (!mergeable) {
                groups.push(built);
            } else if (!open || Object.keys(built).some((key) => open && key in open)) {
                open = built as Record<string, any>;
                groups.push(open);
            } else {
                Object.assign(open, built);
            }
        });
        return groups;
    }

    /**
     * Where 옵션 빌드 (관계 필터링 및 OR 조건 지원)
     */
    private static buildWhereOptions(
        filters: Record<string, any>,
        fieldTypeMap?: Map<string, { isList: boolean; kind: string; type: string }> | null,
    ) {
        const where: any = {};
        const orConditions: any[] = [];

        Object.entries(filters).forEach(([field, conditions]) => {
            // OR 조건 처리 (대소문자 구분 없음)
            if (field === '_or' && Array.isArray(conditions)) {
                conditions.forEach((orCondition) => {
                    const orWhere: any = {};

                    Object.entries(orCondition).forEach(([orField, orConditions]) => {
                        // 타입 검증
                        if (typeof orConditions !== 'object' || orConditions === null) {
                            return;
                        }

                        // 관계 필터링 처리 (author.name, tags.name 등)
                        if (orField.includes('.')) {
                            this.buildNestedWhereCondition(
                                orWhere,
                                orField,
                                orConditions as Record<string, any>,
                            );
                        } else {
                            // 일반 필드 필터링
                            const fieldConditions = this.buildFieldConditions(
                                orConditions as Record<string, any>,
                                orField,
                                fieldTypeMap,
                            );
                            if (fieldConditions !== undefined) {
                                orWhere[orField] = fieldConditions;
                            }
                        }
                    });

                    // 유효한 OR 조건만 추가
                    if (Object.keys(orWhere).length > 0) {
                        orConditions.push(orWhere);
                    }
                });
            } else {
                // 일반 AND 조건 처리
                // 관계 필터링 처리 (author.name, tags.name 등)
                if (field.includes('.')) {
                    this.buildNestedWhereCondition(where, field, conditions);
                } else {
                    // 일반 필드 필터링
                    const fieldConditions = this.buildFieldConditions(
                        conditions,
                        field,
                        fieldTypeMap,
                    );
                    if (fieldConditions !== undefined) {
                        where[field] = fieldConditions;
                    }
                }
            }
        });

        // OR 조건이 있는 경우 추가
        if (orConditions.length > 0) {
            where.OR = orConditions;
        }

        return where;
    }

    /**
     * 중첩된 관계 필터링 조건 빌드
     * author.name_like => { author: { name: { contains: "value" } } }
     * tags.name_in => { tags: { some: { name: { in: ["val1", "val2"] } } } }
     */
    private static buildNestedWhereCondition(
        where: any,
        fieldPath: string,
        conditions: Record<string, any>,
    ) {
        const parts = fieldPath.split('.');
        const relationField = parts[0] ?? ''; // split 은 항상 요소 하나 이상 — ?? 는 타입 좁히기용
        const targetField = parts.slice(1).join('.');

        if (!where[relationField]) {
            where[relationField] = {};
        }

        // 중첩된 필드 조건 빌드
        const fieldConditions = this.buildFieldConditions(conditions);

        if (fieldConditions !== undefined) {
            if (targetField.includes('.')) {
                // 더 깊은 중첩 관계 처리
                this.buildNestedWhereCondition(where[relationField], targetField, conditions);
            } else {
                // 관계 타입에 따른 처리
                if (this.isArrayRelation(conditions)) {
                    // 배열 관계 (hasMany, manyToMany): some/every 사용
                    where[relationField].some = {
                        ...where[relationField].some,
                        [targetField]: fieldConditions,
                    };
                } else {
                    // 단일 관계 (hasOne, belongsTo): 직접 조건 적용
                    where[relationField] = {
                        ...where[relationField],
                        [targetField]: fieldConditions,
                    };
                }
            }
        }
    }

    /**
     * 배열 관계인지 판단하는 헬퍼 메서드
     * 일반적으로 'in', 'not_in' 연산자나 복수형 필드명으로 판단
     */
    private static isArrayRelation(conditions: Record<string, any>): boolean {
        // 'in', 'not_in' 연산자가 있으면 배열 관계로 가정
        return Object.keys(conditions).some((op) => ['in', 'not_in'].includes(op));
    }

    /**
     * 필드 조건 빌드.
     * @param conditions  operator -> value 맵 (예: { gte: 1, lte: 10 })
     * @param fieldName   대상 필드명 (배열 연산자 all/elemMatch/size 의 타입 검증용)
     * @param fieldTypeMap 모델의 필드 타입 맵 (Prisma 런타임 데이터모델). 배열 연산자가
     *                     scalar list / Json 필드에만 적용되도록 검증하는 데 쓰인다.
     */
    private static buildFieldConditions(
        conditions: Record<string, any>,
        fieldName?: string,
        fieldTypeMap?: Map<string, { isList: boolean; kind: string; type: string }> | null,
    ): any {
        const fieldCondition: any = {};
        let hasConditions = false;

        Object.entries(conditions).forEach(([operator, value]) => {
            switch (operator) {
                case 'eq':
                    // eq 연산자는 직접 값 반환 (Prisma에서 { field: value }로 처리)
                    fieldCondition._directValue = value;
                    hasConditions = true;
                    break;

                case 'ne':
                    fieldCondition.not = value;
                    hasConditions = true;
                    break;

                case 'gt':
                    fieldCondition.gt = value;
                    hasConditions = true;
                    break;

                case 'gte':
                    fieldCondition.gte = value;
                    hasConditions = true;
                    break;

                case 'lt':
                    fieldCondition.lt = value;
                    hasConditions = true;
                    break;

                case 'lte':
                    fieldCondition.lte = value;
                    hasConditions = true;
                    break;

                case 'between':
                    if (Array.isArray(value) && value.length === 2) {
                        fieldCondition.gte = value[0];
                        fieldCondition.lte = value[1];
                        hasConditions = true;
                    }
                    break;

                case 'like':
                    // 리터럴 substring 매칭 (SQL LIKE 아님). % 처리는 parse 레이어에서 끝났다.
                    fieldCondition.contains = value;
                    hasConditions = true;
                    break;

                case 'ilike':
                    // 대소문자 구분 없는 리터럴 substring 매칭 (PostgreSQL insensitive mode).
                    fieldCondition.contains = value;
                    fieldCondition.mode = 'insensitive';
                    hasConditions = true;
                    break;

                case 'start':
                    // 특정 문자로 시작
                    fieldCondition.startsWith = value;
                    hasConditions = true;
                    break;

                case 'end':
                    // 특정 문자로 끝남
                    fieldCondition.endsWith = value;
                    hasConditions = true;
                    break;

                case 'contains':
                    // 문자열 포함
                    fieldCondition.contains = value;
                    hasConditions = true;
                    break;

                case 'in':
                    // 배열에 포함
                    fieldCondition.in = Array.isArray(value) ? value : [value];
                    hasConditions = true;
                    break;

                case 'not_in':
                    // 배열에 미포함
                    fieldCondition.notIn = Array.isArray(value) ? value : [value];
                    hasConditions = true;
                    break;

                case 'null':
                    // NULL 값 체크
                    if (value === true || value === 'true') {
                        fieldCondition._directValue = null; // field IS NULL
                    } else {
                        fieldCondition.not = null; // field IS NOT NULL
                    }
                    hasConditions = true;
                    break;

                case 'not_null':
                    // NOT NULL 체크
                    if (value === true || value === 'true') {
                        fieldCondition.not = null; // field IS NOT NULL
                    } else {
                        fieldCondition._directValue = null; // field IS NULL
                    }
                    hasConditions = true;
                    break;

                case 'present':
                case 'exists':
                    // NULL 여부만 검사한다 (빈 문자열은 검사하지 않음).
                    // present/exists:true => NOT NULL, present/exists:false => IS NULL.
                    // 'exists' 는 'present' 의 별칭이다 (관계형 스키마에서 컬럼은 항상 존재하므로).
                    if (value === true || value === 'true') {
                        fieldCondition.not = null; // IS NOT NULL
                    } else {
                        fieldCondition._directValue = null; // IS NULL
                    }
                    hasConditions = true;
                    break;

                case 'blank':
                    // NULL 여부만 검사한다 (빈 문자열은 검사하지 않음) — present 의 역(inverse).
                    // blank:true => IS NULL, blank:false => NOT NULL.
                    if (value === true || value === 'true') {
                        fieldCondition._directValue = null; // IS NULL
                    } else {
                        fieldCondition.not = null; // IS NOT NULL
                    }
                    hasConditions = true;
                    break;

                case 'regex':
                    // Prisma SQL 커넥터에는 regex where 연산자가 없다 — parse 레이어에서
                    // 이미 400 으로 거부되므로 여기 도달하지 않지만, bogus 키 방출을 막기 위해
                    // 방어적으로 거부한다.
                    throw this.invalidFilterOperatorError(
                        fieldName,
                        'regex',
                        'Prisma SQL 커넥터에서 지원되지 않습니다',
                    );

                case 'size': {
                    // parse 레이어가 0 만 통과시킨다 (size:N>0 / 비정수는 이미 400).
                    // scalar list 의 빈 배열(isEmpty) 로 변환한다.
                    if (this.classifyArrayField(fieldName, fieldTypeMap) !== 'list') {
                        throw this.invalidFilterOperatorError(
                            fieldName,
                            'size',
                            'scalar list 필드에만 사용할 수 있습니다',
                        );
                    }
                    fieldCondition.isEmpty = true; // size:0 == 빈 배열
                    hasConditions = true;
                    break;
                }

                case 'all': {
                    // 배열의 모든 요소를 포함: scalar list -> hasEvery, Json -> array_contains.
                    const arr = Array.isArray(value) ? value : [value];
                    const cls = this.classifyArrayField(fieldName, fieldTypeMap);
                    if (cls === 'list') {
                        fieldCondition.hasEvery = arr;
                    } else if (cls === 'json') {
                        fieldCondition.array_contains = arr;
                    } else {
                        throw this.invalidFilterOperatorError(
                            fieldName,
                            'all',
                            'scalar list 또는 Json 필드에만 사용할 수 있습니다',
                        );
                    }
                    hasConditions = true;
                    break;
                }

                case 'elemMatch': {
                    // 배열에 특정 요소 포함: scalar list -> has(단일)/hasSome(배열), Json -> array_contains.
                    const cls = this.classifyArrayField(fieldName, fieldTypeMap);
                    if (cls === 'list') {
                        if (Array.isArray(value)) {
                            fieldCondition.hasSome = value;
                        } else {
                            fieldCondition.has = value;
                        }
                    } else if (cls === 'json') {
                        fieldCondition.array_contains = Array.isArray(value) ? value : [value];
                    } else {
                        throw this.invalidFilterOperatorError(
                            fieldName,
                            'elemMatch',
                            'scalar list 또는 Json 필드에만 사용할 수 있습니다',
                        );
                    }
                    hasConditions = true;
                    break;
                }

                default:
                    log.Warn(`Unknown filter operator: ${operator}`);
                    break;
            }
        });

        // eq 연산자나 null 체크의 경우 직접 값 반환
        if (fieldCondition._directValue !== undefined) {
            return fieldCondition._directValue;
        }

        // 다른 조건들이 있는 경우 조건 객체 반환
        return hasConditions ? fieldCondition : undefined;
    }

    /**
     * 배열 연산자(all/elemMatch/size) 적용 대상 필드를 분류한다.
     * - 'list': scalar list 필드 (예: String[]) -> has/hasEvery/hasSome/isEmpty 사용 가능
     * - 'json': Json 필드 -> array_contains 사용 가능
     * - 'invalid': 그 외(또는 타입 미상) -> 배열 연산자 사용 불가 (400)
     * 타입 맵이 없거나(prod 에서 런타임 데이터모델 해석 실패 등) 필드가 없으면 'invalid' 로 처리해
     * 절대 존재하지 않는 Prisma 키를 방출하지 않는다.
     */
    private static classifyArrayField(
        fieldName?: string,
        fieldTypeMap?: Map<string, { isList: boolean; kind: string; type: string }> | null,
    ): 'list' | 'json' | 'invalid' {
        if (!fieldName || !fieldTypeMap) return 'invalid';
        const info = fieldTypeMap.get(fieldName);
        if (!info) return 'invalid';
        if (info.isList && info.kind === 'scalar') return 'list';
        if (info.type === 'Json') return 'json';
        return 'invalid';
    }

    /**
     * 필터 연산자 적용 불가 시 던지는 구조화된 400 에러.
     * statusCode/code 를 달아 두면 crudRouteBuilder.sendMappedCrudError 가 이를 존중해
     * 깔끔한 400(INVALID_FILTER) 으로 응답한다 (500 으로 빠지지 않음).
     */
    private static invalidFilterOperatorError(
        fieldName: string | undefined,
        operator: string,
        reason: string,
    ): Error {
        return new CrudClientError(
            `Filter operator "${operator}" is not applicable to field "${fieldName ?? '?'}": ${reason}`,
            400,
            ERROR_CODES.INVALID_FILTER,
        );
    }
}

/**
 * 응답 포맷터
 */
export class CrudResponseFormatter {
    /**
     * 페이지네이션 메타데이터 생성
     */
    static createPaginationMeta(
        items: any[],
        total: number,
        page?: PageParam,
        operation: string = 'index',
        includedRelations?: string[],
        queryParams?: CrudQueryParams, // 추가: 쿼리 파라미터에서 자동으로 include 추출
        nextCursor?: string, // 다음 요청의 page[cursor] 에 그대로 쓸 수 있는 값
    ) {
        const currentTimestamp = new Date().toISOString();

        // includedRelations가 없으면 queryParams에서 추출
        const finalIncludedRelations = includedRelations || queryParams?.include;

        // operation에 따라 적절한 카운트 필드 결정
        const isModifyOperation = ['create', 'update', 'delete', 'upsert'].includes(operation);

        const metadata: any = {
            operation,
            timestamp: currentTimestamp,
            ...(isModifyOperation
                ? { affectedCount: items.length } // 생성/수정/삭제 작업
                : { count: items.length }), // 조회 작업
            ...(finalIncludedRelations &&
                finalIncludedRelations.length > 0 && {
                    includedRelations: finalIncludedRelations,
                }),
        };

        if (!page) {
            metadata.pagination = {
                type: 'none',
                total,
                count: items.length,
            };
            return metadata;
        }

        if (page.number !== undefined && page.size !== undefined) {
            // Page-based pagination
            const totalPages = Math.ceil(total / page.size);
            const hasNext = page.number < totalPages;
            const hasPrev = page.number > 1;

            metadata.pagination = {
                type: 'page',
                total,
                page: page.number,
                pages: totalPages,
                size: page.size,
                count: items.length,
                ...(hasNext && { hasNext: true }),
                ...(hasPrev && { hasPrev: true }),
                ...(hasNext && nextCursor !== undefined && { nextCursor }),
            };
        } else if (page.offset !== undefined && page.limit !== undefined) {
            // Offset-based pagination
            const hasMore = page.offset + page.limit < total;
            const currentPage = Math.floor(page.offset / page.limit) + 1;
            const totalPages = Math.ceil(total / page.limit);

            metadata.pagination = {
                type: 'offset',
                total,
                page: currentPage,
                pages: totalPages,
                offset: page.offset,
                limit: page.limit,
                count: items.length,
                ...(hasMore && { hasMore: true }),
                ...(hasMore && nextCursor !== undefined && { nextCursor }),
            };
        } else if (page.cursor !== undefined) {
            // Cursor-based pagination
            metadata.pagination = {
                type: 'cursor',
                total,
                count: items.length,
                cursor: page.cursor,
                ...(nextCursor !== undefined && { hasMore: true, nextCursor }),
            };
        } else if (page.limit !== undefined) {
            // Limit only
            const hasMore = items.length === page.limit && total > page.limit;

            metadata.pagination = {
                type: 'limit',
                total,
                limit: page.limit,
                count: items.length,
                ...(hasMore && { hasMore: true }),
            };
        }

        return metadata;
    }
}

/** 응답 변환이 타입 · 식별자 · 관계를 스키마대로 정하는 데 쓰는 문맥 */
export interface ResourceSchema {
    graph: CrudModelGraph;
    /** 지금 변환하는 행의 모델 */
    modelName: string;
    /** 라우터가 다루는 모델과 그 응답 type (`resourceType` 옵션) */
    rootModel: string;
    rootType: string;
    /** 라우터가 행을 가리키는 필드 (`primaryKey` 옵션) */
    rootKey: string;
}

/**
 * JSON:API 변환 및 포맷팅을 위한 유틸리티 클래스
 */
export class JsonApiTransformer {
    /** 스키마에서 읽은 모델 문맥이 있으면 그 타입 이름, 없으면 undefined */
    private static typeOf(schema: ResourceSchema | undefined): string | undefined {
        if (!schema) return undefined;
        return schema.graph.sameModel(schema.modelName, schema.rootModel)
            ? schema.rootType
            : schema.modelName.toLowerCase();
    }

    /** 관계를 따라간 모델의 문맥. 스키마를 모르거나 관계가 아니면 undefined. */
    private static childSchema(
        schema: ResourceSchema | undefined,
        relationName: string,
    ): ResourceSchema | undefined {
        const relation = schema?.graph.relation(schema.modelName, relationName);
        return schema && relation ? { ...schema, modelName: relation.type } : undefined;
    }

    /**
     * 관계로 닿은 행의 식별자 필드. 루트 모델이면 라우터의 `primaryKey` 다 —
     * 같은 행이 경로에 따라 다른 id 를 가지면 링크가 끊기고 클라이언트에는 두 리소스로 보인다.
     */
    private static relatedKey(schema: ResourceSchema | undefined): string {
        return schema?.graph.sameModel(schema.modelName, schema.rootModel)
            ? schema.rootKey
            : DEFAULT_PRIMARY_KEY;
    }

    /** 행의 JSON:API id. 스키마의 기본 키(복합 키 포함)를 먼저 쓴다. */
    private static identityOf(
        item: any,
        primaryKey: string,
        schema: ResourceSchema | undefined,
    ): string | undefined {
        const fromSchema = schema?.graph.identityOf(schema.modelName, item);
        // 루트는 `primaryKey` 옵션이, 관계로 따라온 행은 그 모델의 기본 키가 식별자다.
        const isRoot = !schema || schema.graph.sameModel(schema.modelName, schema.rootModel);
        const identity =
            (isRoot ? (item[primaryKey] ?? fromSchema) : (fromSchema ?? item[primaryKey])) ??
            item.id ??
            item.uuid ??
            item._id;
        return identity === undefined || identity === null ? undefined : String(identity);
    }

    /** `fields[type]` 에서 이 타입에 해당하는 목록. 이름의 대소문자는 가리지 않는다. */
    private static fieldsFor(
        fields: Record<string, string[]> | undefined,
        ...types: (string | undefined)[]
    ): string[] | undefined {
        if (!fields) return undefined;
        const names = types.map((type) => type?.toLowerCase());
        const key = Object.keys(fields).find((name) => names.includes(name.toLowerCase()));
        return key === undefined ? undefined : fields[key];
    }

    /**
     * 원시 데이터를 JSON:API 리소스 객체로 변환
     * @param jsonFields - Json 타입 필드 이름 목록 (관계 데이터로 간주하지 않음)
     */
    static transformToResource(
        item: any,
        options: {
            resourceType: string;
            primaryKey?: string | undefined;
            fields?: string[] | undefined;
            baseUrl?: string | undefined;
            id?: string | undefined;
            includeMerge?: boolean | undefined;
            jsonFields?: Set<string> | undefined;
            schema?: ResourceSchema | undefined;
        },
    ): JsonApiResource {
        const {
            resourceType,
            primaryKey = DEFAULT_PRIMARY_KEY,
            fields,
            baseUrl,
            id,
            includeMerge = false,
            jsonFields,
            schema,
        } = options;
        const resourceId = id ?? this.identityOf(item, primaryKey, schema);

        if (resourceId === undefined || resourceId === '') {
            throw new Error(`Cannot transform to JSON:API resource: missing ${primaryKey} field`);
        }

        // 기본 리소스 객체 생성
        const resource: JsonApiResource = {
            type: this.typeOf(schema) ?? resourceType.toLowerCase(),
            id: resourceId,
        };

        // attributes와 relationships 분리
        const { attributes, relationships } = this.separateAttributesAndRelationships(
            item,
            primaryKey,
            fields,
            includeMerge,
            jsonFields,
            schema,
        );

        // attributes가 있는 경우에만 추가
        if (Object.keys(attributes).length > 0) {
            resource.attributes = attributes;
        }

        // includeMerge가 false인 경우에만 relationships 추가
        if (!includeMerge && Object.keys(relationships).length > 0) {
            resource.relationships = relationships;
        }

        // 링크 추가
        if (baseUrl) {
            resource.links = {
                self: `${baseUrl}/${encodeURIComponent(resourceId)}`,
            };
        }

        return resource;
    }

    /**
     * 여러 리소스를 JSON:API 컬렉션으로 변환
     * @param jsonFields - Json 타입 필드 이름 목록 (관계 데이터로 간주하지 않음)
     */
    static transformToCollection(
        items: any[],
        resourceType: string,
        primaryKey: string = DEFAULT_PRIMARY_KEY,
        fields?: string[],
        baseUrl?: string,
        includeMerge: boolean = false,
        jsonFields?: Set<string>,
        schema?: ResourceSchema,
    ): JsonApiResource[] {
        return items.map((item) =>
            this.transformToResource(item, {
                resourceType,
                primaryKey,
                fields,
                baseUrl,
                includeMerge,
                jsonFields,
                schema,
            }),
        );
    }

    /**
     * attributes와 relationships 분리
     * @param jsonFields - Json 타입 필드 이름 목록 (관계 데이터로 간주하지 않음)
     */
    private static separateAttributesAndRelationships(
        item: any,
        primaryKey: string,
        fields?: string[],
        includeMerge: boolean = false,
        jsonFields?: Set<string>,
        schema?: ResourceSchema,
    ): { attributes: Record<string, any>; relationships: Record<string, JsonApiRelationship> } {
        const attributes: Record<string, any> = {};
        const relationships: Record<string, JsonApiRelationship> = {};

        // 모든 필드를 복사 (primary key 제외)
        const allFields = { ...item };
        delete allFields[primaryKey];

        // JSON:API 는 attributes 에 `id` 를 허용하지 않는다. `uuid`/`_id` 는 평범한 컬럼이므로 남긴다.
        delete allFields.id;

        Object.keys(allFields).forEach((key) => {
            const value = allFields[key];

            // Sparse Fieldsets 적용 (fields가 지정된 경우)
            if (fields && !fields.includes(key)) {
                return; // 지정된 필드가 아니면 스킵
            }

            // 스키마를 알면 모양으로 추측하지 않는다. 빈 관계와 빈 배열도 그대로 나온다.
            const known = schema?.graph.field(schema.modelName, key);
            if (known) {
                if (known.kind !== 'object' || includeMerge) attributes[key] = value;
                else relationships[key] = this.relationshipOf(value, this.childSchema(schema, key));
                return;
            }

            // Json 타입 필드는 관계 데이터가 아님
            if (jsonFields && jsonFields.has(key)) {
                attributes[key] = value;
                return;
            }

            // 관계 데이터인지 확인
            if (this.isRelationshipData(value)) {
                if (includeMerge) {
                    // includeMerge가 true면 관계 데이터를 attributes에 병합
                    attributes[key] = value;
                } else {
                    // includeMerge가 false면 relationships에 추가 (표준 JSON:API 방식)
                    relationships[key] = this.transformToRelationship(value, key);
                }
            } else {
                // 관계 데이터가 아니면 attributes에 추가
                // 빈 배열이면 JSON:API 일관성을 위해 attributes에 추가하지 않음
                if (Array.isArray(value) && value.length === 0) {
                    // 빈 배열은 제외하여 일관성 유지
                    return;
                }
                attributes[key] = value;
            }
        });

        return { attributes, relationships };
    }

    /**
     * 값이 관계 데이터인지 확인
     */
    private static isRelationshipData(value: any): boolean {
        // null이나 undefined는 관계 데이터가 아님
        if (value === null || value === undefined) {
            return false;
        }

        // 배열인 경우: 빈 배열이면 관계 데이터가 아님 (일관성을 위해)
        // 요소가 있고, 첫 번째 요소가 객체이며 id를 가지고 있으면 관계
        if (Array.isArray(value)) {
            return (
                value.length > 0 &&
                typeof value[0] === 'object' &&
                value[0] !== null &&
                (value[0].id || value[0].uuid || value[0]._id)
            );
        }

        // 객체인 경우: id를 가지고 있고 Date가 아니면 관계
        if (typeof value === 'object' && !(value instanceof Date)) {
            return !!(value.id || value.uuid || value._id);
        }

        return false;
    }

    /** 스키마를 아는 관계의 resource linkage */
    static relationshipOf(
        value: any,
        schema: ResourceSchema | undefined,
    ): { data: JsonApiResourceIdentifier | JsonApiResourceIdentifier[] | null } {
        const identifier = (item: any): JsonApiResourceIdentifier => ({
            type: this.typeOf(schema) ?? '',
            id: this.identityOf(item, this.relatedKey(schema), schema) ?? '',
        });
        if (Array.isArray(value)) return { data: value.map(identifier) };
        return { data: value ? identifier(value) : null };
    }

    /**
     * 관계 데이터를 JSON:API 관계 객체로 변환
     * JSON:API 스펙에 맞게 실제 모델 타입을 추론
     */
    private static transformToRelationship(
        value: any,
        relationshipName: string,
    ): JsonApiRelationship {
        const relationship: JsonApiRelationship = {};

        if (Array.isArray(value)) {
            // 일대다 관계
            relationship.data = value.map((item) => {
                // 실제 모델 타입 추론 (데이터 구조 기반)
                const resourceType = this.inferResourceTypeFromData(item, relationshipName, true);
                return {
                    type: resourceType,
                    id: String(item.id || item.uuid || item._id),
                };
            });
        } else {
            // 일대일 관계
            const resourceType = this.inferResourceTypeFromData(value, relationshipName, false);
            relationship.data = {
                type: resourceType,
                id: String(value.id || value.uuid || value._id),
            };
        }

        return relationship;
    }

    /**
     * 관계 이름에서 리소스 타입 추론 (public 메서드로 변경)
     */
    static inferResourceTypeFromRelationship(relationshipName: string, isArray: boolean): string {
        let resourceType = relationshipName;

        if (isArray) {
            // 복수형에서 단수형으로 변환 (간단한 규칙)
            if (relationshipName.endsWith('ies')) {
                resourceType = relationshipName.slice(0, -3) + 'y'; // categories -> category
            } else if (relationshipName.endsWith('s')) {
                resourceType = relationshipName.slice(0, -1); // orderItems -> orderItem
            }
        }

        // JSON:API 스펙에 따라 소문자로 변환
        return resourceType.toLowerCase();
    }

    /**
     * 관계 데이터에서 실제 리소스 타입 추론 (JSON:API 스펙 준수)
     * 데이터 구조를 분석하여 실제 모델명을 추론
     * @param data 관계 데이터 객체
     * @param relationshipName 관계 필드명 (fallback용)
     * @param isArray 배열 관계 여부
     */
    static inferResourceTypeFromData(
        data: any,
        relationshipName: string,
        isArray: boolean,
    ): string {
        if (!data || typeof data !== 'object') {
            return this.inferResourceTypeFromRelationship(relationshipName, isArray);
        }

        // 1. 명시적 _type 또는 __typename 필드가 있는 경우 (GraphQL 스타일)
        if (data._type) {
            return this.normalizeResourceType(data._type);
        }
        if (data.__typename) {
            return this.normalizeResourceType(data.__typename);
        }

        // 2. 데이터 구조의 고유 필드 패턴으로 모델 추론
        const modelType = this.inferModelFromDataStructure(data, relationshipName);
        if (modelType) {
            return modelType;
        }

        // 3. 관계명에서 모델명 추론 (camelCase 보존)
        // 예: userRoles -> userRole (단수형), roles -> role
        return this.inferResourceTypeFromRelationship(relationshipName, isArray);
    }

    /**
     * 데이터 구조에서 모델 타입 추론
     * 필드 시그니처를 분석하여 모델을 식별
     */
    private static inferModelFromDataStructure(
        data: any,
        _relationshipName: string,
    ): string | null {
        const keys = Object.keys(data).filter((k) => !k.startsWith('_'));

        // 중간 테이블 패턴 감지 (예: UserRole은 userUuid, roleUuid 같은 FK 필드를 가짐)
        // 외래키 필드 패턴: [model]Id, [model]Uuid, [model]_id 형태
        const foreignKeyPattern = /^([a-zA-Z]+)(Id|Uuid|_id)$/;
        const foreignKeys: string[] = [];
        const modelNames: string[] = [];

        keys.forEach((k) => {
            const match = k.match(foreignKeyPattern);
            if (match && match[1] !== undefined) {
                foreignKeys.push(k);
                // 외래키에서 모델명 추출 (userUuid -> user, roleId -> role)
                modelNames.push(match[1].toLowerCase());
            }
        });

        // 2개 이상의 외래키가 있으면 중간 테이블로 판단
        // 외래키 필드명에서 모델명 조합하여 중간 테이블명 생성
        if (foreignKeys.length >= 2) {
            // 외래키에서 추출한 모델명들을 조합하여 중간 테이블명 생성
            // userUuid + roleUuid -> userrole (소문자 통일)
            const combinedName = modelNames.join('');

            return combinedName.toLowerCase(); // 소문자로 통일
        }

        // 중첩된 관계 데이터가 있는 경우 (예: { id: 1, role: { id: 'xxx', name: 'admin' } })
        // 이 경우도 중간 테이블일 가능성이 높음
        const nestedRelations = keys.filter((k) => {
            const val = data[k];
            return (
                val &&
                typeof val === 'object' &&
                !Array.isArray(val) &&
                !(val instanceof Date) &&
                (val.id || val.uuid || val._id)
            );
        });

        // 외래키가 1개 이상 있고, 중첩 관계도 있으면 중간 테이블
        if (foreignKeys.length >= 1 && nestedRelations.length > 0) {
            // 외래키 모델명과 중첩 관계 이름을 조합
            const allModelNames = [...modelNames];
            nestedRelations.forEach((relName) => {
                if (!allModelNames.includes(relName.toLowerCase())) {
                    allModelNames.push(relName.toLowerCase());
                }
            });

            if (allModelNames.length >= 2) {
                const combinedName = allModelNames.join('');

                return combinedName.toLowerCase(); // 소문자로 통일
            }
        }

        return null;
    }

    /**
     * 리소스 타입 정규화 (소문자, 하이픈 변환 등)
     */
    private static normalizeResourceType(type: string): string {
        // PascalCase를 kebab-case로 변환하지 않고 소문자로만 변환
        // JSON:API는 소문자를 권장하지만 형식을 강제하지 않음
        return type.toLowerCase();
    }

    /**
     * 공통 JSON:API 기본 구조 생성 헬퍼
     */
    private static createBaseJsonApiStructure(): any {
        return {
            jsonapi: {
                version: JSON_API_VERSION,
                meta: {
                    implementation: IMPLEMENTATION,
                },
            },
        };
    }

    /**
     * 완전한 JSON:API 응답 객체 생성 - Meta 정보 개선
     */
    static createJsonApiResponse(
        data: any | any[],
        resourceType: string,
        options: {
            primaryKey?: string | undefined;
            fields?: Record<string, string[]> | undefined;
            include?: string[] | undefined;
            baseUrl?: string | undefined;
            links?: JsonApiLinks | undefined;
            meta?: Record<string, any> | undefined;
            included?: JsonApiResource[] | undefined;
            query?: any; // 요청 쿼리 정보 추가
            includeMerge?: boolean | undefined; // includeMerge 옵션 추가
            jsonFields?: Set<string> | undefined; // Json 타입 필드 목록
            schema?: ResourceSchema | undefined;
        } = {},
    ): JsonApiResponse {
        const {
            primaryKey = DEFAULT_PRIMARY_KEY,
            fields,
            baseUrl,
            links,
            meta,
            included,
            query,
            includeMerge = false, // 기본값: false (표준 JSON:API 방식)
            jsonFields,
            schema,
        } = options;

        // 현재 리소스 타입의 필드 제한 — 응답 type, 모델 이름, 라우트의 마지막 세그먼트로 찾는다.
        const resourceFields = this.fieldsFor(
            fields,
            this.typeOf(schema),
            resourceType,
            baseUrl?.split('/').pop(),
        );

        let jsonApiData: JsonApiResource | JsonApiResource[] | null = null;

        if (data === null || data === undefined) {
            jsonApiData = null;
        } else if (Array.isArray(data)) {
            jsonApiData = this.transformToCollection(
                data,
                resourceType,
                primaryKey,
                resourceFields,
                baseUrl,
                includeMerge,
                jsonFields,
                schema,
            );
        } else {
            jsonApiData = this.transformToResource(data, {
                resourceType,
                primaryKey,
                fields: resourceFields,
                baseUrl,
                includeMerge,
                jsonFields,
                schema,
            });
        }

        const baseStructure = this.createBaseJsonApiStructure();
        const response: JsonApiResponse = {
            ...baseStructure,
            data: jsonApiData,
        };

        // includeMerge가 false인 경우에만 included 필드 추가
        if (!includeMerge && included && included.length > 0) {
            response.included = included;
        }

        if (links) {
            response.links = links;
        }

        if (meta) {
            // 기본 메타 정보와 사용자 정의 메타 정보 병합
            response.meta = {
                timestamp: new Date().toISOString(),
                ...(query && {
                    requestInfo: {
                        fields: query.fields,
                        include: query.include,
                        sort: query.sort,
                        filter: query.filter,
                        page: query.page,
                    },
                }),
                ...meta,
            };
        }

        return response;
    }

    /**
     * 포함된 리소스(included) 생성.
     * 이 라우터가 주소를 아는 것은 루트 모델뿐이므로 다른 타입에는 self 링크를 붙이지 않는다.
     */
    static createIncludedResources(
        data: any | any[],
        includeParams: string[],
        fieldsParams?: Record<string, string[]>,
        baseUrl?: string,
        schema?: ResourceSchema,
    ): JsonApiResource[] {
        const included = new Map<string, JsonApiResource>();
        const visit = (row: any, path: string[], context: ResourceSchema | undefined): void => {
            const [name, ...rest] = path;
            if (name === undefined || !row) return;
            const value = row[name];
            const isList = Array.isArray(value);
            const child = this.childSchema(context, name);
            (isList ? value : [value]).forEach((item: any) => {
                if (!item) return;
                const resourceType =
                    this.typeOf(child) ?? this.inferResourceTypeFromData(item, name, isList);
                const isRoot = child && child.graph.sameModel(child.modelName, child.rootModel);
                const resource = this.transformToResource(item, {
                    resourceType,
                    primaryKey: this.relatedKey(child),
                    fields: this.fieldsFor(fieldsParams, resourceType, child?.modelName),
                    baseUrl: isRoot ? baseUrl : undefined,
                    schema: child,
                });
                const key = `${resource.type}:${resource.id}`;
                const seen = included.get(key);
                if (!seen) {
                    included.set(key, resource);
                } else {
                    // 같은 리소스를 다른 경로로 만나면 그 경로에서만 로드된 것을 보탠다.
                    for (const part of ['attributes', 'relationships'] as const) {
                        if (resource[part]) seen[part] = { ...resource[part], ...seen[part] };
                    }
                }
                visit(item, rest, child);
            });
        };

        (Array.isArray(data) ? data : [data]).forEach((row) =>
            includeParams.forEach((path) => visit(row, path.split('.'), schema)),
        );
        return [...included.values()];
    }
}
