import { Request } from 'express';

import { log } from '@ext/winston';
import { ErrorHandler, ErrorResponseFormat } from '@lib/http/errors/errorHandler';
import { ERROR_CODES, PRISMA_CANONICAL_ERROR_MAP } from '@lib/http/errors/errorCodes';
import { JSON_API_VERSION } from '@lib/crud/jsonApiConstants';
import { removeSensitiveInformation, sanitizePrismaMessage } from '@lib/http/errors/errorSanitizer';
import { isUuid } from '@lib/crud/primaryKeyParsers';
import { CrudClientError } from '@lib/crud/crudClientError';
import { DEFAULT_PRIMARY_KEY, DEFAULT_PAGE_SIZE } from '@lib/crud/crudConstants';
import { getImplementationString } from '@lib/config/packageInfo';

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
    'atomic:results': (JsonApiResource | null)[];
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

/**
 * 쿼리 파라미터를 파싱하여 CRUD 파라미터로 변환
 */
export class CrudQueryParser {
    /**
     * Express 요청 객체에서 CRUD 쿼리 파라미터를 파싱
     * UUID 필드에 잘못된 값이 입력되면 400(INVALID_FILTER)으로 거부함
     */
    static parseQuery(req: Request, modelName?: string, schemaAnalyzer?: any): CrudQueryParams {
        const query = req.query;

        return {
            include: this.parseInclude(query.include as string),
            select: this.parseSelect(query.select as string),
            fields: this.parseFields(query),
            sort: this.parseSort(query.sort as string),
            page: this.parsePage(query),
            filter: this.parseFilter(query, modelName, schemaAnalyzer),
        };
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
    private static isIncludePathAllowed(path: string, allowed: string[]): boolean {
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
        let hasFields = false;

        Object.keys(query).forEach((key) => {
            // fields[type] 패턴 매칭
            const match = key.match(/^fields\[([^\]]+)\]$/);
            // 캡처 그룹은 매치 시 항상 문자열 — 두 번째 조건은 타입 좁히기용(이하 동일 패턴).
            if (match && match[1] !== undefined) {
                const resourceType = match[1];
                const fieldValue = query[key];

                if (typeof fieldValue === 'string' && fieldValue.length > 0) {
                    fields[resourceType] = fieldValue
                        .split(',')
                        .map((field) => field.trim())
                        .filter((field) => field.length > 0);
                    hasFields = true;
                }
            }
        });

        return hasFields ? fields : undefined;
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

        // 1. 중첩 객체 형태 처리 (Express에서 page[key]=value를 { page: { key: value } }로 파싱하는 경우)
        if (query.page && typeof query.page === 'object') {
            Object.entries(query.page).forEach(([key, value]) => {
                if (key === 'cursor') {
                    page[key] = value;
                } else {
                    const numValue = parseInt(value as string, 10);
                    if (!isNaN(numValue)) {
                        page[key] = numValue;
                    }
                }
            });
        }

        // 2. 플랫 형태 처리 (page[key]=value가 그대로 키로 들어오는 경우)
        Object.keys(query).forEach((key) => {
            const match = key.match(/^page\[(.+)\]$/);
            if (match && match[1] !== undefined) {
                const pageKey = match[1];
                const value = parseInt(query[key] as string, 10);
                if (!isNaN(value)) {
                    page[pageKey] = value;
                } else if (pageKey === 'cursor') {
                    page[pageKey] = query[key];
                }
            }
        });

        // 페이지네이션 파라미터가 명시적으로 제공되었는지 확인
        const hasPageParams = Object.keys(page).length > 0;

        // 페이지네이션 파라미터가 하나도 제공되지 않은 경우 undefined 반환
        if (!hasPageParams) {
            return undefined;
        }

        // number 방식인지 offset 방식인지 확인하여 적절한 기본값만 설정
        const hasNumberParams = page.number !== undefined || page.size !== undefined;
        const hasOffsetParams = page.offset !== undefined || page.limit !== undefined;

        // number 방식과 offset 방식이 동시에 사용된 경우 number 방식 우선
        if (hasNumberParams && hasOffsetParams) {
            // number 방식만 유지
            delete page.offset;
            delete page.limit;
        }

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
    ): Record<string, any> | undefined {
        const filters: Record<string, any> = {};
        let orConditions: any[] = [];

        // 1. 중첩 객체 형태 처리 (Express에서 filter[key]=value를 { filter: { key: value } }로 파싱하는 경우)
        if (query.filter && typeof query.filter === 'object') {
            Object.entries(query.filter).forEach(([filterExpression, value]) => {
                // OR 조건 처리 (대소문자 구분 없음)
                if (filterExpression.toLowerCase() === 'or' && typeof value === 'object') {
                    orConditions = this.parseOrConditions(value, modelName, schemaAnalyzer);
                } else {
                    // 일반 필터 조건 처리 (parseFilterExpression 은 유효 객체 반환 또는 throw — null 없음)
                    const parsed = this.parseFilterExpression(
                        filterExpression,
                        value,
                        modelName,
                        schemaAnalyzer,
                    );
                    filters[parsed.field] = {
                        ...filters[parsed.field],
                        [parsed.operator]: parsed.value,
                    };
                }
            });
        }

        // 2. 평면 키 형태 처리 (filter[key]=value)
        Object.keys(query).forEach((key) => {
            // OR 조건 패턴 매칭: filter[or][0][field_op]=value (대소문자 구분 없음)
            const orMatch = key.match(/^filter\[(or|Or|OR)\]\[(\d+)\]\[(.+)\]$/i);
            if (orMatch && orMatch[2] !== undefined && orMatch[3] !== undefined) {
                const orIndex = parseInt(orMatch[2], 10);
                const filterExpression = orMatch[3];
                const value = query[key];

                // OR 조건 배열 초기화
                if (!orConditions[orIndex]) {
                    orConditions[orIndex] = {};
                }

                const parsed = this.parseFilterExpression(
                    filterExpression,
                    value,
                    modelName,
                    schemaAnalyzer,
                );
                orConditions[orIndex][parsed.field] = {
                    ...orConditions[orIndex][parsed.field],
                    [parsed.operator]: parsed.value,
                };
                return;
            }

            // 일반 필터 패턴 매칭: filter[field_op]=value
            const match = key.match(/^filter\[(.+)\]$/);
            if (match && match[1] !== undefined) {
                const filterExpression = match[1];
                const value = query[key];

                // OR 조건이 아닌 경우에만 처리 (대소문자 구분 없음)
                if (filterExpression.toLowerCase() !== 'or') {
                    const parsed = this.parseFilterExpression(
                        filterExpression,
                        value,
                        modelName,
                        schemaAnalyzer,
                    );
                    filters[parsed.field] = {
                        ...filters[parsed.field],
                        [parsed.operator]: parsed.value,
                    };
                }
            }
        });

        // OR 조건이 있는 경우 처리
        if (orConditions.length > 0) {
            // 빈 조건 제거
            const validOrConditions = orConditions.filter(
                (condition) => condition && Object.keys(condition).length > 0,
            );

            if (validOrConditions.length > 0) {
                filters._or = validOrConditions;
            }
        }

        return Object.keys(filters).length > 0 ? filters : undefined;
    }

