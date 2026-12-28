import { log } from '@ext/winston';
import { UUID_REGEX } from '@lib/crud/primaryKeyParsers';

export interface ValidationError {
    field: string;
    message: string;
    value?: any;
}

export interface ValidationResult {
    isValid: boolean;
    errors: ValidationError[];
    data?: any;
}

export type ValidatorType =
    | 'string'
    | 'number'
    | 'boolean'
    | 'array'
    | 'object'
    | 'email'
    | 'url'
    | 'uuid'
    | 'file'
    | 'binary'
    | 'buffer';

/**
 * 무엇을 검증하는가. `'response'` 는 서버가 만든 데이터라 세 가지가 다르다:
 * 값을 변환하지 않고(십진 문자열의 정밀도를 지킨다) 스키마와 타입이 다르면 알리기만 하며,
 * 빈 문자열은 (필수 필드에서도) 정상 값이고, `type: 'url'` 의 스킴을 제한하지 않는다.
 */
export type ValidationMode = 'request' | 'response';

/**
 * `enum` 과 `default` 에 적는 값. 넓은 타입 옆의 `''` 와 `0` 은 값의 제한이 아니다: 문맥에 리터럴 타입이
 * 있어야 TypeScript 가 `enum: ['a', 'b']` 를 `string[]` 로 넓히지 않고 `'a' | 'b'` 로 기억한다.
 */
export type EnumValue = '' | (string & {}) | 0 | (number & {}) | boolean | null | undefined;

export interface FieldSchema {
    type: ValidatorType;
    required?: boolean;
    /** 숫자는 값, 문자열·배열은 길이의 하한. */
    min?: number;
    /** 숫자는 값, 문자열·배열은 길이의 상한. */
    max?: number;
    /** 문자열·배열 길이의 하한. */
    minLength?: number;
    /** 문자열·배열 길이의 상한. */
    maxLength?: number;
    /** 값이 없을 때(undefined) 채울 값. `null` 과 빈 문자열은 보낸 값이므로 채우지 않는다. */
    default?: EnumValue | bigint | object;
    /** 변환 전 원래 값(문자열)에 적용한다. */
    pattern?: RegExp;
    /** 허용 값 목록. 배열 필드는 원소마다 검사한다. */
    enum?: readonly EnumValue[];
    custom?: (value: any) => boolean | string;
    /** `type: 'url'` 이 받을 스킴(콜론 없이). 기본은 http 와 https. */
    protocols?: string[];
    // File upload detection properties
    format?: string; // Format specification (e.g., 'binary', 'base64')
    contentType?: string; // Content-Type header for file uploads
    mediaType?: string; // MIME type specification
    /** `type: 'object'` 의 하위 필드. 지정하면 하위 필드까지 검증하고 선언한 것만 남긴다. */
    properties?: { [key: string]: FieldSchema };
    /**
     * `type: 'array'` 의 원소. 지정하면 원소마다 검증한다. `null` 원소는 여기에 `required: false` 를
     * 적었을 때만 받는다.
     */
    items?: FieldSchema;
    example?: any; // Example value for documentation and validation
    description?: string; // Human-readable description for documentation
    /** 검증 오류에 값을 싣지 않는다. */
    sensitive?: boolean;
    /** 검증 오류에 값을 싣지 않는다. */
    confidential?: boolean;
}

export interface Schema {
    [key: string]: FieldSchema;
}

const REDACTED = '[REDACTED]';
/** 배열 하나에서 모으는 원소 오류의 상한. 큰 배열 하나가 오류 수십만 개를 만들지 않게 한다. */
const MAX_ITEM_ERRORS = 20;
/** RFC 5321 의 주소 길이 상한. 정규식보다 먼저 자른다. */
const MAX_EMAIL_LENGTH = 254;
/** 도메인 라벨에서 점을 빼 역추적이 겹치지 않게 한다(입력 길이에 선형). */
const EMAIL_REGEX = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
/** 10진수 전체 일치. `5abc` · `0x1F` · `Infinity` 를 받지 않는다. */
const DECIMAL_REGEX = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const DEFAULT_URL_PROTOCOLS = ['http', 'https'];
/** 빈 문자열이 올바른 값일 수 없는 타입. */
const TYPES_REJECTING_EMPTY = new Set<ValidatorType>(['email', 'uuid', 'url', 'number', 'boolean']);

