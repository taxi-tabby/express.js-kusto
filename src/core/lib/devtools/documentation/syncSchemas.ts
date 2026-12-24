import { PrismaSchemaAnalyzer } from '@lib/devtools/schema-api/prismaSchemaAnalyzer';
import { PrismaModelInfo } from '@lib/devtools/schema-api/crudSchemaTypes';
import {
    DocumentationGenerator,
    isDocumentationEnabled,
} from '@lib/devtools/documentation/documentationGenerator';
import {
    jsonApiResource,
    jsonApiAttributes,
    jsonApiRelationships,
    jsonApiErrorObject,
} from '@lib/devtools/documentation/jsonApiSchemas';
import { schemaName } from '@lib/devtools/documentation/componentNames';
import { OpenApiSchemaOrRef } from '@lib/devtools/documentation/openApiTypes';
import { enumToOpenApi } from '@lib/devtools/documentation/dmmfToOpenApi';
import { prismaManager } from '@lib/data/database/prismaManager';
import { log } from '@ext/winston';

/**
 * 분석기 1개 → 모든 model 의 JSON:API 4변형 + enum 들을
 * DocumentationGenerator.registerSchema 로 등록.
 *
 * 이름은 `CRUD()` 의 $ref 와 같은 규칙(`componentNames`)으로 정한다.
 * AUTO_DOCS off / 개발 외 환경 에서는 즉시 return.
 */
export function syncSchemasFromAnalyzer(
    analyzer: PrismaSchemaAnalyzer,
    databaseName: string,
): void {
    if (!isEnabled()) return;

    const models = analyzer.getAllModels();
    const enumValuesByName = collectEnumValues(analyzer, models);

    const register = (name: string, schema: OpenApiSchemaOrRef): void =>
        DocumentationGenerator.registerSchema(name, schema, databaseName);

    for (const [enumName, values] of enumValuesByName) {
        register(enumName, enumToOpenApi(enumName, values));
    }

    for (const model of models) {
        const name = schemaName(model.name);
        register(name, jsonApiResource(model, enumValuesByName, databaseName));
        register(
            `${name}Attributes`,
            jsonApiAttributes(model, enumValuesByName, { databaseName, usage: 'create' }),
        );
        register(
            `${name}AttributesUpdate`,
            jsonApiAttributes(model, enumValuesByName, { databaseName, usage: 'update' }),
        );
        register(`${name}Relationships`, jsonApiRelationships(model));
    }

    log.Debug('Documentation schemas synced', {
        databaseName,
        modelCount: models.length,
        enumCount: enumValuesByName.size,
    });
}

/** 연결된 모든 데이터베이스의 schema 를 등록한다. Schema API 가 꺼져 있어도 동작한다. */
export function syncConnectedDatabases(): void {
    for (const databaseName of prismaManager.getAvailableDatabases()) {
        const client = prismaManager.getClientSync(databaseName);
        syncSchemasFromAnalyzer(
            PrismaSchemaAnalyzer.getInstance(client, databaseName),
            databaseName,
        );
        registerJsonApiErrorSchema();
    }
}

/**
 * 공통 JSON:API errors[] 응답 본문 schema 등록.
 * Idempotent — 여러 번 호출해도 같은 내용 덮어쓰기.
 */
export function registerJsonApiErrorSchema(): void {
    if (!isEnabled()) return;
    DocumentationGenerator.registerSchema('JsonApiError', jsonApiErrorObject());
}

function isEnabled(): boolean {
    // 문서 활성화 판정은 DocumentationGenerator 의 단일 캐논 헬퍼로 위임 (중복 제거)
    return isDocumentationEnabled();
}

function collectEnumValues(
    analyzer: PrismaSchemaAnalyzer,
    models: PrismaModelInfo[],
): Map<string, string[]> {
    const map = new Map<string, string[]>();

    for (const model of models) {
        for (const field of model.fields) {
            if (analyzer.isEnumType(field.type) && !map.has(field.type)) {
                const values = analyzer.getEnumValues(field.type);
                if (Array.isArray(values) && values.length > 0) {
                    map.set(field.type, values);
                }
            }
        }
    }
    return map;
}
