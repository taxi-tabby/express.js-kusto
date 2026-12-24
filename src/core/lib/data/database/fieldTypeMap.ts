import {
    findPrismaModel,
    parsePrismaSchema,
    PrismaFieldKind,
} from '@lib/data/database/prismaSchemaParser';

/**
 * CRUD 배열 연산자(all/elemMatch/size)가 scalar list / Json 필드에만 적용되도록
 * 검증하는 데 쓰는, 모델 하나의 필드 타입 요약. 해석은 {@link parsePrismaSchema} 가 한다.
 */
export interface FieldTypeInfo {
    isList: boolean;
    kind: PrismaFieldKind; // 'scalar' | 'enum' | 'object'(관계) | 'unsupported'
    type: string; // 'String' | 'Int' | 'Json' | <model/enum name> | ...
    // 아래는 해당할 때만 있다.
    /** 기본 키에 속하는 필드. 복합 키면 여러 필드가 참이다. */
    isId?: true;
    /** `?` 가 붙은 필드 */
    isNullable?: true;
    /** `@db.Xxx` 의 `Xxx` */
    nativeType?: string;
    /** 관계 필드의 `@relation` 정보. 외래 키를 가진 쪽만 `fields` 가 있다. */
    relation?: { name?: string; fields: string[]; references: string[] };
}

/**
 * `schema.prisma` 텍스트에서 `modelName` 모델의 필드 타입 맵을 만든다.
 * 모델 이름은 스키마 표기(`Post`)와 클라이언트 표기(`post`)를 모두 받는다.
 * @returns fieldName -> { isList, kind, type } 맵. 모델 블록을 못 찾으면 null
 *          (호출부는 null 이면 배열 연산자를 400 으로 거부해 존재하지 않는 Prisma 키를 방출하지 않는다).
 */
export function buildFieldTypeMapFromSchema(
    schemaContent: string,
    modelName: string,
): Map<string, FieldTypeInfo> | null {
    if (!schemaContent || !modelName) return null;
    const model = findPrismaModel(parsePrismaSchema(schemaContent), modelName);
    if (!model) return null;
    return new Map(
        model.fields.map((field) => {
            const info: FieldTypeInfo = {
                isList: field.isList,
                kind: field.kind,
                type: field.type,
            };
            if (model.primaryKey.includes(field.name)) info.isId = true;
            if (!field.isRequired) info.isNullable = true;
            if (field.nativeType !== undefined) info.nativeType = field.nativeType;
            const relation = field.relation;
            if (relation && (relation.name !== undefined || relation.fields.length > 0)) {
                info.relation = {
                    ...(relation.name !== undefined && { name: relation.name }),
                    fields: relation.fields,
                    references: relation.references,
                };
            }
            return [field.name, info];
        }),
    );
}
