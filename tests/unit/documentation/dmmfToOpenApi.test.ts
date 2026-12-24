import { enumToOpenApi, fieldToSchema } from '@lib/devtools/documentation/dmmfToOpenApi';
import { PrismaFieldMetadata } from '@lib/devtools/schema-api/crudSchemaTypes';

describe('dmmfToOpenApi', () => {
    describe('enumToOpenApi', () => {
        it('enum 값들을 OpenAPI enum schema 로 변환한다', () => {
            const schema = enumToOpenApi('Role', ['ADMIN', 'USER', 'GUEST']);
            expect(schema).toEqual({ type: 'string', enum: ['ADMIN', 'USER', 'GUEST'] });
        });
    });
});

describe('fieldToSchema — enum', () => {
    const enums = new Map([['Role', ['ADMIN', 'USER']]]);
    const role = (overrides: object) =>
        fieldToSchema({ name: 'role', type: 'Role', ...overrides } as PrismaFieldMetadata, enums);

    it('목록과 선택 여부를 잃지 않는다', () => {
        const ref = { $ref: '#/components/schemas/Role' };
        expect(role({})).toEqual(ref);
        expect(role({ isList: true })).toEqual({ type: 'array', items: ref });
        expect(role({ isOptional: true })).toEqual({ anyOf: [ref, { type: 'null' }] });
    });
});