function rejectsEmpty(schema: FieldSchema): boolean {
    return (
        TYPES_REJECTING_EMPTY.has(schema.type) ||
        schema.enum !== undefined ||
        schema.pattern !== undefined ||
        schema.properties !== undefined ||
        schema.items !== undefined
    );
}

/** 이 필드나 하위 필드가 비공개로 표시됐는가. */
function isPrivate(schema: FieldSchema, seen = new Set<FieldSchema>()): boolean {
    // 트리처럼 자기 자신을 품은 스키마에서 끝없이 돌지 않게 한다.
    if (seen.has(schema)) return false;
    seen.add(schema);
    return (
        schema.sensitive === true ||
        schema.confidential === true ||
        Object.values(schema.properties ?? {}).some((field) => isPrivate(field, seen)) ||
        (schema.items !== undefined && isPrivate(schema.items, seen))
    );
}

/** JSON 을 읽을 때 이미 반올림됐거나(안전 범위 밖 정수) `Infinity` 가 된 수. */
function hasLostPrecision(value: number | undefined): boolean {
    return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
}

/** 문자열을 숫자로. 숫자가 아니거나 정밀도를 잃는 정수면 undefined. */
function toNumber(value: unknown): number | undefined {
    if (typeof value === 'number') return Number.isNaN(value) ? undefined : value;
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    if (!DECIMAL_REGEX.test(text)) return undefined;
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) return undefined;
    return /^[+-]?\d+$/.test(text) && !Number.isSafeInteger(parsed) ? undefined : parsed;
}

function toBoolean(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') return value;
    if (typeof value !== 'string') return undefined;
    const text = value.trim().toLowerCase();
    return text === 'true' ? true : text === 'false' ? false : undefined;
}

function isValidUrl(value: unknown, protocols: string[] | undefined): boolean {
    if (typeof value !== 'string') return false;
    try {
        const { protocol } = new URL(value);
        return protocols === undefined || protocols.includes(protocol.slice(0, -1));
    } catch {
        return false;
    }
}

function isFileValue(value: any): boolean {
    return (
        typeof value === 'string' ||
        Buffer.isBuffer(value) ||
        (typeof value === 'object' && ['File', 'Blob'].includes(value.constructor?.name))
    );
}

/** 이미 알린 응답 필드. 목록 응답의 원소마다, 요청마다 같은 경고를 쌓지 않는다. */
const reportedMismatches = new WeakSet<FieldSchema>();

function reportMismatch(fieldName: string, schema: FieldSchema, value: unknown): void {
    if (reportedMismatches.has(schema)) return;
    reportedMismatches.add(schema);
    log.Warn(
        `Response field ${fieldName} is declared as ${schema.type} but the handler returned a ${typeof value}; sent unchanged`,
    );
}

/** 배열 원소에서 빠진 필드를 이미 알린 스키마. */
const reportedItemExtras = new WeakSet<Schema>();

/** 객체나 배열을 비공개로 표시했으면 안의 값도 싣지 않는다. */
function hideNested(schema: FieldSchema, errors: ValidationError[]): ValidationError[] {
    return schema.sensitive === true || schema.confidential === true
        ? errors.map((error) => ({ ...error, value: REDACTED }))
        : errors;
}

