import { PrismaSchemaAnalyzer } from '@lib/devtools/schema-api/prismaSchemaAnalyzer';
import { BLOG_SCHEMA, clientWithSchema } from './_schema';

describe('PrismaSchemaAnalyzer — schema.prisma 를 그대로 읽는다', () => {
    const analyzer = new PrismaSchemaAnalyzer(clientWithSchema(BLOG_SCHEMA), 'blog');
    const field = (model: string, name: string) =>
        analyzer.getModel(model)?.fields.find((candidate) => candidate.name === name);
    const relation = (model: string, name: string) =>
        analyzer.getModel(model)?.relations.find((candidate) => candidate.name === name);

    it('기본 키 · 목록 · 선택 · 기본값 여부', () => {
        expect(analyzer.getPrimaryKeyField('User')).toMatchObject({
            name: 'id',
            jsType: 'number',
            isGenerated: true,
        });
        expect(field('User', 'tags')).toMatchObject({ isList: true, isOptional: false });
        expect(field('User', 'bio')).toMatchObject({ isOptional: true });
        expect(field('User', 'role')).toMatchObject({ hasDefaultValue: true, isGenerated: false });
        expect(field('User', 'email')).toMatchObject({ isUnique: true, dbName: 'email_address' });
    });

    it('복합 키는 구성 필드가 모두 키다', () => {
        expect(analyzer.getModel('OrderItem')?.primaryKey).toEqual({ fields: ['orderId', 'sku'] });
        expect(field('OrderItem', 'sku')?.isId).toBe(true);
    });

    it('CRUD 가 쓰는 소문자 시작 이름으로도 찾는다', () => {
        expect(analyzer.getModel('orderItem')?.name).toBe('OrderItem');
    });

    it('enum 은 스키마에 선언된 것뿐이다 — 모델 이름은 enum 이 아니다', () => {
        expect(analyzer.isEnumType('Role')).toBe(true);
        expect(analyzer.isEnumType('Post')).toBe(false);
        expect(analyzer.getEnumValues('Role')).toEqual(['ADMIN', 'USER']);
    });

    it('관계의 종류와 반대편 이름을 양쪽 선언에서 정한다', () => {
        expect(relation('User', 'posts')).toMatchObject({ type: 'one-to-many', inverse: 'author' });
        expect(relation('Post', 'author')).toMatchObject({
            type: 'many-to-one',
            inverse: 'posts',
            fields: ['authorId'],
            references: ['id'],
        });
        expect(relation('User', 'profile')?.type).toBe('one-to-one');
        expect(relation('Profile', 'user')).toMatchObject({
            type: 'one-to-one',
            onDelete: 'Cascade',
        });
        expect(relation('Post', 'categories')).toMatchObject({
            type: 'many-to-many',
            model: 'Category',
            inverse: 'posts',
        });
    });

    it('만들 때 꼭 보내야 하는 필드만 필수다', () => {
        expect(analyzer.getRequiredFields('User').map((f) => f.name)).toEqual(['email']);
    });
});
