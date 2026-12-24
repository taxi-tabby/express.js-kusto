import {
    jsonApiResource,
    jsonApiAttributes,
    jsonApiRelationships,
    jsonApiErrorObject,
} from '@lib/devtools/documentation/jsonApiSchemas';
import { PrismaModelInfo } from '@lib/devtools/schema-api/crudSchemaTypes';

const sampleModel: PrismaModelInfo = {
    name: 'Post',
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
            name: 'title',
            type: 'String',
            jsType: 'string',
            isOptional: false,
            isList: false,
            isId: false,
            isUnique: false,
            isReadOnly: false,
            isGenerated: false,
            isUpdatedAt: false,
        },
        {
            name: 'body',
            type: 'String',
            jsType: 'string',
            isOptional: true,
            isList: false,
            isId: false,
            isUnique: false,
            isReadOnly: false,
            isGenerated: false,
            isUpdatedAt: false,
        },
        {
            name: 'author',
            type: 'User',
            jsType: 'User',
            isOptional: false,
            isList: false,
            isId: false,
            isUnique: false,
            isReadOnly: false,
            isGenerated: false,
            isUpdatedAt: false,
            relationName: 'PostAuthor',
            relationFromFields: ['authorId'],
            relationToFields: ['id'],
        },
    ],
    relations: [
        {
            name: 'author',
            type: 'many-to-one',
            model: 'User',
            fields: ['authorId'],
            references: ['id'],
        },
    ],
    indexes: [],
    uniqueConstraints: [],
    primaryKey: { fields: ['id'] },
};

describe('jsonApiSchemas', () => {
    describe('jsonApiAttributes', () => {
        it('관계 필드와 id 를 제외한 attributes schema 를 만든다', () => {
            const schema = jsonApiAttributes(sampleModel, new Map());
            expect(schema.type).toBe('object');
            expect((schema as any).properties).toHaveProperty('title');
            expect((schema as any).properties).toHaveProperty('body');
            expect((schema as any).properties).not.toHaveProperty('id');
            expect((schema as any).properties).not.toHaveProperty('author');
        });

        it('isId 가 false 라도 primaryKey.fields 에 포함된 필드는 제외된다 (Prisma 7 호환)', () => {
            const noIsIdModel: PrismaModelInfo = {
                ...sampleModel,
                fields: [
                    {
                        name: 'id',
                        type: 'String',
                        jsType: 'string',
                        isOptional: false,
                        isList: false,
                        isId: false,
                        isUnique: true,
                        isReadOnly: false,
                        isGenerated: true,
                        isUpdatedAt: false,
                    },
                    {
                        name: 'title',
                        type: 'String',
                        jsType: 'string',
                        isOptional: false,
                        isList: false,
                        isId: false,
                        isUnique: false,
                        isReadOnly: false,
                        isGenerated: false,
                        isUpdatedAt: false,
                    },
                ],
                primaryKey: { fields: ['id'] },
            };
            const schema = jsonApiAttributes(noIsIdModel, new Map());
            expect((schema as any).properties).not.toHaveProperty('id');
            expect((schema as any).properties).toHaveProperty('title');
        });

        it('primaryKey.fields 가 복합키일 때 모든 PK 필드가 제외된다', () => {
            const composite: PrismaModelInfo = {
                ...sampleModel,
                fields: [
                    {
                        name: 'tenantId',
                        type: 'String',
                        jsType: 'string',
                        isOptional: false,
                        isList: false,
                        isId: false,
                        isUnique: false,
                        isReadOnly: false,
                        isGenerated: false,
                        isUpdatedAt: false,
                    },
                    {
                        name: 'userId',
                        type: 'String',
                        jsType: 'string',
                        isOptional: false,
                        isList: false,
                        isId: false,
                        isUnique: false,
                        isReadOnly: false,
                        isGenerated: false,
                        isUpdatedAt: false,
                    },
                    {
                        name: 'role',
                        type: 'String',
                        jsType: 'string',
                        isOptional: false,
                        isList: false,
                        isId: false,
                        isUnique: false,
                        isReadOnly: false,
                        isGenerated: false,
                        isUpdatedAt: false,
                    },
                ],
                primaryKey: { fields: ['tenantId', 'userId'] },
            };
            const schema = jsonApiAttributes(composite, new Map());
            expect((schema as any).properties).not.toHaveProperty('tenantId');
            expect((schema as any).properties).not.toHaveProperty('userId');
            expect((schema as any).properties).toHaveProperty('role');
        });

        it('primaryKey 자체가 없을 때 isId 가 true 인 필드만 제외된다', () => {
            const onlyIsId: PrismaModelInfo = {
                ...sampleModel,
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
                        name: 'name',
                        type: 'String',
                        jsType: 'string',
                        isOptional: false,
                        isList: false,
                        isId: false,
                        isUnique: false,
                        isReadOnly: false,
                        isGenerated: false,
                        isUpdatedAt: false,
                    },
                ],
                primaryKey: undefined,
            };
            const schema = jsonApiAttributes(onlyIsId, new Map());
            expect((schema as any).properties).not.toHaveProperty('id');
            expect((schema as any).properties).toHaveProperty('name');
        });
    });

    describe('jsonApiRelationships', () => {
        it('관계만 모은 schema 를 만들고 각 관계는 JSON:API resource identifier 형식이다', () => {
            const schema = jsonApiRelationships(sampleModel);
            expect(schema.type).toBe('object');
            const props = (schema as any).properties;
            expect(props).toHaveProperty('author');
            expect(props.author.type).toBe('object');
            expect(props.author.properties.data.properties.type.type).toBe('string');
            expect(props.author.properties.data.properties.id.type).toBe('string');
        });

        it('관계가 없는 모델일 때 빈 properties 를 가진 object schema 를 반환한다', () => {
            const noRel: PrismaModelInfo = {
                ...sampleModel,
                fields: sampleModel.fields.filter((f) => !f.relationName),
                relations: [],
            };
            const schema = jsonApiRelationships(noRel);
            expect((schema as any).properties).toEqual({});
        });
    });

    describe('jsonApiResource', () => {
        it('id/type/attributes/relationships 4 키를 가진 schema 를 만든다', () => {
            const schema = jsonApiResource(sampleModel, new Map());
            expect((schema as any).properties).toHaveProperty('id');
            expect((schema as any).properties).toHaveProperty('type');
            expect((schema as any).properties).toHaveProperty('attributes');
            expect((schema as any).properties).toHaveProperty('relationships');
            // 리소스 타입은 라우트가 정하므로 모델 이름으로 고정하지 않는다.
            expect((schema as any).properties.type).toEqual({ type: 'string' });
        });
    });

    describe('jsonApiErrorObject', () => {
        it('errors 배열을 가진 object schema 를 반환하고 각 error 는 status/code/title 을 required 로 한다', () => {
            const schema = jsonApiErrorObject();
            expect((schema as any).properties.errors.type).toBe('array');
            const errItem = (schema as any).properties.errors.items;
            expect(errItem.required).toEqual(expect.arrayContaining(['status', 'code', 'title']));
        });
    });
});