export class Validator {
    /**
     * 필드 하나를 검증한다. 돌려주는 `value` 는 요청이면 변환을 마친 값, 응답이면 원래 값이며,
     * `undefined` 면 결과에 넣지 않는다.
     */
    private static validateField(
        original: any,
        fieldName: string,
        schema: FieldSchema,
        mode: ValidationMode,
        isItem = false,
    ): { errors: ValidationError[]; value?: any } {
        const fail = (message: string): { errors: ValidationError[] } => ({
            errors: [
                {
                    field: fieldName,
                    message,
                    value: isPrivate(schema) ? REDACTED : original,
                },
            ],
        });

        if (original === undefined && schema.default !== undefined) {
            // 객체·배열 기본값을 요청끼리 공유하지 않도록 복사한다.
            return { errors: [], value: structuredClone(schema.default) };
        }
        if (original === undefined || original === null) {
            return schema.required
                ? fail(`${fieldName} is required`)
                : { errors: [], value: original };
        }
        if (original === '') {
            if (mode === 'response') return { errors: [], value: original };
            if (schema.required) return fail(`${fieldName} is required`);
            // 선택 필드의 빈 문자열은 "이 필드를 비운다" 는 값이다 — 단 빈 값이 있을 수 없는 필드는 거절한다.
            // 배열의 원소는 비울 필드가 아니므로 문자열이면 아래 규칙을 모두 거치고, 나머지는 거절한다.
            if (isItem ? schema.type !== 'string' : rejectsEmpty(schema)) {
                return fail(`${fieldName} must not be empty`);
            }
            if (!isItem) return { errors: [], value: original };
        }

        // 타입 검증과 변환
        let value = original;
        switch (schema.type) {
            case 'string':
                if (typeof value !== 'string') return fail(`${fieldName} must be a string`);
                break;
            case 'number':
                value = toNumber(value);
                if (mode === 'request' && typeof original === 'number' && hasLostPrecision(value)) {
                    value = undefined;
                }
                if (value === undefined) return fail(`${fieldName} must be a number`);
                break;
            case 'boolean':
                value = toBoolean(value);
                if (value === undefined) return fail(`${fieldName} must be a boolean`);
                break;
            case 'array':
                if (!Array.isArray(value)) return fail(`${fieldName} must be an array`);
                break;
            case 'object': {
                if (typeof value !== 'object' || Array.isArray(value)) {
                    return fail(`${fieldName} must be an object`);
                }
                if (schema.properties) {
                    const nested = this.validateFields(
                        value,
                        schema.properties,
                        mode,
                        `${fieldName}.`,
                    );
                    if (nested.errors.length > 0) {
                        return { errors: hideNested(schema, nested.errors) };
                    }
                    value = nested.data;
                }
                break;
            }
            case 'email':
                if (
                    typeof value !== 'string' ||
                    value.length > MAX_EMAIL_LENGTH ||
                    !EMAIL_REGEX.test(value)
                ) {
                    return fail(`${fieldName} must be a valid email`);
                }
                break;
            case 'uuid':
                if (typeof value !== 'string' || !UUID_REGEX.test(value)) {
                    return fail(`${fieldName} must be a valid UUID`);
                }
                break;
            case 'url': {
                const protocols =
                    schema.protocols ?? (mode === 'request' ? DEFAULT_URL_PROTOCOLS : undefined);
                if (!isValidUrl(value, protocols)) {
                    return fail(`${fieldName} must be a valid URL`);
                }
                break;
            }
            case 'file':
            case 'binary':
            case 'buffer':
                // 파일은 보통 미들웨어(multer)가 다룬다. 여기서는 경로 문자열이나 Buffer/File 인지만 본다.
                if (!isFileValue(value)) {
                    return fail(`${fieldName} must be a valid file, buffer, or file path`);
                }
                break;
        }

        // 길이 검증 (string, array)
        if (typeof value === 'string' || Array.isArray(value)) {
            const min = Math.max(schema.min ?? 0, schema.minLength ?? 0);
            const max = Math.min(schema.max ?? Infinity, schema.maxLength ?? Infinity);
            if (value.length < min) {
                return fail(`${fieldName} must be at least ${min} characters/items`);
            }
            if (value.length > max) {
                return fail(`${fieldName} must be at most ${max} characters/items`);
            }
        }

        // 원소 검증 — 길이를 넘은 배열은 원소를 보기 전에 거절했다.
        if (schema.items && Array.isArray(value)) {
            const checked = this.validateItems(value, fieldName, schema.items, mode);
            if (checked.errors.length > 0) return { errors: hideNested(schema, checked.errors) };
            value = checked.value;
        }

        // 숫자 범위 검증
        if (typeof value === 'number') {
            if (schema.min !== undefined && value < schema.min) {
                return fail(`${fieldName} must be at least ${schema.min}`);
            }
            if (schema.max !== undefined && value > schema.max) {
                return fail(`${fieldName} must be at most ${schema.max}`);
            }
        }

        // 패턴 검증 — 변환 전 원래 값에. g/y 플래그의 상태를 매번 되돌린다.
        if (schema.pattern && (typeof original === 'string' || typeof original === 'number')) {
            schema.pattern.lastIndex = 0;
            const matched = schema.pattern.test(String(original));
            schema.pattern.lastIndex = 0;
            if (!matched) return fail(`${fieldName} does not match required pattern`);
        }

        // Enum 검증
        const allowed: readonly unknown[] | undefined = schema.enum;
        if (allowed) {
            const candidates: unknown[] = Array.isArray(value) ? value : [value];
            if (!candidates.every((item) => allowed.includes(item))) {
                return fail(`${fieldName} must be one of: ${allowed.join(', ')}`);
            }
        }

        // 커스텀 검증
        if (schema.custom) {
            const customResult = schema.custom(value);
            if (typeof customResult === 'string') return fail(customResult);
            if (customResult === false) return fail(`${fieldName} failed custom validation`);
        }

        const converted = schema.type === 'number' || schema.type === 'boolean';
        if (mode === 'response' && converted && typeof original !== schema.type) {
            reportMismatch(fieldName, schema, original);
            return { errors: [], value: original };
        }
        return { errors: [], value };
    }

