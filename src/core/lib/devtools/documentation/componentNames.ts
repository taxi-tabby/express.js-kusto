import { OpenApiDocument, OpenApiRef } from '@lib/devtools/documentation/openApiTypes';

const SCHEMA_REF_PREFIX = '#/components/schemas/';

/**
 * 모델의 components.schemas 이름. `CRUD()` 는 모델 이름(`PostTag`)과 클라이언트 속성 이름(`postTag`)을
 * 모두 받으므로, 등록하는 쪽과 $ref 로 가리키는 쪽이 함께 이 함수를 쓴다.
 */
export function schemaName(modelName: string): string {
    return modelName.charAt(0).toUpperCase() + modelName.slice(1);
}

/** 데이터베이스가 다르면 이름이 같은 모델과 enum 이 있을 수 있어 데이터베이스 이름을 앞에 붙인다. */
export function componentName(name: string, databaseName?: string): string {
    return databaseName === undefined ? name : `${databaseName}.${name}`;
}

export function componentRef(name: string, databaseName?: string): OpenApiRef {
    return { $ref: `${SCHEMA_REF_PREFIX}${componentName(name, databaseName)}` };
}

/**
 * 한 데이터베이스에만 있는 이름에서 데이터베이스 이름을 뗀다.
 *
 * 라우트를 등록할 때는 이름이 겹치는지 아직 모르므로, 모든 스키마가 모인 문서에서 한꺼번에 정한다.
 * @param databaseComponents 데이터베이스에서 온 컴포넌트: 붙인 이름 → 원래 이름
 */
export function shortenComponentNames(
    document: OpenApiDocument,
    databaseComponents: ReadonlyMap<string, string>,
): OpenApiDocument {
    const schemas = document.components?.schemas ?? {};
    const uses = new Map<string, number>();
    for (const name of Object.keys(schemas)) {
        const plain = databaseComponents.get(name) ?? name;
        uses.set(plain, (uses.get(plain) ?? 0) + 1);
    }
    const shortened = (name: string): string => {
        const plain = databaseComponents.get(name);
        return plain !== undefined && uses.get(plain) === 1 ? plain : name;
    };

    const rewrite = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(rewrite);
        // Date · Buffer 같은 예시 값은 그대로 둔다.
        if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) =>
                key === '$ref' && typeof item === 'string' && item.startsWith(SCHEMA_REF_PREFIX)
                    ? [key, componentRef(shortened(item.slice(SCHEMA_REF_PREFIX.length))).$ref]
                    : [key, rewrite(item)],
            ),
        );
    };

    const result = rewrite(document) as OpenApiDocument;
    return {
        ...result,
        components: {
            ...result.components,
            schemas: Object.fromEntries(
                Object.entries(result.components?.schemas ?? {}).map(([name, schema]) => [
                    shortened(name),
                    schema,
                ]),
            ),
        },
    };
}
