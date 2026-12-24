import { OpenApiObjectSchema, OpenApiRef } from '@lib/devtools/documentation/openApiTypes';

/**
 * 모델의 components.schemas 이름. `CRUD()` 는 모델 이름(`PostTag`)과 클라이언트 속성 이름(`postTag`)을
 * 모두 받으므로, 등록하는 쪽과 $ref 로 가리키는 쪽이 함께 이 함수를 쓴다.
 */
export function schemaName(modelName: string): string {
    return modelName.charAt(0).toUpperCase() + modelName.slice(1);
}

/**
 * CRUD 라우트가 등록할 JSON:API request body schema 를 생성.
 * - 'create': data.type/attributes 만 required, id 옵셔널 (server-side 생성).
 * - 'update': data.type/id/attributes 모두 required.
 * attributes 는 {Model}Attributes 로 $ref (M3 의 syncSchemas 가 미리 등록).
 */
export function jsonApiBody(modelName: string, op: 'create' | 'update'): OpenApiObjectSchema {
    const dataRequired = op === 'update' ? ['type', 'id', 'attributes'] : ['type', 'attributes'];

    return {
        type: 'object',
        required: ['data'],
        properties: {
            data: {
                type: 'object',
                required: dataRequired,
                properties: {
                    type: { type: 'string' },
                    id: { type: 'string' },
                    attributes: { $ref: `#/components/schemas/${schemaName(modelName)}Attributes` },
                    relationships: {
                        $ref: `#/components/schemas/${schemaName(modelName)}Relationships`,
                    },
                },
            },
        },
    };
}

/**
 * 단일 resource 응답: data 가 {Model} resource object.
 */
export function jsonApiResponse(modelName: string, _statusCode: number): OpenApiObjectSchema {
    return {
        type: 'object',
        required: ['data'],
        properties: {
            data: { $ref: `#/components/schemas/${schemaName(modelName)}` },
        },
    };
}

/**
 * 4xx/5xx 응답 본문. JsonApiError 가 이미 `{ errors: [...] }` 전체이므로 감싸지 않는다.
 */
export function jsonApiErrorResponse(_statusCode: number): OpenApiRef {
    return { $ref: '#/components/schemas/JsonApiError' };
}

/**
 * JSON:API 컬렉션 응답: data 가 {Model} 의 배열, meta 옵셔널.
 * GET / (index) 라우트가 사용.
 */
export function jsonApiCollectionResponse(modelName: string): OpenApiObjectSchema {
    return {
        type: 'object',
        required: ['data'],
        properties: {
            data: {
                type: 'array',
                items: { $ref: `#/components/schemas/${schemaName(modelName)}` },
            },
            meta: {
                type: 'object',
            },
        },
    };
}
