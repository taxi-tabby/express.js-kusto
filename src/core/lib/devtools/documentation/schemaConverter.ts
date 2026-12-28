import { FieldSchema, Schema, ValidatorType } from '@lib/http/validation/validator';
import { OpenApiSchema, OpenApiObjectSchema } from '@lib/devtools/documentation/openApiTypes';

const KNOWN_TYPES: ReadonlySet<ValidatorType> = new Set([
    'string',
    'number',
    'boolean',
    'array',
    'object',
    'email',
    'url',
    'uuid',
    'file',
    'binary',
    'buffer',
]);

/**
 * validator.ts 의 FieldSchema 한 개를 OpenAPI 3.1 schema 로 변환한다.
 * 알 수 없는 type 은 fail-fast (throw).
 */
export function fieldToOpenApi(
    field: FieldSchema,
    parents: readonly FieldSchema[] = [],
): OpenApiSchema {
    if (!KNOWN_TYPES.has(field.type)) {
        throw new Error(`Unknown FieldSchema type: ${String(field.type)}`);
    }

    const result: OpenApiSchema = {};

    switch (field.type) {
        case 'string':
            result.type = 'string';
            break;
        case 'email':
            result.type = 'string';
            result.format = 'email';
            break;
        case 'url':
            result.type = 'string';
            result.format = 'uri';
            break;
        case 'uuid':
            result.type = 'string';
            result.format = 'uuid';
            break;
        case 'file':
        case 'binary':
        case 'buffer':
            result.type = 'string';
            result.format = 'binary';
            break;
        case 'number':
            result.type = 'number';
            break;
        case 'boolean':
            result.type = 'boolean';
            break;
        case 'array':
            result.type = 'array';
            break;
        case 'object':
            result.type = 'object';
            break;
    }

    // 자기 자신을 품은 스키마(트리)는 안쪽을 다시 펼치지 않는다.
    const repeated = parents.includes(field);
    const path = [...parents, field];

    if (field.type === 'object' && field.properties && !repeated) {
        const { properties, required } = schemaToOpenApi(field.properties, path);
        result.properties = properties;
        if (required) result.required = required;
    }

    if (field.type === 'array' && field.items && !repeated) {
        result.items = fieldToOpenApi(field.items, path);
    }

    // min/max 는 숫자면 값, 문자열·배열이면 길이다. minLength/maxLength 는 언제나 길이다.
    const isNumber = result.type === 'number';
    if (isNumber && field.min !== undefined) result.minimum = field.min;
    if (isNumber && field.max !== undefined) result.maximum = field.max;
    const minLength = field.minLength ?? field.min;
    const maxLength = field.maxLength ?? field.max;
    if (result.type === 'string') {
        if (minLength !== undefined) result.minLength = minLength;
        if (maxLength !== undefined) result.maxLength = maxLength;
    } else if (result.type === 'array') {
        if (minLength !== undefined) result.minItems = minLength;
        if (maxLength !== undefined) result.maxItems = maxLength;
    }

    if (field.enum !== undefined) {
        // 배열 필드의 enum 은 원소마다 검사한다.
        if (result.type === 'array') result.items = { ...result.items, enum: [...field.enum] };
        else result.enum = [...field.enum];
    }
    if (field.description !== undefined) result.description = field.description;
    if (field.pattern !== undefined) result.pattern = field.pattern.source;
    if (field.example !== undefined) result.example = field.example;

    return result;
}

/**
 * validator.ts 의 Schema (필드명 → FieldSchema 매핑) 를 OpenAPI 3.1 object schema 로 변환한다.
 */
export function schemaToOpenApi(
    schema: Schema,
    parents: readonly FieldSchema[] = [],
): OpenApiObjectSchema {
    const properties: Record<string, OpenApiSchema> = {};
    const required: string[] = [];

    for (const [name, field] of Object.entries(schema)) {
        properties[name] = fieldToOpenApi(field, parents);
        if (field.required) required.push(name);
    }

    const result: OpenApiObjectSchema = { type: 'object', properties };
    if (required.length > 0) result.required = required;
    return result;
}
