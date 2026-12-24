import {
    syncSchemasFromAnalyzer,
    registerJsonApiErrorSchema,
} from '@lib/devtools/documentation/syncSchemas';
import {
    DocumentationGenerator,
    isDocumentationEnabled,
} from '@lib/devtools/documentation/documentationGenerator';
import {
    jsonApiBody,
    jsonApiCollectionResponse,
    jsonApiErrorResponse,
    jsonApiResponse,
} from '@lib/devtools/documentation/jsonApiHelpers';
import { prismaManager } from '@lib/data/database/prismaManager';
import { PrismaModelInfo } from '@lib/devtools/schema-api/crudSchemaTypes';
import { snapshotEnv } from '@tests/_setup/env-fixture';

const sampleModel: PrismaModelInfo = {
    name: 'User',
    fields: [
        {
            name: 'id',
            type: 'String',
            jsType: 'string',
            isOptional: false,
            isList: false,
            isId: true,
            isUnique: true,
            isReadOnly: false,
            isGenerated: true,
            isUpdatedAt: false,
        },
        {
            name: 'email',
            type: 'String',
            jsType: 'string',
            isOptional: false,
            isList: false,
            isId: false,
            isUnique: true,
            isReadOnly: false,
            isGenerated: false,
            isUpdatedAt: false,
        },
        {
            name: 'role',
            type: 'Role',
            jsType: 'Role',
            isOptional: false,
            isList: false,
            isId: false,
            isUnique: false,
            isReadOnly: false,
            isGenerated: false,
            isUpdatedAt: false,
        },
    ],
    relations: [],
    indexes: [],
    uniqueConstraints: [],
    primaryKey: { fields: ['id'] },
};

function createMockAnalyzer(models: PrismaModelInfo[], enums: Record<string, string[]> = {}) {
    return {
        getDatabaseName: () => 'default',
        getAllModels: () => models,
        getEnumValues: (name: string) => enums[name],
        isEnumType: (name: string) => name in enums,
    } as any;
}

