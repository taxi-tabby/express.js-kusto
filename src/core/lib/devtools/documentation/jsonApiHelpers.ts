import { OpenApiObjectSchema, OpenApiRef } from '@lib/devtools/documentation/openApiTypes';
import { componentRef, schemaName } from '@lib/devtools/documentation/componentNames';

/*
 * `databaseName` 은 `CRUD()` 가 받은 데이터베이스 이름이다. 빠지면 두 데이터베이스에 이름이 같은
 * 모델이 있을 때 어느 쪽인지 가릴 수 없다.
 */

/**
 * CRUD 라우트가 등록할 JSON:API request body schema 를 생성.
 * - 'create': data.type 만 required, id 옵셔널 (server-side 생성). 관계만으로 만들 수 있는 모델이
 *   있어 attributes 도 옵셔널이다. 꼭 필요한 속성은 {Model}Attributes 의 required 에 있다.
 * - 'update': 서버가 요구하는 id 만 required. 바꿀 속성이나 관계만 보내면 된다.
 * attributes 는 {Model}Attributes / {Model}AttributesUpdate 로 $ref (syncSchemas 가 등록).
 * 뒤의 이름이 `UpdateAttributes` 가 아닌 까닭: `{Model}Update` 라는 모델의 속성과 겹친다.
 */
export function jsonApiBody(
    modelName: string,
    op: 'create' | 'update',
    databaseName?: string,
): OpenApiObjectSchema {
    const name = schemaName(modelName);
    const isUpdate = op === 'update';

    return {
        type: 'object',
        required: ['data'],
        properties: {
            data: {
                type: 'object',
                required: [isUpdate ? 'id' : 'type'],
                properties: {
                    type: { type: 'string' },
                    id: { type: 'string' },
                    attributes: componentRef(
                        `${name}${isUpdate ? 'AttributesUpdate' : 'Attributes'}`,
                        databaseName,
                    ),
                    relationships: componentRef(`${name}Relationships`, databaseName),
                },
            },
        },
    };
}

/**
 * 단일 resource 응답: data 가 {Model} resource object.
 */
export function jsonApiResponse(
    modelName: string,
    _statusCode: number,
    databaseName?: string,
): OpenApiObjectSchema {
    return {
        type: 'object',
        required: ['data'],
        properties: {
            data: componentRef(schemaName(modelName), databaseName),
        },
    };
}

/**
 * 4xx/5xx 응답 본문. JsonApiError 가 이미 `{ errors: [...] }` 전체이므로 감싸지 않는다.
 */
export function jsonApiErrorResponse(_statusCode: number): OpenApiRef {
    return componentRef('JsonApiError');
}

/**
 * JSON:API 컬렉션 응답: data 가 {Model} 의 배열, meta 옵셔널.
 * GET / (index) 라우트가 사용.
 */
export function jsonApiCollectionResponse(
    modelName: string,
    databaseName?: string,
): OpenApiObjectSchema {
    return {
        type: 'object',
        required: ['data'],
        properties: {
            data: {
                type: 'array',
                items: componentRef(schemaName(modelName), databaseName),
            },
            meta: {
                type: 'object',
            },
        },
    };
}