    private static validateItems(
        list: any[],
        fieldName: string,
        items: FieldSchema,
        mode: ValidationMode,
    ): { errors: ValidationError[]; value: any[] } {
        const errors: ValidationError[] = [];
        const value: any[] = [];
        for (const [index, item] of list.entries()) {
            const path = `${fieldName}[${index}]`;
            if ((item === undefined || item === null) && items.required !== false) {
                errors.push({ field: path, message: `${path} is required`, value: item });
            } else {
                const result = this.validateField(item, path, items, mode, true);
                errors.push(...result.errors);
                value.push(result.value);
            }
            if (errors.length >= MAX_ITEM_ERRORS) break;
        }
        return { errors, value };
    }

    /** 스키마에 선언한 필드만 검증해 모은다. 선언하지 않은 필드는 결과에 넣지 않고 알린다. */
    private static validateFields(
        data: any,
        schema: Schema,
        mode: ValidationMode,
        prefix = '',
    ): { errors: ValidationError[]; data: Record<string, any> } {
        const source = data ?? {};
        const errors: ValidationError[] = [];
        const validated: Record<string, any> = {};

        for (const [name, fieldSchema] of Object.entries(schema)) {
            const raw = Object.prototype.hasOwnProperty.call(source, name)
                ? source[name]
                : undefined;
            const result = this.validateField(raw, `${prefix}${name}`, fieldSchema, mode);
            errors.push(...result.errors);
            if (result.value !== undefined) validated[name] = result.value;
        }

        const extra = Object.keys(source).filter(
            (key) => !Object.prototype.hasOwnProperty.call(schema, key),
        );
        // 배열이면 원소마다 같은 경고가 나오므로 스키마마다 한 번만 알린다.
        const isItem = prefix.includes('[');
        if (extra.length > 0 && !(isItem && reportedItemExtras.has(schema))) {
            if (isItem) reportedItemExtras.add(schema);
            const names = extra.map((key) => `${prefix}${key}`).join(', ');
            // 응답에서 빠진 필드는 핸들러와 스키마가 어긋났다는 뜻이라 경고로 남긴다.
            if (mode === 'response') log.Warn(`Response fields not in schema removed: ${names}`);
            else if (process.env.NODE_ENV !== 'production')
                log.Debug(`Extra fields ignored: ${names}`);
        }

        return { errors, data: validated };
    }

    static validate(data: any, schema: Schema, mode: ValidationMode = 'request'): ValidationResult {
        const result = this.validateFields(data, schema, mode);
        const isValid = result.errors.length === 0;
        return { isValid, errors: result.errors, data: isValid ? result.data : undefined };
    }

    static validateBody(data: any, schema: Schema): ValidationResult {
        return this.validate(data, schema);
    }

    static validateQuery(data: any, schema: Schema): ValidationResult {
        return this.validate(data, schema);
    }

    static validateParams(data: any, schema: Schema): ValidationResult {
        return this.validate(data, schema);
    }
}
