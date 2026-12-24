import { PrismaFieldMetadata } from '@lib/devtools/schema-api/crudSchemaTypes';
import { OpenApiSchema, OpenApiSchemaOrRef } from '@lib/devtools/documentation/openApiTypes';
import { componentRef } from '@lib/devtools/documentation/componentNames';
import { log } from '@ext/winston';

export interface FieldSchemaOptions {
    /** enum 을 등록한 데이터베이스 */
    databaseName?: string | undefined;
    /** 서버가 내보내는 값인가 */
    isResponse?: boolean | undefined;
}

/**
 * Prisma 스칼라 타입 → OpenAPI type / format.
 */
function prismaTypeToOpenApi(prismaType: string, isResponse: boolean): OpenApiSchema {
    switch (prismaType) {
        case 'String':
            return { type: 'string' };
        case 'Int':
            return { type: 'integer', format: 'int32' };
        case 'BigInt':
            // 직렬화기는 정밀도를 잃지 않게 문자열로 보내고, 요청은 정수도 받는다.
            return { type: isResponse ? 'string' : ['string', 'integer'], format: 'int64' };
        case 'Float':
            return { type: 'number', format: 'float' };
        case 'Decimal':
            return { type: 'string', format: 'decimal' };
        case 'Boolean':
            return { type: 'boolean' };
        case 'DateTime':
            return { type: 'string', format: 'date-time' };
        case 'Json':
            // 객체뿐 아니라 배열 · 문자열 · 숫자 · null 도 담는다.
            return {};
        case 'Bytes':
            return { type: 'string', format: 'byte' };
        default:
            // enum 또는 알 수 없는 타입 — 호출자가 enum 별도 등록을 가정
            return { type: 'string' };
    }
}

/**
 * 단일 필드 → OpenAPI schema. 관계 필드는 호출자가 미리 걸러야 함.
 * isOptional 시 type union (T | null) 으로 표현 (OpenAPI 3.1 / JSON Schema 2020-12).
 * isList 시 array wrapper.
 */
export function fieldToSchema(
    field: PrismaFieldMetadata,
    enumValuesByName: Map<string, string[]>,
    { databaseName, isResponse = false }: FieldSchemaOptions = {},
): OpenApiSchemaOrRef {
    if (enumValuesByName.has(field.type)) {
        const ref = componentRef(field.type, databaseName);
        if (field.isList) return { type: 'array', items: ref };
        return field.isOptional ? { anyOf: [ref, { type: 'null' }] } : ref;
    }

    let schema = prismaTypeToOpenApi(field.type, isResponse);

    if (field.isList) {
        schema = { type: 'array', items: schema };
    }

    if (field.isOptional) {
        // type union 으로 nullable 표현. type 이 없는 Json 은 이미 null 도 받는다.
        const currentType = schema.type;
        if (Array.isArray(currentType)) {
            schema = { ...schema, type: [...currentType, 'null'] };
        } else if (typeof currentType === 'string') {
            schema = { ...schema, type: [currentType, 'null'] };
        }
    }

    if (field.documentation) schema.description = field.documentation;

    return schema;
}

/**
 * Enum 값 배열 → OpenAPI string enum schema.
 */
export function enumToOpenApi(name: string, values: string[]): OpenApiSchema {
    if (values.length === 0) {
        log.warn('Enum has no values', { enumName: name });
        return { type: 'string' };
    }
    return { type: 'string', enum: values };
}
