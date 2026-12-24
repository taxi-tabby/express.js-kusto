import { prismaManager } from '@lib/data/database/prismaManager';
import type { FieldTypeInfo } from '@lib/data/database/fieldTypeMap';

/** 모델 하나의 필드 (`schema.prisma` 에서 읽은 것) */
export type ModelFields = ReadonlyMap<string, FieldTypeInfo>;

/** 복합 키의 값을 JSON:API `id` 한 문자열로 이을 때 쓰는 구분자 */
const COMPOSITE_ID_SEPARATOR = ':';

/**
 * 한 데이터베이스의 모델과 관계를 스키마대로 따라간다.
 *
 * CRUD 의 필드 정책 · where 조립 · 관계 쓰기 · 응답 변환이 모두 이 하나로 "이 이름이 무엇인가"를
 * 묻는다. 데이터 모양이나 이름의 복수형으로 추측하지 않는다. 스키마를 읽지 못한 모델은
 * `undefined` 로 답하고, 각 호출부가 그때의 (더 좁은) 동작을 정한다.
 */
export class CrudModelGraph {
    private readonly cache = new Map<string, ModelFields>();

    constructor(private readonly databaseName: string) {}

    fields(modelName: string): ModelFields | undefined {
        const cached = this.cache.get(modelName);
        if (cached) return cached;
        const fields = prismaManager.getFieldTypeMap(this.databaseName, modelName);
        if (!fields) return undefined;
        this.cache.set(modelName, fields);
        return fields;
    }

    field(modelName: string, name: string): FieldTypeInfo | undefined {
        return this.fields(modelName)?.get(name);
    }

    /** `name` 이 관계 필드일 때만 그 정보. `type` 이 대상 모델 이름이다. */
    relation(modelName: string, name: string): FieldTypeInfo | undefined {
        const field = this.field(modelName, name);
        return field?.kind === 'object' ? field : undefined;
    }

    /** 점 경로가 전부 관계일 때 마지막 관계가 가리키는 모델 */
    relationTarget(modelName: string, path: string): string | undefined {
        let current: string | undefined = modelName;
        for (const segment of path.split('.')) {
            current = current && this.relation(current, segment)?.type;
        }
        return current;
    }

    /** 같은 관계의 반대편 필드 */
    opposite(modelName: string, name: string): { name: string; isList: boolean } | undefined {
        const relation = this.relation(modelName, name);
        for (const [other, field] of this.fields(relation?.type ?? '') ?? []) {
            if (field.kind !== 'object' || !this.sameModel(field.type, modelName)) continue;
            if (field.relation?.name !== relation?.relation?.name) continue;
            const isItself = other === name && this.sameModel(relation?.type ?? '', modelName);
            if (!isItself) return { name: other, isList: field.isList };
        }
        return undefined;
    }

    /** 점 경로가 비어 있을 수 있는(`?`) 관계를 지나는가 */
    crossesNullable(modelName: string, path: string): boolean {
        let current: string | undefined = modelName;
        for (const segment of path.split('.')) {
            const relation: FieldTypeInfo | undefined = current
                ? this.relation(current, segment)
                : undefined;
            if (relation?.isNullable) return true;
            current = relation?.type;
        }
        return false;
    }

    primaryKeys(modelName: string): string[] {
        const keys: string[] = [];
        this.fields(modelName)?.forEach((field, name) => {
            if (field.isId) keys.push(name);
        });
        return keys;
    }

    /** 스키마의 기본 키로 만든 JSON:API id. 키 값이 행에 없으면 undefined. */
    identityOf(modelName: string, row: Record<string, unknown>): string | undefined {
        const keys = this.primaryKeys(modelName);
        if (keys.length === 0 || keys.some((key) => row[key] === undefined || row[key] === null)) {
            return undefined;
        }
        return keys.map((key) => String(row[key])).join(COMPOSITE_ID_SEPARATOR);
    }

    /**
     * 목록(또는 반대편 1:1) 관계에서, 자식 쪽이 부모를 가리키는 외래 키.
     * 다대다나 자기 자신이 외래 키를 가진 관계면 undefined.
     */
    childForeignKey(
        modelName: string,
        relationName: string,
    ): { field: string; references: string } | undefined {
        const relation = this.relation(modelName, relationName);
        if (!relation || relation.relation?.fields.length) return undefined;
        const candidates: FieldTypeInfo[] = [];
        this.fields(relation.type)?.forEach((field) => {
            if (
                field.kind === 'object' &&
                field.relation?.fields.length === 1 &&
                this.sameModel(field.type, modelName) &&
                field.relation.name === relation.relation?.name
            ) {
                candidates.push(field);
            }
        });
        const [only] = candidates;
        const field = only?.relation?.fields[0];
        const references = only?.relation?.references[0];
        if (candidates.length !== 1 || !field || !references) return undefined;
        return { field, references };
    }

    /** 모델 이름은 스키마 표기(`Post`)와 클라이언트 표기(`post`)가 섞여 들어온다. */
    sameModel(a: string, b: string): boolean {
        return a.charAt(0).toLowerCase() + a.slice(1) === b.charAt(0).toLowerCase() + b.slice(1);
    }
}