    /**
     * OR 조건 파싱 (중첩 객체 형태)
     * filter: { or: { "0": { name_eq: "John" }, "1": { name_eq: "Jane" } } }
     */
    private static parseOrConditions(
        orObject: any,
        modelName?: string,
        schemaAnalyzer?: any,
    ): any[] {
        const orConditions: any[] = [];

        Object.entries(orObject).forEach(([index, condition]) => {
            if (typeof condition === 'object' && condition !== null) {
                const orIndex = parseInt(index, 10);
                if (!isNaN(orIndex)) {
                    orConditions[orIndex] = {};

                    Object.entries(condition).forEach(([filterExpression, value]) => {
                        const parsed = this.parseFilterExpression(
                            filterExpression,
                            value,
                            modelName,
                            schemaAnalyzer,
                        );
                        orConditions[orIndex][parsed.field] = {
                            ...orConditions[orIndex][parsed.field],
                            [parsed.operator]: parsed.value,
                        };
                    });
                }
            }
        });

        return orConditions;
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

        for (const op of operators) {
            if (expression.endsWith('_' + op)) {
                const field = expression.slice(0, -(op.length + 1));
                const parsedValue = this.parseFilterValue(
                    op as FilterOperator,
                    value,
                    field,
                    modelName,
                    schemaAnalyzer,
                    true, // 명시적 연산자 (예: _like) — % 규칙을 적용한다
                );

                // 값 검증 실패(빈 배열 / 잘못된 UUID / between 개수 오류 / 미이스케이프 %)는 400 으로 거부
                if (parsedValue === null) {
                    throw this.invalidFilterError(field, op);
                }

                return {
                    field,
                    operator: op as FilterOperator,
                    value: parsedValue,
                };
            }
        }

        // 연산자가 명시되지 않은 경우 값의 패턴을 보고 자동 감지
        const autoDetectedOperator = this.autoDetectOperator(value);
        const parsedValue = this.parseFilterValue(
            autoDetectedOperator,
            value,
            expression,
            modelName,
            schemaAnalyzer,
        );

        // 값 검증 실패는 400 으로 거부
        if (parsedValue === null) {
            throw this.invalidFilterError(expression, autoDetectedOperator);
        }

        return {
            field: expression,
            operator: autoDetectedOperator,
            value: parsedValue,
        };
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
    ): any {
        if (value === null || value === undefined) return value;

        switch (operator) {
            case 'in':
            case 'not_in':
                if (typeof value === 'string') {
                    const converted = value
                        .split(',')
                        .map((v) => v.trim())
                        .filter((v) => v.length > 0) // 빈 문자열 제거
                        .map((v) =>
                            this.smartTypeConversion(v, fieldName, modelName, schemaAnalyzer),
                        ) // 각 값에 대해 타입 변환
                        .filter((v) => v !== null); // null 값 제거 (UUID 검증 실패한 경우)

                    // 빈 배열인 경우 null 반환
                    return converted.length > 0 ? converted : null;
                }
                return Array.isArray(value) ? value.filter((v) => v !== '' && v != null) : value;

            case 'between':
                if (typeof value === 'string') {
                    const parts = value
                        .split(',')
                        .map((v) => v.trim())
                        .filter((v) => v.length > 0) // 빈 문자열 제거
                        .map((v) =>
                            this.smartTypeConversion(v, fieldName, modelName, schemaAnalyzer),
                        ) // 각 값에 대해 타입 변환
                        .filter((v) => v !== null); // null 값 제거 (UUID 검증 실패한 경우)

                    // between은 정확히 2개의 값이 필요
                    return parts.length === 2 ? parts : null;
                }
                return value;

            case 'null':
            case 'not_null':
            case 'present':
            case 'blank':
            case 'exists':
                // exists 는 present 의 별칭 — boolean 으로 파싱한다 (smartTypeConversion 우회).
                return value === 'true' || value === true;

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
                // 배열 연산자: 값을 콤마 분리해 배열로 변환 (in 과 동일한 처리).
                let arr: any[] | null;
                if (typeof value === 'string') {
                    const converted = value
                        .split(',')
                        .map((v) => v.trim())
                        .filter((v) => v.length > 0)
                        .map((v) =>
                            this.smartTypeConversion(v, fieldName, modelName, schemaAnalyzer),
                        )
                        .filter((v) => v !== null);
                    arr = converted.length > 0 ? converted : null;
                } else if (Array.isArray(value)) {
                    const filtered = value.filter((v) => v !== '' && v != null);
                    arr = filtered.length > 0 ? filtered : null;
                } else {
                    arr = value == null ? null : [value];
                }
                if (arr === null) return null; // 빈 값 → 400
                // elemMatch: 단일 토큰이면 스칼라(has), 여러 개면 배열(hasSome). all: 항상 배열(hasEvery).
                if (operator === 'elemMatch' && arr.length === 1) return arr[0];
                return arr;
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
                // 스마트 타입 변환: 특정 패턴에 따라 자동 변환
                return this.smartTypeConversion(value, fieldName, modelName, schemaAnalyzer);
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
            options.where = this.buildWhereOptions(params.filter, fieldTypeMap);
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
                if (!current[part]) {
                    current[part] = index === parts.length - 1 ? true : { include: {} };
                }
                if (index < parts.length - 1) {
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

        if (page.cursor !== undefined) {
            options.cursor = { id: page.cursor };
        }

        return options;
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
                ...(hasNext && { nextCursor: this.generateNextCursor(page.number) }),
                ...(hasPrev && { prevCursor: this.generatePrevCursor(page.number) }),
            };
        } else if (page.offset !== undefined && page.limit !== undefined) {
            // Offset-based pagination
            const hasMore = page.offset + page.limit < total;
            const currentPage = Math.floor(page.offset / page.limit) + 1;
            const totalPages = Math.ceil(total / page.limit);
            const hasNext = currentPage < totalPages;
            const hasPrev = currentPage > 1;

            metadata.pagination = {
                type: 'offset',
                total,
                page: currentPage,
                pages: totalPages,
                offset: page.offset,
                limit: page.limit,
                count: items.length,
                ...(hasMore && { hasMore: true }),
                ...(hasNext && { nextCursor: this.generateNextCursor(currentPage) }),
                ...(hasPrev && { prevCursor: this.generatePrevCursor(currentPage) }),
            };
        } else if (page.cursor !== undefined) {
            // Cursor-based pagination
            metadata.pagination = {
                type: 'cursor',
                total,
                count: items.length,
                cursor: page.cursor,
                ...(items.length > 0 && {
                    nextCursor: this.generateNextCursor(1), // cursor 기반에서는 페이지 개념 없음
                }),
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

    /**
     * 다음 커서 생성 (페이지 번호를 base64로 인코딩)
     */
    private static generateNextCursor(currentPage: number): string {
        try {
            const cursorData = { page: currentPage + 1 };
            return Buffer.from(JSON.stringify(cursorData)).toString('base64');
        } catch (_error) {
            return '';
        }
    }

    /**
     * 이전 커서 생성 (페이지 번호를 base64로 인코딩)
     */
    private static generatePrevCursor(currentPage: number): string {
        if (currentPage <= 1) return '';

        try {
            const cursorData = { page: currentPage - 1 };
            return Buffer.from(JSON.stringify(cursorData)).toString('base64');
        } catch (_error) {
            return '';
        }
    }

    /**
     * 표준 CRUD 응답 포맷
     */
    static formatResponse(
        data: any,
        metadata?: any,
        operation: string = 'index',
        includedRelations?: string[],
        queryParams?: CrudQueryParams, // 추가: 쿼리 파라미터에서 자동으로 include 추출
    ) {
        // includedRelations가 없으면 queryParams에서 추출
        const finalIncludedRelations = includedRelations || queryParams?.include;

        // 기본 메타데이터가 없는 경우 기본값 생성
        if (!metadata && Array.isArray(data)) {
            metadata = this.createPaginationMeta(
                data,
                data.length,
                queryParams?.page,
                operation,
                finalIncludedRelations,
                queryParams,
            );
        }

        // operation에 따라 적절한 카운트 필드 결정
        const isModifyOperation = ['create', 'update', 'delete', 'upsert'].includes(operation);

        return {
            data,
            metadata: metadata || {
                operation,
                timestamp: new Date().toISOString(),
                ...(isModifyOperation
                    ? { affectedCount: Array.isArray(data) ? data.length : 1 } // 생성/수정/삭제 작업
                    : { count: Array.isArray(data) ? data.length : 1 }), // 조회 작업
                ...(finalIncludedRelations &&
                    finalIncludedRelations.length > 0 && {
                        includedRelations: finalIncludedRelations,
                    }),
            },
            success: true,
        };
    }

    /**
     * 에러 응답 포맷 (통합 ErrorHandler 사용)
     */
    static formatError(
        message: string,
        code?: string,
        details?: any,
        operation: string = 'unknown',
        securityOptions?: ErrorSecurityOptions,
    ) {
        const error = new Error(message);
        (error as any).code = code;
        (error as any).meta = details;

        return ErrorHandler.handleError(error, {
            format: ErrorResponseFormat.CRUD,
            context: {
                operation,
                code: code || ERROR_CODES.UNKNOWN_ERROR,
            },
            security: securityOptions,
        });
    }

    /**
     * 에러 메시지 보안 처리 (구조적 접근법)
     */
    static sanitizePrismaError(message: string): string {
        // 1. 라이브러리별 에러 처리기 적용
        let sanitizedMessage = this.applyLibrarySpecificSanitizers(message);

        // 2. 일반적인 민감한 정보 제거
        sanitizedMessage = this.removeSensitiveInformation(sanitizedMessage);

        return sanitizedMessage;
    }

    /**
     * 라이브러리별 에러 처리기 적용
     */
    private static applyLibrarySpecificSanitizers(message: string): string {
        const sanitizers = [this.sanitizePrismaSpecificErrors];

        let result = message;
        for (const sanitizer of sanitizers) {
            result = sanitizer(result);
        }

        return result;
    }

    /**
     * Prisma 특화 에러 처리
     */
    private static sanitizePrismaSpecificErrors(message: string): string {
        // 단일 출처(@lib/http/errors/errorSanitizer)로 위임 — errorHandler 와 동일 규칙 공유.
        return sanitizePrismaMessage(message);
    }

    /**
     * 일반적인 민감한 정보 제거
     */
    private static removeSensitiveInformation(message: string): string {
        // 단일 출처(@lib/http/errors/errorSanitizer)로 위임 — errorHandler 와 동일 규칙 공유.
        return removeSensitiveInformation(message);
    }

    /**
     * 에러 상세 정보 보안 처리 (구조적 접근법)
     */
    static sanitizeDetails(details: any): any {
        if (!details || typeof details !== 'object') {
            return null;
        }

        // 라이브러리별 상세 정보 처리기
        const detailsSanitizers = [
            this.sanitizePrismaDetails,
            this.sanitizeSequelizeDetails,
            this.sanitizeMongooseDetails,
            this.sanitizeTypeORMDetails,
        ];

        let sanitizedDetails = { ...details };

        // 각 라이브러리별 처리기 적용
        for (const sanitizer of detailsSanitizers) {
            sanitizedDetails = sanitizer(sanitizedDetails);
        }

        // 일반적인 보안 처리 적용
        sanitizedDetails = this.applyGenericDetailsSecurity(sanitizedDetails);

        // 빈 객체인 경우 null 반환
        return Object.keys(sanitizedDetails).length > 0 ? sanitizedDetails : null;
    }

    /**
     * Prisma 상세 정보 보안 처리
     */
    private static sanitizePrismaDetails(details: any): any {
        const allowedPrismaFields = [
            'type',
            'field',
            'constraint',
            'table',
            'model',
            'operation',
            'count',
            'affected',
            'target',
        ];

        const sanitized: any = {};

        // Prisma 관련 필드만 허용
        for (const field of allowedPrismaFields) {
            if (details[field] !== undefined) {
                sanitized[field] = details[field];
            }
        }

        // Prisma 에러 코드 매핑
        if (details.code) {
            sanitized.errorCode = this.mapPrismaSpecificCodes(details.code);
        }

        // Prisma 메타 정보 처리
        if (details.meta && typeof details.meta === 'object') {
            sanitized.meta = this.sanitizePrismaMetaInfo(details.meta);
        }

        return sanitized;
    }

    /**
     * Prisma 메타 정보 보안 처리
     */
    private static sanitizePrismaMetaInfo(meta: any): any {
        const allowedMetaFields = [
            'target',
            'field_name',
            'constraint_type',
            'database_error',
            'table_name',
            'column_name',
        ];

        const sanitizedMeta: any = {};

        for (const field of allowedMetaFields) {
            if (meta[field] !== undefined) {
                // 민감한 정보 제거 후 추가
                sanitizedMeta[field] = this.sanitizeMetaValue(meta[field]);
            }
        }

        return Object.keys(sanitizedMeta).length > 0 ? sanitizedMeta : undefined;
    }

    /**
     * Sequelize 상세 정보 보안 처리
     */
    private static sanitizeSequelizeDetails(details: any): any {
        const allowedSequelizeFields = [
            'name',
            'message',
            'type',
            'sql',
            'errno',
            'sqlState',
            'index',
            'parent',
            'original',
            'fields',
        ];

        const sanitized: any = {};

        for (const field of allowedSequelizeFields) {
            if (details[field] !== undefined) {
                // SQL 쿼리는 민감한 정보 제거 후 추가
                if (field === 'sql') {
                    sanitized[field] = this.sanitizeSqlQuery(details[field]);
                } else {
                    sanitized[field] = details[field];
                }
            }
        }

        return sanitized;
    }

    /**
     * Mongoose 상세 정보 보안 처리
     */
    private static sanitizeMongooseDetails(details: any): any {
        const allowedMongooseFields = [
            'name',
            'message',
            'kind',
            'path',
            'value',
            'reason',
            'properties',
            'errors',
        ];

        const sanitized: any = {};

        for (const field of allowedMongooseFields) {
            if (details[field] !== undefined) {
                sanitized[field] = details[field];
            }
        }

        return sanitized;
    }

    /**
     * TypeORM 상세 정보 보안 처리
     */
    private static sanitizeTypeORMDetails(details: any): any {
        const allowedTypeORMFields = [
            'name',
            'message',
            'query',
            'parameters',
            'driverError',
            'length',
            'severity',
            'code',
            'detail',
            'hint',
            'position',
            'internalQuery',
            'where',
            'table',
            'constraint',
        ];

        const sanitized: any = {};

        for (const field of allowedTypeORMFields) {
            if (details[field] !== undefined) {
                // 쿼리 관련 필드는 민감한 정보 제거
                if (['query', 'internalQuery'].includes(field)) {
                    sanitized[field] = this.sanitizeSqlQuery(details[field]);
                } else {
                    sanitized[field] = details[field];
                }
            }
        }

        return sanitized;
    }

    /**
     * 일반적인 상세 정보 보안 처리
     */
    private static applyGenericDetailsSecurity(details: any): any {
        const sanitized = { ...details };

        // 민감한 필드 제거
        const sensitiveFields = [
            'password',
            'pwd',
            'token',
            'apiKey',
            'secret',
            'authorization',
            'connectionString',
            'host',
            'port',
            'username',
            'user',
            'stack',
            'stackTrace',
            'trace',
        ];

        for (const field of sensitiveFields) {
            delete sanitized[field];
        }

        // 중첩된 객체 처리
        Object.keys(sanitized).forEach((key) => {
            if (typeof sanitized[key] === 'object' && sanitized[key] !== null) {
                if (Array.isArray(sanitized[key])) {
                    // 배열인 경우: 각 요소 처리
                    sanitized[key] = sanitized[key].map((item: any) =>
                        typeof item === 'object' ? this.applyGenericDetailsSecurity(item) : item,
                    );
                } else {
                    // 객체인 경우: 재귀적 처리
                    sanitized[key] = this.applyGenericDetailsSecurity(sanitized[key]);
                }
            }
        });

        return sanitized;
    }

    /**
     * SQL 쿼리 민감한 정보 제거
     */
    private static sanitizeSqlQuery(sql: string): string {
        if (typeof sql !== 'string') {
            return sql;
        }

        // SQL에서 민감한 정보 패턴 제거
        const sqlPatterns = [
            /password\s*=\s*['"][^'"]*['"]/gi,
            /pwd\s*=\s*['"][^'"]*['"]/gi,
            /token\s*=\s*['"][^'"]*['"]/gi,
            /secret\s*=\s*['"][^'"]*['"]/gi,
            /'[^']*password[^']*'/gi,
            /"[^"]*password[^"]*"/gi,
        ];

        let sanitizedSql = sql;
        for (const pattern of sqlPatterns) {
            sanitizedSql = sanitizedSql.replace(pattern, '[REDACTED_SQL_VALUE]');
        }

        return sanitizedSql;
    }

    /**
     * 메타 값 민감한 정보 제거
     */
    private static sanitizeMetaValue(value: any): any {
        if (typeof value === 'string') {
            return this.removeSensitiveInformation(value);
        }

        if (typeof value === 'object' && value !== null) {
            return this.applyGenericDetailsSecurity(value);
        }

        return value;
    }

    /**
     * Prisma 특화 에러 코드 매핑
     *
     * 정규 맵(PRISMA_CANONICAL_ERROR_MAP, errorCodes.ts)을 단일 진실 공급원으로 사용한다.
     * 단, 정규 맵에서 의도적으로 제외된 P2030/P2031 은 이 소비자만의 고유 결과
     * (FULLTEXT_INDEX_NOT_FOUND / MONGODB_REPLICA_SET_REQUIRED)를 보존하기 위해
     * override 로 처리한다.
     */
    private static mapPrismaSpecificCodes(code: string): string {
        // per-consumer override: 정규 맵과 결과가 갈리는 코드 (behavior-preserving)
        if (code === 'P2030') return 'FULLTEXT_INDEX_NOT_FOUND';
        if (code === 'P2031') return 'MONGODB_REPLICA_SET_REQUIRED';

        return PRISMA_CANONICAL_ERROR_MAP[code]?.errorCode ?? code;
    }

    /**
     * 메시지 길이 제한 (public static으로 변경)
     */
    static truncateMessage(message: string, maxLength: number): string {
        if (message.length <= maxLength) {
            return message;
        }
        return message.substring(0, maxLength - 3) + '...';
    }
}

/**
 * JSON:API 변환 및 포맷팅을 위한 유틸리티 클래스
 */
export class JsonApiTransformer {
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
        } = options;
        const resourceId = id || item[primaryKey] || item.id || item.uuid || item._id;

        if (!resourceId) {
            throw new Error(`Cannot transform to JSON:API resource: missing ${primaryKey} field`);
        }

        // 기본 리소스 객체 생성
        const resource: JsonApiResource = {
            type: resourceType.toLowerCase(),
            id: String(resourceId),
        };

        // attributes와 relationships 분리
        const { attributes, relationships } = this.separateAttributesAndRelationships(
            item,
            primaryKey,
            fields,
            includeMerge,
            jsonFields,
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
                self: `${baseUrl}/${resourceId}`,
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
    ): JsonApiResource[] {
        return items.map((item) =>
            this.transformToResource(item, {
                resourceType,
                primaryKey,
                fields,
                baseUrl,
                includeMerge,
                jsonFields,
            }),
        );
    }

    /**
     * JSON:API 에러 응답 생성 (통합 ErrorHandler 사용)
     */
    static createJsonApiErrorResponse(
        error: any,
        options: {
            code?: string;
            status?: number;
            title?: string;
            source?: {
                pointer?: string;
                parameter?: string;
                header?: string;
            };
            securityOptions?: ErrorSecurityOptions;
        } = {},
    ): JsonApiErrorResponse {
        return ErrorHandler.handleError(error, {
            format: ErrorResponseFormat.JSON_API,
            context: {
                code: options.code || ERROR_CODES.INTERNAL_ERROR,
                status: options.status || 500,
                title: options.title,
                source: options.source,
            },
            security: options.securityOptions,
        });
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
    ): { attributes: Record<string, any>; relationships: Record<string, JsonApiRelationship> } {
        const attributes: Record<string, any> = {};
        const relationships: Record<string, JsonApiRelationship> = {};

        // 모든 필드를 복사 (primary key 제외)
        const allFields = { ...item };
        delete allFields[primaryKey];

        // primary key가 'id'가 아닌 경우 다른 기본 ID 필드들 제거
        if (primaryKey !== DEFAULT_PRIMARY_KEY) delete allFields.id;
        if (primaryKey !== 'uuid') delete allFields.uuid;
        if (primaryKey !== '_id') delete allFields._id;

        Object.keys(allFields).forEach((key) => {
            const value = allFields[key];

            // Sparse Fieldsets 적용 (fields가 지정된 경우)
            if (fields && !fields.includes(key)) {
                return; // 지정된 필드가 아니면 스킵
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
        } = options;

        // 현재 리소스 타입의 필드 제한
        const resourceFields = fields?.[resourceType.toLowerCase()];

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
            );
        } else {
            jsonApiData = this.transformToResource(data, {
                resourceType,
                primaryKey,
                fields: resourceFields,
                baseUrl,
                includeMerge,
                jsonFields,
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
     * 포함된 리소스(included) 생성
     */
    static createIncludedResources(
        data: any | any[],
        includeParams: string[],
        fieldsParams?: Record<string, string[]>,
        baseUrl?: string,
    ): JsonApiResource[] {
        const included: JsonApiResource[] = [];
        const processedResources = new Set<string>(); // 중복 방지

        const dataArray = Array.isArray(data) ? data : [data];

        dataArray.forEach((item) => {
            includeParams.forEach((includePath) => {
                this.extractIncludedResources(
                    item,
                    includePath,
                    included,
                    processedResources,
                    fieldsParams,
                    baseUrl,
                );
            });
        });

        return included;
    }

    /**
     * 중첩된 포함 리소스 추출
     */
    private static extractIncludedResources(
        item: any,
        includePath: string,
        included: JsonApiResource[],
        processedResources: Set<string>,
        fieldsParams?: Record<string, string[]>,
        baseUrl?: string,
    ): void {
        const pathParts = includePath.split('.');

        // 재귀적으로 중첩된 관계 처리
        this.processNestedIncludes(
            item,
            pathParts,
            0,
            included,
            processedResources,
            fieldsParams,
            baseUrl,
        );
    }

    /**
     * 중첩된 include 경로를 재귀적으로 처리
     * JSON:API 스펙에 맞게 실제 모델 타입을 추론하여 사용
     */
    private static processNestedIncludes(
        currentData: any,
        pathParts: string[],
        currentIndex: number,
        included: JsonApiResource[],
        processedResources: Set<string>,
        fieldsParams?: Record<string, string[]>,
        baseUrl?: string,
    ): void {
        if (currentIndex >= pathParts.length || !currentData) {
            return;
        }

        const relationName = pathParts[currentIndex];
        if (relationName === undefined) return; // 위 범위 검사로 도달 불가 — 타입 좁히기용
        const relationData = currentData[relationName];

        if (!relationData) {
            return;
        }

        const isArray = Array.isArray(relationData);
        const isLastPart = currentIndex === pathParts.length - 1;

        if (isArray) {
            relationData.forEach((relItem) => {
                if (!relItem) return;

                // 각 아이템에서 실제 모델 타입 추론
                const resourceType = this.inferResourceTypeFromData(relItem, relationName, true);
                const resourceFields = fieldsParams?.[resourceType];
                const resourceKey = `${resourceType}:${relItem.id || relItem.uuid || relItem._id}`;

                // 현재 레벨의 리소스를 included에 추가
                if (!processedResources.has(resourceKey)) {
                    processedResources.add(resourceKey);
                    included.push(
                        this.transformToResource(relItem, {
                            resourceType,
                            primaryKey: 'id',
                            fields: resourceFields,
                            baseUrl,
                        }),
                    );
                }

                // 마지막 부분이 아니면 재귀적으로 다음 레벨 처리
                if (!isLastPart) {
                    this.processNestedIncludes(
                        relItem,
                        pathParts,
                        currentIndex + 1,
                        included,
                        processedResources,
                        fieldsParams,
                        baseUrl,
                    );
                }
            });
        } else {
            // 단일 객체에서 실제 모델 타입 추론
            const resourceType = this.inferResourceTypeFromData(relationData, relationName, false);
            const resourceFields = fieldsParams?.[resourceType];
            const resourceKey = `${resourceType}:${relationData.id || relationData.uuid || relationData._id}`;

            // 현재 레벨의 리소스를 included에 추가
            if (!processedResources.has(resourceKey)) {
                processedResources.add(resourceKey);
                included.push(
                    this.transformToResource(relationData, {
                        resourceType,
                        primaryKey: 'id',
                        fields: resourceFields,
                        baseUrl,
                    }),
                );
            }

            // 마지막 부분이 아니면 재귀적으로 다음 레벨 처리
            if (!isLastPart) {
                this.processNestedIncludes(
                    relationData,
                    pathParts,
                    currentIndex + 1,
                    included,
                    processedResources,
                    fieldsParams,
                    baseUrl,
                );
            }
        }
    }
}
