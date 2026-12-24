import { PrismaModelInfo } from '@lib/devtools/schema-api/crudSchemaTypes';
import {
    OpenApiSchema,
    OpenApiObjectSchema,
    OpenApiSchemaOrRef,
} from '@lib/devtools/documentation/openApiTypes';
import { isRequiredOnCreate } from '@lib/devtools/schema-api/prismaSchemaAnalyzer';
import { fieldToSchema } from '@lib/devtools/documentation/dmmfToOpenApi';

export interface AttributesOptions {
    databaseName?: string | undefined;
    /** 어디에 쓰이는 속성인가. 기본은 'create' */
    usage?: 'create' | 'update' | 'response' | undefined;
}

/**
 * JSON:API attributes schema — id 와 관계 필드를 제외한 모든 필드.
 * 기본값이 있거나 서버가 채우는 필드는 required 가 아니다. create 에서는 `relationships` 로도 줄 수 있는
 * 외래 키가 더 빠지고, update 는 바꿀 속성만 받으므로 required 가 없다.
 */
export function jsonApiAttributes(
    model: PrismaModelInfo,
    enumValuesByName: Map<string, string[]>,
    { databaseName, usage = 'create' }: AttributesOptions = {},
): OpenApiObjectSchema {
    const properties: Record<string, OpenApiSchemaOrRef> = {};
    const required: string[] = [];
    const suppliedByRelation = usage === 'create' ? linkableForeignKeys(model) : new Set<string>();

    const pkFields = new Set(model.primaryKey?.fields ?? []);

    for (const field of model.fields) {
        if (field.isId) continue;
        if (pkFields.has(field.name)) continue;
        if (field.relationName) continue;
        properties[field.name] = fieldToSchema(field, enumValuesByName, {
            databaseName,
            isResponse: usage === 'response',
        });
        if (
            usage !== 'update' &&
            isRequiredOnCreate(field) &&
            !suppliedByRelation.has(field.name)
        ) {
            required.push(field.name);
        }
    }

    const result: OpenApiObjectSchema = { type: 'object', properties };
    if (required.length > 0) result.required = required;
    return result;
}

/** `relationships` 로 줄 수 있는 외래 키. 서버는 기본 키가 한 필드인 모델만 id 로 연결한다. */
function linkableForeignKeys(model: PrismaModelInfo): Set<string> {
    return new Set(
        model.relations
            .filter((relation) => relation.targetPrimaryKey?.length === 1)
            .flatMap((relation) => relation.fields ?? []),
    );
}

/**
 * JSON:API relationships schema — 관계 필드만, 각 관계는 resource identifier 형식.
 * { data: { type: 'TargetModel', id: string } } (single)
 * 또는 { data: [{ type, id }, ...] } (list). 비울 수 있는 단일 관계는 data 가 null 일 수 있다.
 */
export function jsonApiRelationships(model: PrismaModelInfo): OpenApiObjectSchema {
    const properties: Record<string, OpenApiSchemaOrRef> = {};

    for (const rel of model.relations) {
        const isList = rel.type === 'one-to-many' || rel.type === 'many-to-many';
        const identifier: OpenApiSchema = {
            type: !isList && rel.isOptional ? ['object', 'null'] : 'object',
            required: ['type', 'id'],
            properties: {
                type: { type: 'string' },
                id: { type: 'string' },
            },
        };
        const dataSchema: OpenApiSchema = isList
            ? { type: 'array', items: identifier }
            : identifier;
        properties[rel.name] = {
            type: 'object',
            properties: { data: dataSchema },
        };
    }

    return { type: 'object', properties };
}

/**
 * JSON:API resource object schema — id/type/attributes/relationships 4 키.
 * type 의 값은 라우트 경로나 `resourceType` 옵션이 정하므로 모델만으로는 고정할 수 없다.
 */
export function jsonApiResource(
    model: PrismaModelInfo,
    enumValuesByName: Map<string, string[]>,
    databaseName?: string,
): OpenApiObjectSchema {
    const attributes = jsonApiAttributes(model, enumValuesByName, {
        databaseName,
        usage: 'response',
    });
    const relationships = jsonApiRelationships(model);

    const properties: Record<string, OpenApiSchemaOrRef> = {
        id: { type: 'string' },
        type: { type: 'string' },
        attributes,
    };
    if (Object.keys(relationships.properties).length > 0) {
        properties.relationships = relationships;
    }

    return {
        type: 'object',
        required: ['type', 'attributes'],
        properties,
    };
}

/**
 * JSON:API errors[] 응답 본문 schema — 모든 4xx/5xx 응답에 공통 사용.
 */
export function jsonApiErrorObject(): OpenApiObjectSchema {
    return {
        type: 'object',
        required: ['errors'],
        properties: {
            errors: {
                type: 'array',
                items: {
                    type: 'object',
                    required: ['status', 'code', 'title'],
                    properties: {
                        id: { type: 'string' },
                        status: { type: 'string' },
                        code: { type: 'string' },
                        title: { type: 'string' },
                        detail: { type: 'string' },
                        source: {
                            type: 'object',
                            properties: {
                                pointer: { type: 'string' },
                                parameter: { type: 'string' },
                                header: { type: 'string' },
                            },
                        },
                        meta: { type: 'object' },
                    },
                } as OpenApiSchema,
            },
        },
    };
}