describe('syncSchemas', () => {
    let restoreEnv: () => void;

    beforeEach(() => {
        restoreEnv = snapshotEnv();
        process.env.AUTO_DOCS = 'true';
        process.env.NODE_ENV = 'development';
        DocumentationGenerator.reset();
    });

    afterEach(() => {
        DocumentationGenerator.reset();
        restoreEnv();
    });

    describe('syncSchemasFromAnalyzer', () => {
        it('모델 이름으로 model 마다 3변형 스키마를 등록한다', () => {
            const analyzer = createMockAnalyzer([sampleModel]);
            syncSchemasFromAnalyzer(analyzer, 'default');

            const spec = DocumentationGenerator.generateOpenAPISpec();
            const schemas = spec.components?.schemas || {};
            expect(schemas).toHaveProperty('User');
            expect(schemas).toHaveProperty('UserAttributes');
            expect(schemas).toHaveProperty('UserRelationships');
        });

        it('enum 타입을 감지하고 별도 schema 로 등록한다', () => {
            const analyzer = createMockAnalyzer([sampleModel], { Role: ['ADMIN', 'USER'] });
            syncSchemasFromAnalyzer(analyzer, 'default');

            const spec = DocumentationGenerator.generateOpenAPISpec();
            const schemas = spec.components?.schemas || {};
            expect(schemas).toHaveProperty('Role');
            expect((schemas.Role as any).enum).toEqual(['ADMIN', 'USER']);
        });

        it('동일 model 이름이 두 번 등록되면 같은 키로 덮어쓴다 (충돌 없음)', () => {
            const analyzer1 = createMockAnalyzer([sampleModel]);
            const analyzer2 = createMockAnalyzer([sampleModel]);
            syncSchemasFromAnalyzer(analyzer1, 'default');
            syncSchemasFromAnalyzer(analyzer2, 'default');

            const spec = DocumentationGenerator.generateOpenAPISpec();
            expect(spec.components?.schemas?.User).toBeDefined();
        });

        it('AUTO_DOCS 가 비활성일 때 등록을 skip 한다', () => {
            process.env.AUTO_DOCS = 'false';
            const analyzer = createMockAnalyzer([sampleModel]);
            syncSchemasFromAnalyzer(analyzer, 'default');

            expect(() => DocumentationGenerator.generateOpenAPISpec()).toThrow(
                /Documentation is not enabled/,
            );
        });

        it('빈 model 배열일 때 어떤 스키마도 등록하지 않는다', () => {
            const analyzer = createMockAnalyzer([]);
            syncSchemasFromAnalyzer(analyzer, 'default');

            const spec = DocumentationGenerator.generateOpenAPISpec();
            expect(Object.keys(spec.components?.schemas || {})).toEqual([]);
        });
    });

    describe('registerJsonApiErrorSchema', () => {
        it('JsonApiError 스키마를 한 번 등록한다', () => {
            registerJsonApiErrorSchema();

            const spec = DocumentationGenerator.generateOpenAPISpec();
            const schemas = spec.components?.schemas || {};
            expect(schemas).toHaveProperty('JsonApiError');
            expect((schemas.JsonApiError as any).properties.errors).toBeDefined();
        });

        it('두 번 호출해도 idempotent (같은 내용 덮어쓰기)', () => {
            registerJsonApiErrorSchema();
            registerJsonApiErrorSchema();

            const spec = DocumentationGenerator.generateOpenAPISpec();
            expect(spec.components?.schemas?.JsonApiError).toBeDefined();
        });
    });

    describe('generateOpenAPISpec', () => {
        afterEach(() => jest.restoreAllMocks());

        // CRUD() 는 모델 이름을 'postTag' 와 'PostTag' 어느 쪽으로도 받는다.
        it.each(['postTag', 'PostTag', 'legacy_item', 'Legacy_item'])(
            "Schema API 가 꺼져 있어도 CRUD('%s') 문서의 $ref 가 모두 존재한다",
            (modelName) => {
                process.env.ENABLE_SCHEMA_API = 'false';
                const inlineSchema = `
enum Color {
  RED
  BLUE
}
model PostTag {
  id    String @id
  color Color
  items legacy_item[]
}
model legacy_item {
  id    String  @id
  tagId String
  tag   PostTag @relation(fields: [tagId], references: [id])
}
`;
                jest.spyOn(prismaManager, 'getAvailableDatabases').mockReturnValue([modelName]);
                jest.spyOn(prismaManager, 'getClientSync').mockReturnValue({
                    _engineConfig: { inlineSchema },
                });
                DocumentationGenerator.registerRoute({
                    method: 'GET',
                    path: '/tags',
                    contentType: 'jsonapi',
                    responses: { 200: jsonApiCollectionResponse(modelName) },
                });
                DocumentationGenerator.registerRoute({
                    method: 'PATCH',
                    path: '/tags/:id',
                    contentType: 'jsonapi',
                    parameters: { body: jsonApiBody(modelName, 'update') },
                    responses: {
                        200: jsonApiResponse(modelName, 200),
                        400: jsonApiErrorResponse(400),
                    },
                });

                const spec = DocumentationGenerator.generateOpenAPISpec();
                const refsIn = (value: unknown) =>
                    Array.from(
                        JSON.stringify(value).matchAll(/"#\/components\/schemas\/([^"]+)"/g),
                        (match) => match[1]!,
                    );
                expect(refsIn(spec.paths)).toHaveLength(5);
                const registered = Object.keys(spec.components?.schemas ?? {});
                expect(refsIn(spec).filter((name) => !registered.includes(name))).toEqual([]);
            },
        );

        it.each(['staging', 'test', 'production'])('NODE_ENV=%s 에서는 꺼져 있다', (nodeEnv) => {
            process.env.NODE_ENV = nodeEnv;
            expect(isDocumentationEnabled()).toBe(false);
        });
    });
});
